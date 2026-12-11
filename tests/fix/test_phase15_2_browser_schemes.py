"""
MYRAA — Phase 15.2 Desktop Browser Navigation Scheme Security Tests

Verifies that desktop_agent.tools_browser and desktop_agent.tools_websites
block dangerous schemes (javascript:, data:, blob:, file:, vbscript:) while
preserving safe https:// and about:blank behavior.
"""

import pytest
from desktop_agent.registry import ToolError
from desktop_agent.tools_browser import is_restricted_destination, _normalize_url as normalize_browser_url
from desktop_agent.tools_websites import _normalize_url as normalize_website_url


@pytest.mark.parametrize(
    "bad_url",
    [
        "javascript:alert(1)",
        "JAVASCRIPT:fetch('http://evil.example')",
        "data:text/html,<script>alert(1)</script>",
        "blob:https://example.com/uuid-1234",
        "file:///C:/Windows/System32/drivers/etc/hosts",
        "vbscript:msgbox(1)",
        "about:config",
    ],
)
def test_browser_blocks_dangerous_schemes(bad_url: str):
    restricted, reason = is_restricted_destination(bad_url)
    assert restricted is True, f"Expected restricted=True for {bad_url}, got reason={reason}"

    with pytest.raises(ToolError):
        normalize_browser_url(bad_url)

    with pytest.raises(ToolError):
        normalize_website_url(bad_url)


def test_browser_allows_about_blank_and_public_https():
    restricted_blank, _ = is_restricted_destination("about:blank")
    assert restricted_blank is False
    assert normalize_browser_url("about:blank") == "about:blank"

    assert normalize_browser_url("example.com") == "https://example.com"
    assert normalize_website_url("https://react.dev") == "https://react.dev"
