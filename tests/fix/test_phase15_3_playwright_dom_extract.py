"""Phase 15.3 regression tests for Playwright DOM extraction helper & FastAPI endpoint."""

import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from desktop_agent.main import app, get_expected_auth_token
from desktop_agent.registry import DESKTOP_TOOL_NAMES, STATE, TOOLS
from desktop_agent.tools_browser import _extract_page_snapshot, browser_open, extract_active_page_dom


def test_desktop_tool_count_preserved():
    """Preserve exact 62 registered desktop tools across Phase 15.3."""
    assert len(DESKTOP_TOOL_NAMES) == 61
    assert len(TOOLS) == 62


def test_extract_page_snapshot_reads_html_and_visible_text():
    page = MagicMock()
    page.url = "https://react.dev/reference/react"
    page.title = AsyncMock(return_value="React Reference")
    page.content = AsyncMock(return_value="<html><body><h1>Hooks</h1><p>useState Hook</p></body></html>")
    page.inner_text = AsyncMock(return_value="Hooks\nuseState Hook")

    snap = asyncio.run(_extract_page_snapshot(page))

    assert snap["url"] == "https://react.dev/reference/react"
    assert snap["title"] == "React Reference"
    assert "<h1>Hooks</h1>" in snap["html"]
    assert "useState Hook" in snap["visibleText"]
    assert snap["extractedFrom"] == "playwright"


def test_extract_page_snapshot_blocks_unsafe_scheme_and_metadata_ip():
    bad_page = MagicMock()
    bad_page.url = "http://169.254.169.254/latest/meta-data/"
    with pytest.raises(Exception, match="Navigation blocked"):
        asyncio.run(_extract_page_snapshot(bad_page))

    js_page = MagicMock()
    js_page.url = "javascript:alert(document.cookie)"
    with pytest.raises(Exception, match="Blocked unsafe page URL"):
        asyncio.run(_extract_page_snapshot(js_page))


def test_browser_extract_endpoint_requires_bearer_auth_and_returns_dom(monkeypatch):
    client = TestClient(app)

    unauth = client.post("/browser/extract", json={})
    assert unauth.status_code == 401

    mock_page = MagicMock()
    mock_page.url = "https://vite.dev/guide/"
    mock_page.is_closed.return_value = False
    mock_page.title = AsyncMock(return_value="Getting Started | Vite")
    mock_page.content = AsyncMock(return_value="<html><body><h1>Getting Started</h1></body></html>")
    mock_page.inner_text = AsyncMock(return_value="Getting Started")

    STATE.page = mock_page
    try:
        token = get_expected_auth_token()
        auth_res = client.post(
            "/browser/extract",
            headers={"Authorization": f"Bearer {token}"},
            json={},
        )
        assert auth_res.status_code == 200
        body = auth_res.json()
        assert body["ok"] is True
        assert body["result"]["title"] == "Getting Started | Vite"
        assert "Getting Started" in body["result"]["visibleText"]
    finally:
        STATE.page = None


def test_extract_active_page_dom_fails_when_no_page_open():
    STATE.page = None
    STATE.context = None
    with pytest.raises(Exception, match="No active browser page"):
        asyncio.run(extract_active_page_dom({}))


def test_browser_open_with_extract_dom_attaches_snapshot(monkeypatch):
    mock_page = MagicMock()
    mock_page.url = "https://example.org/docs"
    mock_page.goto = AsyncMock(return_value=None)
    mock_page.title = AsyncMock(return_value="Example Docs")
    mock_page.content = AsyncMock(return_value="<html><body><main>Rendered body</main></body></html>")
    mock_page.inner_text = AsyncMock(return_value="Rendered body")

    monkeypatch.setattr("desktop_agent.tools_browser.is_restricted_destination", lambda url: (False, None))
    monkeypatch.setattr("desktop_agent.tools_browser._page", AsyncMock(return_value=mock_page))

    res = asyncio.run(browser_open({"url": "https://example.org/docs", "extractDom": True}))
    assert res["url"] == "https://example.org/docs"
    assert res["dom"]["title"] == "Example Docs"
    assert "Rendered body" in res["dom"]["visibleText"]
