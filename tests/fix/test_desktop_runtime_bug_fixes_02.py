"""Focused Python regression tests for MYRAA Desktop Runtime Bug Fix Sprint (02)."""

from __future__ import annotations

import os
import platform
import shutil
import tempfile
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from desktop_agent.main import app, get_expected_auth_token
from desktop_agent.registry import DESKTOP_TOOL_NAMES, TOOLS, ToolError
from desktop_agent.tools_files import (
    _ensure_safe,
    _resolve_folder,
    bind_unlocked_desktop_context,
    create_file,
    list_files,
    open_folder,
)
from desktop_agent.tools_system import set_windows_theme


def test_desktop_tool_count_invariants_preserved():
    assert len(DESKTOP_TOOL_NAMES) == 61
    assert len(TOOLS) == 62
    client = TestClient(app)
    res = client.get("/health")
    assert res.status_code == 200
    assert res.json()["tool_count"] == 62


def test_windows_theme_endpoint_auth_gate_and_verification():
    client = TestClient(app)
    token = get_expected_auth_token()

    # 1. Missing Bearer token -> 401
    res_unauth = client.post("/system/theme", json={"mode": "dark", "unlocked_desktop": True})
    assert res_unauth.status_code == 401

    # 2. Locked desktop gate -> denied fail-closed
    res_locked = client.post(
        "/system/theme",
        headers={"Authorization": f"Bearer {token}"},
        json={"mode": "dark", "unlocked_desktop": False},
    )
    assert res_locked.status_code == 200
    assert res_locked.json()["ok"] is False
    assert "DESKTOP_GATE_LOCKED" in res_locked.json()["error"]

    # 3. Unlocked desktop -> calls set_windows_theme and verifies state
    with patch("desktop_agent.main.set_windows_theme") as mock_theme:
        mock_theme.return_value = {
            "ok": True,
            "verified": True,
            "target": "windows",
            "mode": "dark",
            "appsUseLightTheme": 0,
            "systemUsesLightTheme": 0,
            "result": "Windows OS theme switched to dark mode and verified.",
        }
        res_ok = client.post(
            "/system/theme",
            headers={"Authorization": f"Bearer {token}"},
            json={"mode": "dark", "unlocked_desktop": True},
        )
        assert res_ok.status_code == 200
        data = res_ok.json()
        assert data["ok"] is True
        assert data["result"]["verified"] is True
        mock_theme.assert_called_once_with("dark")

    # 4. Non-Windows OS explicitly fails unsupported (never claims success)
    with patch("desktop_agent.tools_system.platform.system", return_value="Linux"):
        with pytest.raises(ToolError, match=r"UNSUPPORTED_OS"):
            set_windows_theme("dark")

    # 5. Real Windows read-only status check (does not mutate user OS theme)
    if platform.system() == "Windows":
        status_res = set_windows_theme("status")
        assert status_res["ok"] is True
        assert status_res["verified"] is True
        assert status_res["mode"] in {"light", "dark"}


def test_drive_root_open_list_separation_and_symlink_escape_protection():
    # Drive aliases normalize cleanly without C-drive CWD trap
    assert _resolve_folder("C:") == Path("C:\\")
    assert _resolve_folder("D:") == Path("D:\\")
    assert _resolve_folder("local disk (C:)") == Path("C:\\")

    with bind_unlocked_desktop_context(True):
        # C:\ and D:\ listing permitted when unlocked (if drive exists)
        if Path("C:\\").exists():
            res_c = list_files({"path": "C:\\"})
            assert "items" in res_c
            assert isinstance(res_c["count"], int)

        if Path("D:\\").exists():
            res_d = list_files({"path": "D:\\"})
            assert "items" in res_d

        # openFolder on C:\ with mocked Explorer launch succeeds cleanly without arbitrary write perms
        if platform.system() == "Windows" and Path("C:\\").exists():
            with patch("desktop_agent.tools_files.subprocess.Popen") as mock_popen:
                res_open_c = open_folder({"path": "C:\\"})
                assert "Opened folder" in res_open_c["result"]
                mock_popen.assert_called_once()

        # Write/create directly on drive root remains strictly blocked
        with pytest.raises(ToolError, match=r"Direct drive root access"):
            create_file({"path": "C:\\", "content": "nope"})

        # Protected paths give specific denial messages
        with pytest.raises(ToolError, match=r"protected Windows system folder"):
            open_folder({"path": r"C:\Windows\System32"})

        with pytest.raises(ToolError, match=r"protected secret or credential pattern"):
            _ensure_safe(Path(r"D:\Projects\.env"), allow_drive_root=True)

        # Symlink / junction escape into C:\Windows must be blocked via canonical resolution
        tmp_dir = Path(tempfile.mkdtemp(prefix="myraa_sym_test_")).resolve()
        try:
            fake_link = tmp_dir / "escape_link"
            with patch(
                "desktop_agent.tools_files._resolve_deepest_real_path",
                return_value=Path(r"C:\Windows\System32"),
            ):
                with pytest.raises(ToolError, match=r"protected Windows system folder"):
                    _ensure_safe(fake_link, allow_drive_root=True)
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
