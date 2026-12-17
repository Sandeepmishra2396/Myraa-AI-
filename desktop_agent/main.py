"""
MYRAA Desktop Control Agent — FastAPI entrypoint.

Single dispatch endpoint POST /execute { tool, args } -> { result } | { error }.
MYRAA's Node bridge (server.ts) calls this over HTTP on 127.0.0.1:8765.

Run:
    uvicorn desktop_agent.main:app --host 127.0.0.1 --port 8765
or:
    python -m desktop_agent.main
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import secrets
import sys
import traceback
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from . import __version__
from .registry import DESKTOP_TOOL_NAMES, TOOLS, ToolError, load_all
from .tools_coding import (
    bind_execution_context,
    cancel_execution,
    register_execution,
    unregister_execution,
)
from .tools_files import bind_authorized_locations_context, bind_unlocked_desktop_context
from .tools_system import set_windows_theme

logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s] [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("myraa.desktop")


# Load all tool modules so their handlers register before the app starts.
load_all()
log.info("Loaded %d desktop tools: %s", len(TOOLS), ", ".join(sorted(TOOLS)))


@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info("MYRAA Desktop Control Agent v%s starting up.", __version__)
    yield
    # Clean shutdown of the Playwright browser if it was started.
    try:
        from .tools_browser import shutdown_browser

        shutdown_browser()
    except Exception as e:  # noqa: BLE001
        log.warning("Browser shutdown error: %s", e)
    log.info("MYRAA Desktop Control Agent stopped.")


app = FastAPI(
    title="MYRAA Desktop Control Agent",
    version=__version__,
    description="JARVIS-style desktop automation backend for MYRAA.",
    lifespan=lifespan,
)

# Strict explicit origin allowlist — NEVER wildcard '*' and NEVER loose wildcard regexes
ALLOWED_ORIGINS = {
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:8765",
    "http://127.0.0.1:8765",
    "https://myraa-ai-q0h3.onrender.com",
}

extra_env_origins = os.environ.get("MYRAA_ALLOWED_ORIGINS") or os.environ.get("SORA_ALLOWED_ORIGINS")
if extra_env_origins:
    for o in extra_env_origins.split(","):
        stripped = o.strip()
        if stripped:
            ALLOWED_ORIGINS.add(stripped)

LOCAL_ORIGIN_REGEX = re.compile(r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$")


def is_allowed_origin(origin: str | None) -> bool:
    if not origin:
        return False
    if origin in ALLOWED_ORIGINS:
        return True
    return bool(LOCAL_ORIGIN_REGEX.match(origin))


app.add_middleware(
    CORSMiddleware,
    allow_origins=sorted(ALLOWED_ORIGINS),
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "Accept", "X-Requested-With"],
)


@app.middleware("http")
async def add_private_network_access_header(request, call_next):
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        origin = request.headers.get("origin")
        if is_allowed_origin(origin):
            response.headers["Access-Control-Allow-Private-Network"] = "true"
        else:
            log.warning("Blocked PNA preflight header for unauthorized origin: %s", origin)
    return response


class WindowsThemeRequest(BaseModel):
    mode: str = "status"
    unlocked_desktop: bool = False


class ExecuteRequest(BaseModel):
    tool: str
    args: Dict[str, Any] = {}
    execution_id: Optional[str] = None
    unlocked_desktop: bool = False
    authorized_locations: Optional[List[Dict[str, Any]]] = None


class CancelRequest(BaseModel):
    execution_id: Optional[str] = None
    all: bool = False


class ExecuteResponse(BaseModel):
    ok: bool
    result: Any = None
    error: str | None = None
    tool: str


class BrowserExtractRequest(BaseModel):
    selector: Optional[str] = None


def get_expected_auth_token() -> str:
    """Resolve expected auth token from environment or persistent secret key."""
    env_token = os.environ.get("MYRAA_AGENT_AUTH_TOKEN") or os.environ.get("SORA_AGENT_AUTH_TOKEN")
    if env_token and env_token.strip():
        return env_token.strip()

    data_dir = os.environ.get("MYRAA_DATA_DIR") or os.environ.get("SORA_DATA_DIR") or "data"
    key_path = Path(data_dir) / "remote_secret.key"
    if key_path.exists():
        try:
            token = key_path.read_text(encoding="utf-8").strip()
            if token:
                return token
        except Exception:
            pass

    agent_key_path = Path(data_dir) / "agent_auth.key"
    if agent_key_path.exists():
        try:
            token = agent_key_path.read_text(encoding="utf-8").strip()
            if token:
                return token
        except Exception:
            pass

    try:
        Path(data_dir).mkdir(parents=True, exist_ok=True)
        token = secrets.token_hex(32)
        agent_key_path.write_text(token, encoding="utf-8")
        return token
    except Exception:
        if not hasattr(get_expected_auth_token, "_mem_token"):
            get_expected_auth_token._mem_token = secrets.token_hex(32)
        return get_expected_auth_token._mem_token


def verify_agent_token(authorization: Optional[str] = Header(None)) -> bool:
    """Enforce Bearer authentication on protected desktop agent endpoints."""
    if not authorization:
        log.warning("Blocked unauthenticated desktop agent request: missing Authorization header")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="UNAUTHORIZED: Missing Authorization Bearer token.",
        )

    parts = authorization.split()
    if len(parts) != 2 or parts[0].lower() != "bearer":
        log.warning("Blocked desktop agent request: malformed Authorization header")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="UNAUTHORIZED: Authorization header must be in format 'Bearer <token>'.",
        )

    provided_token = parts[1].strip()
    expected_token = get_expected_auth_token()

    if not secrets.compare_digest(provided_token, expected_token):
        log.warning("Blocked desktop agent request: invalid Authorization token")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="UNAUTHORIZED: Invalid authorization token.",
        )
    return True


@app.get("/health")
def health() -> Dict[str, Any]:
    return {
        "status": "ok",
        "name": "MYRAA Desktop Control Agent",
        "version": __version__,
        "tools": sorted(TOOLS.keys()),
        "tool_count": len(TOOLS),
    }


@app.get("/tools", dependencies=[Depends(verify_agent_token)])
def list_tools() -> Dict[str, Any]:
    return {"tools": sorted(TOOLS.keys()), "count": len(TOOLS)}


@app.post("/system/theme", response_model=ExecuteResponse, dependencies=[Depends(verify_agent_token)])
async def system_theme(req: WindowsThemeRequest) -> ExecuteResponse:
    if not req.unlocked_desktop:
        return ExecuteResponse(
            ok=False,
            error="DESKTOP_GATE_LOCKED: Desktop control passcode verification is required to modify Windows OS theme.",
            tool="setWindowsTheme",
        )
    try:
        out = set_windows_theme(req.mode)
        return ExecuteResponse(ok=True, result=out, tool="setWindowsTheme")
    except ToolError as e:
        return ExecuteResponse(ok=False, error=e.message, tool="setWindowsTheme")
    except Exception as e:  # noqa: BLE001
        return ExecuteResponse(
            ok=False,
            error=f"Windows theme operation failed: {sanitize_diagnostic(str(e))}",
            tool="setWindowsTheme",
        )


@app.post("/execute", response_model=ExecuteResponse, dependencies=[Depends(verify_agent_token)])
async def execute(req: ExecuteRequest, request: Request) -> ExecuteResponse:
    tool = req.tool
    args = req.args or {}
    execution_id = req.execution_id or request.headers.get("x-execution-id")
    log.info("EXEC tool=%s execId=%s args=%s", tool, execution_id or "-", _short_args(args))

    if tool not in TOOLS:
        known = ", ".join(sorted(TOOLS.keys()))
        return ExecuteResponse(
            ok=False,
            error=f"Unknown tool '{tool}'. Known tools: {known}",
            tool=tool,
        )

    handler = TOOLS[tool]
    cancel_event = register_execution(execution_id)

    def _run_handler() -> Any:
        with bind_execution_context(execution_id, cancel_event), bind_unlocked_desktop_context(
            bool(req.unlocked_desktop)
        ), bind_authorized_locations_context(req.authorized_locations):
            return handler(args)

    loop = asyncio.get_running_loop()
    task = loop.run_in_executor(None, _run_handler)

    try:
        while not task.done():
            try:
                out = await asyncio.wait_for(asyncio.shield(task), timeout=0.1)
                break
            except asyncio.TimeoutError:
                if execution_id and await request.is_disconnected():
                    cancel_execution(execution_id)
        else:
            out = await task
    except ToolError as e:
        log.warning("ToolError in %s: %s", tool, e.message)
        return ExecuteResponse(ok=False, error=e.message, tool=tool)
    except Exception as e:  # noqa: BLE001
        sanitized_err = sanitize_diagnostic(str(e))
        log.error("Unhandled error in %s: %s", tool, sanitized_err)
        return ExecuteResponse(
            ok=False,
            error=f"Internal error in {tool}: {sanitized_err}",
            tool=tool,
        )
    finally:
        unregister_execution(execution_id)

    # Handlers return dicts like {"result": "..."}; pass the whole payload.
    result_text = ""
    if isinstance(out, dict):
        result_text = str(out.get("result", out))
    else:
        result_text = str(out)
    sanitized_log = sanitize_diagnostic(result_text[:160])
    log.info("DONE tool=%s -> %s", tool, sanitized_log)

    return ExecuteResponse(ok=True, result=out, tool=tool)


@app.post("/cancel", dependencies=[Depends(verify_agent_token)])
def cancel_active_execution(req: Optional[CancelRequest] = None) -> Dict[str, Any]:
    """Internal process-tree cancellation endpoint (does not change /tools count)."""
    exec_id = req.execution_id if req else None
    cancel_all = bool(req.all) if req else False
    killed = cancel_execution(execution_id=exec_id, cancel_all=cancel_all)
    return {"ok": True, "cancelled_processes": killed, "execution_id": exec_id, "all": cancel_all}


@app.post("/browser/extract", response_model=ExecuteResponse, dependencies=[Depends(verify_agent_token)])
def extract_browser_dom(req: Optional[BrowserExtractRequest] = None) -> ExecuteResponse:
    """Internal read-only Playwright DOM/visible-text snapshot endpoint (does not change /tools count)."""
    try:
        from .tools_browser import extract_active_page_dom_sync

        dom = extract_active_page_dom_sync({"selector": req.selector if req else None})
        return ExecuteResponse(ok=True, result=dom, tool="browser_extract")
    except ToolError as e:
        return ExecuteResponse(ok=False, error=e.message, tool="browser_extract")
    except Exception as e:  # noqa: BLE001
        return ExecuteResponse(
            ok=False,
            error=f"Internal error extracting browser DOM: {sanitize_diagnostic(str(e))}",
            tool="browser_extract",
        )


@app.get("/browser/status", dependencies=[Depends(verify_agent_token)])
def browser_status() -> Dict[str, Any]:
    """Internal browser runtime & session status endpoint (does not change /tools count)."""
    from .tools_browser import get_browser_status

    return {"ok": True, **get_browser_status()}


@app.post("/browser/close", response_model=ExecuteResponse, dependencies=[Depends(verify_agent_token)])
def close_browser_session() -> ExecuteResponse:
    """Internal browser cleanup endpoint (does not change /tools count)."""
    try:
        from .tools_browser import shutdown_browser

        shutdown_browser()
        return ExecuteResponse(ok=True, result={"closed": True}, tool="browser_close")
    except Exception as e:  # noqa: BLE001
        return ExecuteResponse(
            ok=False,
            error=f"Failed to close browser session: {sanitize_diagnostic(str(e))}",
            tool="browser_close",
        )


def sanitize_diagnostic(text: Any) -> str:
    """Sanitize sensitive paths, tokens, and credentials from diagnostics and logs."""
    if text is None:
        return ""
    s = str(text)
    # Strip stack trace lines
    s = re.sub(r'File "[^"]+", line \d+, in [^\n]+', "[internal stack frame]", s)
    # Strip Windows drive paths
    s = re.sub(r'[a-zA-Z]:\\(?:[^\s,;"\'<>()]+[/\\])*[^\s,;"\'<>()]+', "[PATH]", s)
    # Strip Unix paths
    s = re.sub(r'/(?:[a-zA-Z0-9_.-]+/)+[a-zA-Z0-9_.-]+', "[PATH]", s)
    # Strip Myraa / Sora tokens
    s = re.sub(r'\b(myraa|sora)_(?:at|rf|dt|admin|dev)_[a-zA-Z0-9_-]+', "[REDACTED_TOKEN]", s, flags=re.IGNORECASE)
    # Strip Google/Gemini API keys
    s = re.sub(r'AIza[0-9A-Za-z-_]{35}', "[REDACTED_KEY]", s)
    # Strip Bearer tokens
    s = re.sub(r'Bearer\s+[A-Za-z0-9._~+/-]+=*', "Bearer [REDACTED]", s, flags=re.IGNORECASE)
    return s


SENSITIVE_KEY_PATTERN = re.compile(
    r"(pass(word|code)?|secret|token|key|cred(ential)?|auth|bearer|pin|cookie|jwt)",
    re.IGNORECASE,
)


def _short_args(args: Dict[str, Any]) -> str:
    """Compact, log-safe representation of args (truncate long values and redact sensitive keys)."""
    parts = []
    for k, v in args.items():
        if SENSITIVE_KEY_PATTERN.search(k):
            s = "[REDACTED]"
        else:
            s = repr(v)
            if len(s) > 60:
                s = s[:60] + "…"
            s = sanitize_diagnostic(s)
        parts.append(f"{k}={s}")
    return "{" + ", ".join(parts) + "}"


def main() -> None:
    """Allow `python -m desktop_agent.main` to launch uvicorn."""
    import uvicorn

    host = os.environ.get("SORA_AGENT_HOST", "127.0.0.1")
    port = int(os.environ.get("SORA_AGENT_PORT", "8765"))
    log.info("Launching uvicorn on %s:%d", host, port)
    uvicorn.run(
        "desktop_agent.main:app",
        host=host,
        port=port,
        reload=False,
        log_level="info",
    )


if __name__ == "__main__":
    main()
