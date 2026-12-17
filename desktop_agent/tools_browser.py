"""
Browser automation via Playwright.

Runs a single persistent headed Chromium instance owned by this agent
(independent of the in-app holographic BrowserAgent and the separate
local-agent.js Playwright server on :3001).

Capabilities: open/navigate, new/close tabs, search, click, type, fill forms,
back/forward, scroll. Lazy-initialized; robust to closed pages.
"""

from __future__ import annotations

import asyncio
import atexit
import base64
import glob
import inspect
import os
import threading
from typing import Any, Dict, Optional
from urllib.parse import quote_plus

from .egress_proxy import get_or_start_egress_proxy, stop_egress_proxy
from .registry import STATE, ToolError, register

# A dedicated event loop + thread runs all Playwright coroutines, because
# Playwright's sync API can deadlock under FastAPI's threadpool. We use the
# async API marshalled through a single loop.
_LOOP: Optional[asyncio.AbstractEventLoop] = None
_LOOP_THREAD: Optional[threading.Thread] = None
_LOOP_LOCK = threading.Lock()
_BROWSER_ASYNC_LOCK: Optional[asyncio.Lock] = None
_BROWSER_ASYNC_LOCK_LOOP: Optional[asyncio.AbstractEventLoop] = None


def _get_loop() -> "asyncio.AbstractEventLoop":
    global _LOOP, _LOOP_THREAD
    with _LOOP_LOCK:
        if _LOOP is None or _LOOP.is_closed():
            _LOOP = asyncio.new_event_loop()
            _LOOP_THREAD = threading.Thread(target=_run_loop, daemon=True)
            _LOOP_THREAD.start()
        return _LOOP


def _get_browser_lock() -> asyncio.Lock:
    global _BROWSER_ASYNC_LOCK, _BROWSER_ASYNC_LOCK_LOOP
    loop = asyncio.get_running_loop()
    if _BROWSER_ASYNC_LOCK is None or _BROWSER_ASYNC_LOCK_LOOP is not loop:
        _BROWSER_ASYNC_LOCK = asyncio.Lock()
        _BROWSER_ASYNC_LOCK_LOOP = loop
    return _BROWSER_ASYNC_LOCK


def _run_loop() -> None:
    loop = _LOOP
    assert loop is not None
    asyncio.set_event_loop(loop)
    try:
        loop.run_forever()
    finally:
        try:
            loop.close()
        except Exception:
            pass


def _run(coro):
    """Submit a coroutine to the dedicated Playwright loop and block on it."""
    loop = _get_loop()
    future = asyncio.run_coroutine_threadsafe(coro, loop)
    return future.result(timeout=60)


# --- Async Playwright lifecycle ---------------------------------------------


import ipaddress
import socket
import urllib.parse


_NAT64_WKP = ipaddress.IPv6Network("64:ff9b::/96")
_CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")


def _check_restricted_ip_obj(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> tuple[bool, str]:
    """Validate IPv4/IPv6 object against loopback, private, metadata, CGNAT, and NAT64 rules."""
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return _check_restricted_ip_obj(ip.ipv4_mapped)
        # RFC 6052 Well-Known NAT64 prefix (64:ff9b::/96): validate embedded IPv4 target.
        # Python marks this prefix is_reserved=True, which would falsely block public IPv4 sites
        # on DNS64/NAT64 networks while still needing protection against NAT64->private/metadata.
        if ip in _NAT64_WKP:
            embedded_v4 = ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
            restricted, reason = _check_restricted_ip_obj(embedded_v4)
            if restricted:
                return True, f"NAT64-embedded {reason} ({ip})"
            return False, f"Safe public NAT64 IP ({ip} -> {embedded_v4})"

    if (
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_multicast
        or ip.is_unspecified
    ):
        return True, f"Restricted IP range: {ip}"
    if str(ip) in ("169.254.169.254", "169.254.169.253"):
        return True, f"Restricted cloud metadata IP: {ip}"
    if isinstance(ip, ipaddress.IPv4Address) and ip in _CGNAT_NET:
        return True, f"Restricted Carrier-Grade NAT IP: {ip}"
    return False, f"Safe public IP: {ip}"


def is_restricted_destination(url_or_host: str) -> tuple[bool, str]:
    """
    Evaluates whether a destination target resolves to loopback, private RFC1918,
    link-local, cloud-metadata, or other restricted IP ranges.
    Fails closed if the destination cannot be verified or DNS resolution fails.
    """
    if not url_or_host:
        return True, "Empty target URL or host"

    try:
        cleaned_target = "".join(ch for ch in url_or_host.strip() if ord(ch) >= 32)
        parsed = urllib.parse.urlsplit(cleaned_target)
        scheme = (parsed.scheme or "").lower()
        if scheme in ("javascript", "data", "blob", "file", "vbscript", "filesystem"):
            return True, f"Blocked dangerous browser URL scheme: {scheme}:"
        if scheme == "about":
            if cleaned_target.lower() == "about:blank":
                return False, "Allowed internal blank page: about:blank"
            return True, f"Blocked unsupported about URL: {cleaned_target}"
        if scheme and scheme not in ("http", "https"):
            return True, f"Unsupported URL scheme: {scheme}:"
        host = parsed.hostname or cleaned_target
    except Exception as e:
        return True, f"Malformed URL: {e}"

    if not host:
        return True, "Missing host in URL"

    host_lower = host.strip().lower()

    # Immediate rejection for common loopback and metadata names
    if host_lower in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
        return True, f"Restricted loopback host: {host_lower}"
    if host_lower.endswith(".localhost") or host_lower.endswith(".local"):
        return True, f"Restricted local domain: {host_lower}"

    # Check if host is already an IP address literal
    try:
        ip = ipaddress.ip_address(host_lower)
        return _check_restricted_ip_obj(ip)
    except ValueError:
        pass

    # Resolve hostname via getaddrinfo to check all A/AAAA addresses at connection time
    try:
        addrinfo = socket.getaddrinfo(host_lower, None, socket.AF_UNSPEC, socket.SOCK_STREAM)
        if not addrinfo:
            return True, f"DNS resolution returned no addresses for host '{host_lower}'"

        for family, socktype, proto, canonname, sockaddr in addrinfo:
            ip_str = sockaddr[0]
            ip = ipaddress.ip_address(ip_str)
            restricted, reason = _check_restricted_ip_obj(ip)
            if restricted:
                return True, f"DNS resolves to restricted IP: {ip} ({reason})"
        return False, "Safe public host"
    except Exception as err:
        return True, f"Connection-time DNS resolution failed for '{host_lower}': {err}"


async def _guard_browser_route(route: Any) -> None:
    """Intercept all Playwright browser requests and enforce network egress restrictions."""
    try:
        req = route.request
        target_url = req.url
        loop = asyncio.get_running_loop()
        restricted, reason = await loop.run_in_executor(None, is_restricted_destination, target_url)
        if restricted:
            # Abort request immediately at browser connection time
            await route.abort("accessdenied")
        else:
            await route.continue_()
    except Exception:
        # Fail closed on any route handler error
        try:
            await route.abort("failed")
        except Exception:
            pass


def _discover_chromium_executable(playwright_obj: Any) -> str:
    """Locate the Playwright Chromium binary or raise a clear BROWSER_BINARY_MISSING ToolError."""
    override = (os.environ.get("MYRAA_CHROMIUM_PATH") or "").strip()
    if override:
        if os.path.exists(override):
            return override
        raise ToolError(
            f"BROWSER_BINARY_MISSING: Configured Chromium binary was not found at '{override}'. "
            "Run 'python -m playwright install chromium' or clear MYRAA_CHROMIUM_PATH."
        )

    expected = ""
    try:
        expected = str(playwright_obj.chromium.executable_path or "")
    except Exception:
        expected = ""

    if expected and os.path.exists(expected):
        return expected

    # Search Playwright browser cache locations (e.g. %LOCALAPPDATA%\ms-playwright or PLAYWRIGHT_BROWSERS_PATH)
    cache_roots = [
        os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""),
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "ms-playwright") if os.environ.get("LOCALAPPDATA") else "",
    ]
    for root in cache_roots:
        if not root or not os.path.isdir(root):
            continue
        for pat in (
            os.path.join(root, "chromium-*", "chrome-win*", "chrome.exe"),
            os.path.join(root, "chromium_headless_shell-*", "chrome-headless-shell-win*", "chrome-headless-shell.exe"),
        ):
            matches = sorted(glob.glob(pat), reverse=True)
            if matches and os.path.exists(matches[0]):
                return matches[0]

    raise ToolError(
        f"BROWSER_BINARY_MISSING: Chromium browser executable not found"
        f"{f' at {expected}' if expected else ''}. "
        "Run 'python -m playwright install chromium' to install the required browser runtime."
    )


def _is_headless_mode(explicit_headless: Optional[bool] = None) -> bool:
    if explicit_headless is not None:
        return bool(explicit_headless)
    env_val = (os.environ.get("MYRAA_BROWSER_HEADLESS") or "").strip().lower()
    return env_val in ("1", "true", "yes")


async def _ensure_browser_async(*, headless: Optional[bool] = None) -> Any:
    lock = _get_browser_lock()
    async with lock:
        # 1. Recover if browser is missing or disconnected
        if STATE.browser is not None and not STATE.browser.is_connected():
            STATE.reset_playwright()

        if STATE.playwright is None:
            try:
                from playwright.async_api import async_playwright
            except ImportError as exc:
                raise ToolError(
                    "BROWSER_DEPENDENCY_MISSING: Playwright is not installed in the Desktop Agent runtime. "
                    "Run 'npm run setup:browser' (python -m pip install -r desktop_agent/requirements.txt && "
                    "python -m playwright install chromium)."
                ) from exc

            STATE.playwright = await async_playwright().start()

        if STATE.browser is None or not STATE.browser.is_connected():
            try:
                exe_path = _discover_chromium_executable(STATE.playwright)
                proxy_port = await get_or_start_egress_proxy()
                use_headless = _is_headless_mode(headless)
                launch_args = [
                    "--no-sandbox",
                    f"--proxy-server=http://127.0.0.1:{proxy_port}",
                    "--proxy-bypass-list=<-loopback>",
                    "--disable-quic",
                    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                ]
                if not use_headless:
                    launch_args.insert(0, "--start-maximized")
                STATE.browser = await STATE.playwright.chromium.launch(
                    executable_path=exe_path,
                    headless=use_headless,
                    args=launch_args,
                )
                STATE.context = await STATE.browser.new_context(viewport=None)
                await STATE.context.route("**/*", _guard_browser_route)
                STATE.page = await STATE.context.new_page()
                return STATE.page
            except ToolError:
                await _safe_stop_playwright_only()
                raise
            except Exception as exc:
                await _safe_stop_playwright_only()
                raise ToolError(
                    f"BROWSER_LAUNCH_FAILED: Could not launch Chromium automation browser: {exc}"
                ) from exc

        # 2. Re-create context if missing
        if STATE.context is None:
            STATE.context = await STATE.browser.new_context(viewport=None)
            await STATE.context.route("**/*", _guard_browser_route)

        # 3. Check if active page is still alive and open
        if STATE.page is not None and not STATE.page.is_closed():
            return STATE.page

        # 4. Fallback: inspect context pages for a living tab or create a fresh one
        open_pages = [p for p in (STATE.context.pages if STATE.context else []) if not p.is_closed()]
        if open_pages:
            STATE.page = open_pages[-1]
        else:
            STATE.page = await STATE.context.new_page()

        return STATE.page


async def _safe_stop_playwright_only() -> None:
    try:
        if STATE.browser is not None:
            await STATE.browser.close()
    except Exception:
        pass
    try:
        if STATE.playwright is not None:
            await STATE.playwright.stop()
    except Exception:
        pass
    STATE.reset_playwright()


async def _page(*, headless: Optional[bool] = None) -> Any:
    return await _ensure_browser_async(headless=headless)


def _normalize_url(raw: str) -> str:
    url = "".join(ch for ch in str(raw or "").strip() if ord(ch) >= 32)
    if not url:
        raise ToolError("Empty URL.")
    lower = url.lower()
    if lower == "about:blank":
        return "about:blank"
    if lower.startswith(("javascript:", "data:", "blob:", "file:", "vbscript:", "about:", "filesystem:")):
        scheme = lower.split(":", 1)[0]
        raise ToolError(f"Blocked dangerous or unsupported URL scheme: {scheme}:")
    if "://" in url:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme.lower() not in ("http", "https"):
            raise ToolError(f"Unsupported URL scheme: {parsed.scheme}:")
        return url
    if ":" in url.split("/", 1)[0] and not url.split("/", 1)[0].replace(":", "").isdigit():
        # Catch scheme-like prefixes without '//' (e.g. custom:foo)
        prefix = url.split(":", 1)[0].lower()
        if prefix and not prefix.replace(".", "").isalnum():
            raise ToolError(f"Invalid URL scheme or host: {url}")
    return "https://" + url


def _assert_safe_browser_url(url: str) -> None:
    if url == "about:blank":
        return
    restricted, reason = is_restricted_destination(url)
    if restricted:
        raise ToolError(f"Navigation blocked: {reason}")


async def _extract_page_snapshot(
    page: Any,
    selector: Optional[str] = None,
    max_html_chars: int = 250_000,
    max_text_chars: int = 50_000,
) -> Dict[str, Any]:
    """Read live DOM HTML and rendered visible text from a Playwright page cleanly."""
    current_url = str(getattr(page, "url", "") or "").strip()
    if current_url and current_url != "about:blank":
        lower_url = current_url.lower()
        if lower_url.startswith(("javascript:", "data:", "blob:", "file:", "vbscript:", "filesystem:")):
            raise ToolError(f"Blocked unsafe page URL during extraction: {lower_url.split(':', 1)[0]}:")
        _assert_safe_browser_url(current_url)

    title = ""
    try:
        title = str(await page.title() or "")
    except Exception:
        title = ""

    html = ""
    visible_text = ""

    if selector:
        locator = page.locator(str(selector)).first
        try:
            html = str(await locator.evaluate("(el) => el.outerHTML") or "")
        except Exception:
            html = ""
        try:
            visible_text = str(await locator.inner_text() or "")
        except Exception:
            visible_text = ""
    else:
        try:
            html = str(await page.content() or "")
        except Exception:
            html = ""
        try:
            visible_text = str(await page.inner_text("body") or "")
        except Exception:
            try:
                visible_text = str(await page.evaluate("() => document.body ? document.body.innerText : ''") or "")
            except Exception:
                visible_text = ""

    if len(html) > max_html_chars:
        html = html[:max_html_chars]
    if len(visible_text) > max_text_chars:
        visible_text = visible_text[:max_text_chars]

    return {
        "url": current_url or "about:blank",
        "title": title[:200],
        "html": html,
        "visibleText": visible_text,
        "extractedFrom": "playwright",
    }


async def extract_active_page_dom(args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Extract live DOM + visible text from the active Playwright tab without adding a registry tool."""
    opts = args or {}
    page = STATE.page if (STATE.page is not None and not STATE.page.is_closed()) else None
    if page is None and STATE.context is not None:
        open_pages = [p for p in STATE.context.pages if not p.is_closed()]
        if open_pages:
            page = open_pages[-1]
            STATE.page = page

    if page is None:
        raise ToolError("No active browser page available for DOM extraction.")

    selector = opts.get("selector")
    return await _extract_page_snapshot(page, selector=str(selector) if selector else None)


def extract_active_page_dom_sync(args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Sync wrapper for FastAPI endpoint dispatch."""
    return _run(extract_active_page_dom(args))


# --- Handlers ---------------------------------------------------------------


def _is_target_closed_error(err_msg: str) -> bool:
    low = err_msg.lower()
    return any(
        tok in low
        for tok in (
            "closed",
            "disconnected",
            "crashed",
            "target page, context or browser has been closed",
            "browser has been closed",
            "broken pipe",
        )
    )


def _is_timeout_error(exc: Exception) -> bool:
    name = type(exc).__name__.lower()
    msg = str(exc).lower()
    return "timeout" in name or "timeout" in msg or "timed out" in msg


async def _collect_page_outcome(
    page: Any,
    response: Any,
    *,
    extract_dom: bool = False,
    take_screenshot: bool = False,
) -> Dict[str, Any]:
    final_url = str(getattr(page, "url", "") or "").strip()
    if final_url and final_url != "about:blank":
        _assert_safe_browser_url(final_url)

    http_status: Optional[int] = None
    if response is not None:
        try:
            raw_status = getattr(response, "status", None)
            if isinstance(raw_status, int):
                http_status = raw_status
        except Exception:
            http_status = None

    title = ""
    try:
        title = str(await page.title() or "").strip()
    except Exception:
        title = ""

    content_text = ""
    try:
        content_text = str(await page.inner_text("body") or "").strip()
    except Exception:
        try:
            content_text = str(await page.evaluate("() => document.body ? document.body.innerText : ''") or "").strip()
        except Exception:
            content_text = ""

    out: Dict[str, Any] = {
        "url": final_url,
        "title": title[:200],
        "httpStatus": http_status,
        "content": content_text[:4000],
        "opened": True,
        "verified": True,
    }
    if extract_dom:
        out["dom"] = await _extract_page_snapshot(page)
    if take_screenshot:
        png_bytes = await page.screenshot(type="png")
        out["screenshotBase64"] = base64.b64encode(png_bytes).decode("ascii")
        out["screenshotMimeType"] = "image/png"
        out["screenshotBytes"] = len(png_bytes)
    return out


@register("desktopBrowserOpen")
async def browser_open(args: Dict[str, Any]) -> Dict[str, Any]:
    url = _normalize_url(args.get("url") or "https://www.google.com")
    _assert_safe_browser_url(url)
    raw_timeout = args.get("timeoutMs", args.get("timeout", 20000))
    try:
        timeout_ms = max(1000, min(60000, int(raw_timeout)))
    except (TypeError, ValueError):
        timeout_ms = 20000
    headless_arg = args.get("headless") if "headless" in args else None
    page = await _page(headless=headless_arg) if headless_arg is not None else await _page()
    response = None
    try:
        response = await page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
        if hasattr(page, "wait_for_load_state"):
            try:
                await page.wait_for_load_state("load", timeout=min(5000, timeout_ms))
            except Exception:
                pass
    except Exception as e:  # noqa: BLE001
        err_msg = str(e)
        if _is_timeout_error(e):
            raise ToolError(f"BROWSER_TIMEOUT: Timed out loading {url} after {timeout_ms}ms: {err_msg}")
        if _is_target_closed_error(err_msg):
            # State cleanup: discard dead page/browser references
            if STATE.page is not None and STATE.page.is_closed():
                STATE.page = None
            if STATE.browser is not None and not STATE.browser.is_connected():
                STATE.reset_playwright()
            # Bounded one-time recovery attempt
            try:
                page = await _page(headless=headless_arg) if headless_arg is not None else await _page()
                response = await page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            except Exception as retry_err:
                if _is_timeout_error(retry_err):
                    raise ToolError(f"BROWSER_TIMEOUT: Timed out loading {url} after recovery: {retry_err}")
                raise ToolError(f"BROWSER_PROCESS_EXITED: Could not open {url} after target recovery attempt: {retry_err}")
        else:
            raise ToolError(f"BROWSER_NAVIGATION_FAILED: Could not open {url}: {e}")

    outcome = await _collect_page_outcome(
        page,
        response,
        extract_dom=bool(args.get("extractDom", False)),
        take_screenshot=bool(args.get("screenshot", False)),
    )
    title_label = f' ("{outcome["title"]}")' if outcome.get("title") else ""
    outcome["result"] = f"Opened {outcome['url'] or url}{title_label} in the automation browser."
    return outcome


@register("desktopBrowserNavigate")
async def browser_navigate(args: Dict[str, Any]) -> Dict[str, Any]:
    # Alias of desktopBrowserOpen, retained for clarity.
    return await browser_open(args)


@register("desktopBrowserOpenTab")
async def browser_open_tab(args: Dict[str, Any]) -> Dict[str, Any]:
    url = _normalize_url(args.get("url") or "about:blank")
    _assert_safe_browser_url(url)
    await _ensure_browser_async()
    ctx = STATE.context
    try:
        page = await ctx.new_page()
    except Exception:
        # Context might have closed; re-acquire
        await _ensure_browser_async()
        page = await STATE.context.new_page()
    STATE.page = page  # make it active
    if url != "about:blank":
        try:
            await page.goto(url, wait_until="domcontentloaded", timeout=20000)
        except Exception as e:  # noqa: BLE001
            err_msg = str(e)
            if "closed" in err_msg.lower():
                if STATE.page is not None and STATE.page.is_closed():
                    STATE.page = None
                if STATE.browser is not None and not STATE.browser.is_connected():
                    STATE.reset_playwright()
                try:
                    page = await _page()
                    await page.goto(url, wait_until="domcontentloaded", timeout=20000)
                except Exception as retry_err:
                    raise ToolError(f"Opened tab but navigation failed after recovery: {retry_err}")
            else:
                raise ToolError(f"Opened tab but navigation failed: {e}")
    out: Dict[str, Any] = {"result": f"New tab opened at {url}.", "url": url}
    if bool(args.get("extractDom", False)) and url != "about:blank":
        out["dom"] = await _extract_page_snapshot(page)
    return out


@register("desktopBrowserCloseTab")
async def browser_close_tab(args: Dict[str, Any]) -> Dict[str, Any]:
    try:
        page = await _page()
        if not page.is_closed():
            await page.close()
    except Exception:
        pass
    pages = [p for p in (STATE.context.pages if STATE.context else []) if not p.is_closed()]
    STATE.page = pages[-1] if pages else None
    if STATE.page is None:
        return {"result": "Closed the last tab; browser now empty."}
    return {"result": f"Closed tab. Active tab now: {STATE.page.url}"}


@register("desktopBrowserSearch")
async def browser_search(args: Dict[str, Any]) -> Dict[str, Any]:
    query = args.get("query") or args.get("q")
    engine = (args.get("engine") or "google").strip().lower()
    if not query:
        raise ToolError("Parameter 'query' is required.")
    q = quote_plus(str(query))
    url = {
        "google": f"https://www.google.com/search?q={q}",
        "youtube": f"https://www.youtube.com/results?search_query={q}",
        "github": f"https://github.com/search?q={q}",
        "duckduckgo": f"https://duckduckgo.com/?q={q}",
        "bing": f"https://www.bing.com/search?q={q}",
    }.get(engine)
    if not url:
        raise ToolError(f"Unsupported engine '{engine}'.")
    page = await _page()
    try:
        await page.goto(url, wait_until="domcontentloaded", timeout=20000)
    except Exception as e:  # noqa: BLE001
        err_msg = str(e)
        if "closed" in err_msg.lower():
            if STATE.page is not None and STATE.page.is_closed():
                STATE.page = None
            if STATE.browser is not None and not STATE.browser.is_connected():
                STATE.reset_playwright()
            try:
                page = await _page()
                await page.goto(url, wait_until="domcontentloaded", timeout=20000)
            except Exception as retry_err:
                raise ToolError(f"Search navigation failed after recovery: {retry_err}")
        else:
            raise ToolError(f"Search navigation failed: {e}")
    out: Dict[str, Any] = {"result": f"Searched {engine} for '{query}'.", "url": page.url}
    if bool(args.get("extractDom", False)):
        out["dom"] = await _extract_page_snapshot(page)
    return out


@register("desktopBrowserClick")
async def browser_click(args: Dict[str, Any]) -> Dict[str, Any]:
    selector = args.get("selector")
    text = args.get("text")
    page = await _page()
    try:
        if selector:
            await page.click(selector, timeout=5000)
        elif text:
            await page.get_by_text(str(text), exact=False).first.click(timeout=5000)
        else:
            raise ToolError("Provide 'selector' or 'text' to click.")
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Click failed: {e}")
    return {"result": f"Clicked {selector or text}."}


@register("desktopBrowserType")
async def browser_type(args: Dict[str, Any]) -> Dict[str, Any]:
    text = args.get("text")
    selector = args.get("selector")
    clear_first = bool(args.get("clear", True))
    if not text:
        raise ToolError("Parameter 'text' is required.")
    page = await _page()
    try:
        if selector:
            await page.fill(selector, str(text), timeout=5000)
        else:
            if clear_first:
                await page.keyboard.press("Control+A")
                await page.keyboard.press("Delete")
            await page.keyboard.type(str(text))
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Type failed: {e}")
    return {"result": f"Typed {len(str(text))} characters."}


@register("desktopBrowserFillForm")
async def browser_fill_form(args: Dict[str, Any]) -> Dict[str, Any]:
    """Fill multiple fields. fields = { selector: value, ... }"""
    fields = args.get("fields")
    submit = args.get("submit")  # optional selector to click after filling
    if not isinstance(fields, dict) or not fields:
        raise ToolError("Parameter 'fields' (object of selector->value) is required.")
    page = await _page()
    filled = 0
    try:
        for sel, val in fields.items():
            await page.fill(str(sel), str(val), timeout=5000)
            filled += 1
        if submit:
            await page.click(str(submit), timeout=5000)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Form fill failed after {filled} field(s): {e}")
    extra = " and submitted." if submit else "."
    return {"result": f"Filled {filled} field(s){extra}"}


@register("desktopBrowserGoBack")
async def browser_go_back(args: Dict[str, Any]) -> Dict[str, Any]:
    page = await _page()
    try:
        await page.go_back(timeout=15000)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Back failed: {e}")
    out: Dict[str, Any] = {"result": f"Went back. Now on {page.url}.", "url": page.url}
    if bool(args.get("extractDom", False)):
        out["dom"] = await _extract_page_snapshot(page)
    return out


@register("desktopBrowserGoForward")
async def browser_go_forward(args: Dict[str, Any]) -> Dict[str, Any]:
    page = await _page()
    try:
        await page.go_forward(timeout=15000)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Forward failed: {e}")
    out: Dict[str, Any] = {"result": f"Went forward. Now on {page.url}.", "url": page.url}
    if bool(args.get("extractDom", False)):
        out["dom"] = await _extract_page_snapshot(page)
    return out


@register("desktopBrowserScroll")
async def browser_scroll(args: Dict[str, Any]) -> Dict[str, Any]:
    direction = (args.get("direction") or "down").lower()
    amount = int(args.get("amount", 500))
    delta = amount if direction != "up" else -amount
    page = await _page()
    try:
        await page.mouse.wheel(0, delta)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Scroll failed: {e}")
    return {"result": f"Scrolled {direction} {amount}px."}


# Wrap the async handlers so FastAPI's sync threadpool path can call them.
# Each @register'd async function above is replaced by a sync wrapper below.
def _sync_wrap(async_fn):
    def wrapper(args: Dict[str, Any]) -> Dict[str, Any]:
        return _run(async_fn(args))

    wrapper.__name__ = async_fn.__name__
    wrapper.__doc__ = async_fn.__doc__
    return wrapper


# Re-register the async handlers as synchronous wrappers so the registry
# dispatcher (which is sync) can call them uniformly.
from .registry import TOOLS  # noqa: E402

for _name in [
    "desktopBrowserOpen",
    "desktopBrowserNavigate",
    "desktopBrowserOpenTab",
    "desktopBrowserCloseTab",
    "desktopBrowserSearch",
    "desktopBrowserClick",
    "desktopBrowserType",
    "desktopBrowserFillForm",
    "desktopBrowserGoBack",
    "desktopBrowserGoForward",
    "desktopBrowserScroll",
]:
    _orig = TOOLS[_name]
    if inspect.iscoroutinefunction(_orig):
        TOOLS[_name] = _sync_wrap(_orig)


def get_browser_status() -> Dict[str, Any]:
    """Return runtime status of Playwright & active browser session without spawning Chromium."""
    playwright_installed = False
    playwright_version = None
    executable_path = None
    executable_exists = False
    diagnostic = None
    try:
        import playwright as _pw  # type: ignore
        playwright_installed = True
        playwright_version = getattr(_pw, "__version__", None)
    except ImportError:
        diagnostic = "Playwright package is not installed in this Python runtime."

    if playwright_installed:
        override = (os.environ.get("MYRAA_CHROMIUM_PATH") or "").strip()
        if override:
            executable_path = override
            executable_exists = os.path.exists(override)
        else:
            cache_roots = [
                os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""),
                os.path.join(os.environ.get("LOCALAPPDATA", ""), "ms-playwright") if os.environ.get("LOCALAPPDATA") else "",
            ]
            for root in cache_roots:
                if not root or not os.path.isdir(root):
                    continue
                matches = sorted(
                    glob.glob(os.path.join(root, "chromium-*", "chrome-win*", "chrome.exe")),
                    reverse=True,
                )
                if matches:
                    executable_path = matches[0]
                    executable_exists = os.path.exists(matches[0])
                    break

    browser_connected = bool(STATE.browser is not None and STATE.browser.is_connected())
    open_pages = 0
    active_url = None
    if STATE.context is not None:
        try:
            open_pages = len([p for p in STATE.context.pages if not p.is_closed()])
        except Exception:
            open_pages = 0
    if STATE.page is not None:
        try:
            if not STATE.page.is_closed():
                active_url = str(STATE.page.url or "")
        except Exception:
            active_url = None

    return {
        "playwrightInstalled": playwright_installed,
        "playwrightVersion": playwright_version,
        "executablePath": executable_path,
        "executableExists": executable_exists,
        "browserConnected": browser_connected,
        "openTabCount": open_pages,
        "activeUrl": active_url,
        "diagnostic": diagnostic,
    }


def shutdown_browser() -> None:
    """Cleanly stop the Playwright browser and egress proxy (called on app shutdown)."""
    if STATE.browser is None and STATE.playwright is None:
        return

    async def _stop():
        await _safe_stop_playwright_only()
        try:
            await stop_egress_proxy()
        except Exception:
            pass

    try:
        _run(_stop())
    except Exception:
        STATE.reset_playwright()


atexit.register(shutdown_browser)


__all__ = [
    "browser_open",
    "browser_navigate",
    "browser_open_tab",
    "browser_close_tab",
    "browser_search",
    "browser_click",
    "browser_type",
    "browser_fill_form",
    "browser_go_back",
    "browser_go_forward",
    "browser_scroll",
    "extract_active_page_dom",
    "extract_active_page_dom_sync",
    "shutdown_browser",
]
