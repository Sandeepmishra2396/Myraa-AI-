"""FIX 1 regression tests for Python Desktop Agent location grants, ACL error reporting, and escapes."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from pathlib import Path
from unittest.mock import patch

import pytest

from desktop_agent.registry import ToolError
from desktop_agent.tools_applications import open_in_vscode
from desktop_agent.tools_files import (
    bind_authorized_locations_context,
    create_file,
    delete_file,
    list_files,
    modify_file,
    open_file,
    open_folder,
    read_file,
    search_files,
)


def test_python_location_grants_folder_and_individual_file_and_revocation():
    tmp_root = Path(tempfile.mkdtemp(prefix="myraa_py_fix1_")).resolve()
    try:
        sandbox = tmp_root / "MYRAA_SANDBOX"
        sub = sandbox / "sub"
        sub.mkdir(parents=True)
        note = sub / "note.txt"
        note.write_text("sandbox content", encoding="utf-8")

        sibling_prefix = tmp_root / "MYRAA_SANDBOX_OTHER"
        sibling_prefix.mkdir()
        (sibling_prefix / "secret.txt").write_text("nope", encoding="utf-8")

        single_dir = tmp_root / "SINGLE"
        single_dir.mkdir()
        single_ok = single_dir / "one.txt"
        single_no = single_dir / "two.txt"
        single_ok.write_text("one", encoding="utf-8")
        single_no.write_text("two", encoding="utf-8")

        # 1. Ungranted external folder is blocked with explicit LOCATION_NOT_AUTHORIZED message
        with pytest.raises(ToolError, match=r"Location not yet authorized"):
            list_files({"path": str(sandbox)})

        # 2. Folder grant allows list, search, read, openFolder, openFile, openInVsCode on folder & subfolder
        grants = [{"path": str(sandbox), "type": "folder", "access": "read"}]
        with bind_authorized_locations_context(grants):
            listed = list_files({"path": str(sub)})
            assert "note.txt" in listed["items"]

            searched = search_files({"folder": str(sandbox), "extension": "txt"})
            assert searched["count"] == 1

            read_res = read_file({"path": str(note)})
            assert read_res["result"] == "sandbox content"

            with patch("desktop_agent.tools_files.subprocess.Popen"):
                open_res = open_folder({"path": str(sub)})
                assert "Opened folder" in open_res["result"]

            with patch("desktop_agent.tools_files.os.startfile"):
                f_res = open_file({"path": str(note)})
                assert "Opened file" in f_res["result"]

            with patch("desktop_agent.tools_applications._find_vscode_path", return_value="code"), patch(
                "desktop_agent.tools_applications.subprocess.Popen"
            ):
                vs_res = open_in_vscode({"path": str(sub)})
                assert vs_res["launched"] is True

            # Prefix sibling is NOT authorized
            with pytest.raises(ToolError, match=r"Location not yet authorized"):
                read_file({"path": str(sibling_prefix / "secret.txt")})

            # Read grant does NOT silently authorize write/delete
            with pytest.raises(ToolError, match=r"READ_ONLY_GRANT"):
                modify_file({"path": str(note), "content": "hacked"})
            with pytest.raises(ToolError, match=r"READ_ONLY_GRANT"):
                create_file({"path": str(sandbox / "new.txt"), "content": "x"})
            with pytest.raises(ToolError, match=r"READ_ONLY_GRANT"):
                delete_file({"path": str(note)})

        # 3. Individual file grant permits ONLY that exact file
        file_grants = [{"path": str(single_ok), "type": "file", "access": "read"}]
        with bind_authorized_locations_context(file_grants):
            assert read_file({"path": str(single_ok)})["result"] == "one"
            with pytest.raises(ToolError, match=r"Location not yet authorized"):
                read_file({"path": str(single_no)})
            with pytest.raises(ToolError, match=r"Location not yet authorized"):
                list_files({"path": str(single_dir)})

        # 4. Revocation (empty grants) blocks again
        with bind_authorized_locations_context([]):
            with pytest.raises(ToolError, match=r"Location not yet authorized"):
                read_file({"path": str(note)})
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


def test_python_persisted_grant_file_windows_acl_unsupported_type_and_junction_escape(monkeypatch):
    tmp_root = Path(tempfile.mkdtemp(prefix="myraa_py_fix1_acl_")).resolve()
    try:
        data_dir = tmp_root / "data"
        data_dir.mkdir()
        monkeypatch.setenv("MYRAA_DATA_DIR", str(data_dir))

        sandbox = tmp_root / "MYRAA_SANDBOX"
        sandbox.mkdir()
        sample = sandbox / "sample.txt"
        sample.write_text("persisted ok", encoding="utf-8")
        outside = tmp_root / "OUTSIDE"
        outside.mkdir()
        (outside / "secret.txt").write_text("outside", encoding="utf-8")

        # Write persisted location_grants.json (simulating restart without ctx override)
        (data_dir / "location_grants.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "grants": [
                        {
                            "id": "g1",
                            "path": str(sandbox),
                            "canonicalPath": str(sandbox),
                            "type": "folder",
                            "access": "read",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )

        # Persisted grant works directly
        assert read_file({"path": str(sample)})["result"] == "persisted ok"

        # 7. Windows ACL PermissionError reported accurately
        with patch.object(Path, "open", side_effect=PermissionError(13, "Access is denied")):
            with pytest.raises(ToolError, match=r"Windows OS permission denied"):
                read_file({"path": str(sample)})

        # Unsupported file association error (WinError 1155)
        err_1155 = OSError("No application is associated")
        err_1155.winerror = 1155
        with patch("desktop_agent.tools_files.os.startfile", side_effect=err_1155):
            with pytest.raises(ToolError, match=r"Unsupported file type"):
                open_file({"path": str(sample)})

        # Junction escape from inside granted folder to outside folder MUST be blocked
        junction_path = sandbox / "escape_link"
        created_real_junction = False
        try:
            import subprocess
            subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(junction_path), str(outside)],
                check=True,
                capture_output=True,
            )
            created_real_junction = True
        except Exception:
            created_real_junction = False

        if created_real_junction:
            try:
                with pytest.raises(ToolError, match=r"junction escape blocked"):
                    read_file({"path": str(junction_path / "secret.txt")})
            finally:
                try:
                    os.rmdir(str(junction_path))
                except Exception:
                    pass
        else:
            from desktop_agent.tools_files import _ensure_safe
            with patch("desktop_agent.tools_files._resolve_deepest_real_path") as mock_real:
                def _fake_real(p: Path) -> Path:
                    if "escape_link" in str(p):
                        return outside / "secret.txt"
                    return p
                mock_real.side_effect = _fake_real
                with pytest.raises(ToolError, match=r"junction escape blocked"):
                    _ensure_safe(junction_path / "secret.txt", operation="read")
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
