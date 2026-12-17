"""FIX 2 regression tests for real Playwright runtime, lifecycle, diagnostics, and SSRF."""

from __future__ import annotations

import asyncio
import base64
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from desktop_agent.main import app, get_expected_auth_token
from desktop_agent.registry import DESKTOP_TOOL_NAMES, STATE, TOOLS, ToolError
from desktop_agent.tools_browser import (
    _ensure_browser_async,
    browser_open,
    get_browser_status,
    is_restricted_destination,
    shutdown_browser,
)


def test_desktop_tool_count_invariants_still_exact():
    assert len(DESKTOP_TOOL_NAMES) == 61
    assert len(TOOLS) == 62


def test_browser_runtime_detection_and_real_example_com_navigation(monkeypatch):
    monkeypatch.setenv("MYRAA_BROWSER_HEADLESS", "1")
    shutdown_browser()

    status = get_browser_status()
    assert status["playwrightInstalled"] is True
    assert status["executableExists"] is True
    assert status["executablePath"]

    client = TestClient(app)
    token = get_expected_auth_token()

    try:
        # 1. Navigate to https://example.com via real FastAPI /execute + Playwright Chromium
        res = client.post(
            "/execute",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "tool": "desktopBrowserOpen",
                "args": {
                    "url": "https://example.com",
                    "extractDom": True,
                    "screenshot": True,
                    "headless": True,
                },
                "unlocked_desktop": True,
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["ok"] is True, f"Expected real example.com navigation to succeed, got: {body}"
        out = body["result"]
        assert out["opened"] is True
        assert out["verified"] is True
        assert "example.com" in out["url"]
        assert out["httpStatus"] == 200
        assert "Example Domain" in out["title"]
        assert "documentation examples" in out["content"].lower()
        assert "documentation examples" in out["dom"]["visibleText"].lower()

        # Verify valid PNG screenshot bytes
        png_bytes = base64.b64decode(out["screenshotBase64"])
        assert png_bytes.startswith(b"\x89PNG\r\n\x1a\n")

        first_browser_obj = STATE.browser
        assert first_browser_obj is not None

        # 2. Reuse active browser session on second navigation (no duplicate Chromium process)
        res2 = client.post(
            "/execute",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "tool": "desktopBrowserNavigate",
                "args": {"url": "https://example.com/", "headless": True},
                "unlocked_desktop": True,
            },
        )
        assert res2.status_code == 200
        assert res2.json()["ok"] is True
        assert STATE.browser is first_browser_obj

        # 3. Verify /browser/status reports live connected session
        st_res = client.get("/browser/status", headers={"Authorization": f"Bearer {token}"})
        assert st_res.status_code == 200
        assert st_res.json()["browserConnected"] is True
        assert st_res.json()["openTabCount"] >= 1
    finally:
        # 4. Clean browser shutdown via /browser/close
        close_res = client.post("/browser/close", headers={"Authorization": f"Bearer {token}"})
        assert close_res.status_code == 200
        assert STATE.browser is None


def test_concurrent_browser_ensure_spawns_single_browser_instance(monkeypatch):
    monkeypatch.setenv("MYRAA_BROWSER_HEADLESS", "1")
    shutdown_browser()

    launch_calls = 0
    fake_browser = MagicMock()
    fake_browser.is_connected.return_value = True
    fake_browser.close = AsyncMock()
    fake_page = MagicMock()
    fake_page.is_closed.return_value = False
    fake_ctx = MagicMock()
    fake_ctx.pages = [fake_page]
    fake_ctx.route = AsyncMock()
    fake_ctx.new_page = AsyncMock(return_value=fake_page)
    fake_browser.new_context = AsyncMock(return_value=fake_ctx)

    async def fake_launch(**kwargs):
        nonlocal launch_calls
        launch_calls += 1
        await asyncio.sleep(0.05)
        return fake_browser

    fake_pw = MagicMock()
    fake_pw.chromium = MagicMock()
    fake_pw.chromium.executable_path = __file__
    fake_pw.chromium.launch = fake_launch
    fake_pw.stop = AsyncMock()

    async def _run_concurrent():
        with patch("playwright.async_api.async_playwright") as mock_apw:
            ctx_mgr = MagicMock()
            ctx_mgr.start = AsyncMock(return_value=fake_pw)
            mock_apw.return_value = ctx_mgr
            pages = await asyncio.gather(
                _ensure_browser_async(headless=True),
                _ensure_browser_async(headless=True),
                _ensure_browser_async(headless=True),
            )
            assert all(p is fake_page for p in pages)

    try:
        asyncio.run(_run_concurrent())
        assert launch_calls == 1
    finally:
        STATE.reset_playwright()


def test_missing_browser_binary_timeout_and_ssrf_diagnostics(monkeypatch):
    shutdown_browser()
    # 1. Missing browser binary diagnostic
    monkeypatch.setenv("MYRAA_CHROMIUM_PATH", r"C:\nonexistent\myraa-missing-chrome\chrome.exe")
    with pytest.raises(ToolError, match=r"BROWSER_BINARY_MISSING"):
        asyncio.run(browser_open({"url": "https://example.com", "headless": True}))
    monkeypatch.delenv("MYRAA_CHROMIUM_PATH", raising=False)

    # 2. Timeout error diagnostic
    mock_page = MagicMock()
    mock_page.goto = AsyncMock(side_effect=TimeoutError("Timeout 20000ms exceeded"))
    with patch("desktop_agent.tools_browser.is_restricted_destination", return_value=(False, "ok")), patch(
        "desktop_agent.tools_browser._page", new=AsyncMock(return_value=mock_page)
    ):
        with pytest.raises(ToolError, match=r"BROWSER_TIMEOUT"):
            asyncio.run(browser_open({"url": "https://example.com"}))

    # 3. SSRF restrictions remain enforced
    for bad in (
        "http://127.0.0.1:3000",
        "http://localhost/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1",
        "http://192.168.1.1",
        "file:///C:/Windows/System32/drivers/etc/hosts",
        "javascript:alert(1)",
    ):
        restricted, _ = is_restricted_destination(bad)
        assert restricted is True, f"SSRF check failed to block {bad}"
