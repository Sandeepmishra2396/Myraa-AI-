"""Tests for unlocked desktop filesystem access in desktop_agent."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path
import pytest

from desktop_agent.registry import ToolError
from desktop_agent.tools_files import (
    _ensure_safe,
    _resolve_file,
    _resolve_folder,
    bind_unlocked_desktop_context,
    create_file,
    list_files,
    modify_file,
    move_file,
    read_file,
)


def test_locked_context_still_enforces_safe_roots():
    temp_dir = Path(tempfile.mkdtemp(prefix="myraa_locked_test_")).resolve()
    try:
        outside_file = temp_dir / "note.txt"
        outside_file.write_text("secret", encoding="utf-8")
        with pytest.raises(ToolError, match=r"outside MYRAA's authorized workspace roots"):
            read_file({"path": str(outside_file)})
        with pytest.raises(ToolError, match=r"Direct drive root access|outside MYRAA's authorized workspace roots"):
            list_files({"path": "D:\\"})
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def test_unlocked_context_allows_arbitrary_user_folders_and_drive_browse():
    temp_dir = Path(tempfile.mkdtemp(prefix="myraa_unlocked_py_")).resolve()
    try:
        # Friendly drive phrases resolve to drive root and drive subpaths
        assert _resolve_folder("d drive") == Path("D:\\")
        assert _resolve_folder("c drive") == Path("C:\\")
        assert _resolve_folder("drive d") == Path("D:\\")
        assert _resolve_folder("d drive/MyProject") == Path("D:\\MyProject")

        with bind_unlocked_desktop_context(True):
            # Fuzzy folder/file resolution across case and spacing
            fuzzy_dir = temp_dir / "My Cool Project"
            fuzzy_dir.mkdir()
            fuzzy_file = fuzzy_dir / "Main Notes.txt"
            fuzzy_file.write_text("fuzzy ok", encoding="utf-8")
            assert _resolve_folder(str(temp_dir / "mycoolproject")) == fuzzy_dir.resolve()
            assert _resolve_file(str(temp_dir / "mycoolproject" / "main notes"), must_exist=True) == fuzzy_file.resolve()

            # moveFile into a directory with trailing slash moves cleanly
            dest_sub = temp_dir / "TargetDir"
            dest_sub.mkdir()
            move_src = temp_dir / "to_move.txt"
            move_src.write_text("move me", encoding="utf-8")
            res_mv = move_file({"path": str(move_src), "destination": str(dest_sub) + "\\"})
            assert (dest_sub / "to_move.txt").exists()
            assert "Moved" in res_mv["result"]

            # Browse/open drive root allowed when allow_drive_root=True
            _ensure_safe(Path("D:\\"), allow_drive_root=True)
            # Writing/deleting raw drive root itself remains blocked
            with pytest.raises(ToolError, match=r"Direct drive root access"):
                _ensure_safe(Path("D:\\"), allow_drive_root=False)

            # Arbitrary user directory outside SAFE_ROOTS can be read, listed, created, modified
            target = temp_dir / "demo.txt"
            res_c = create_file({"path": str(target), "content": "hello"})
            assert "Created file" in res_c["result"]

            res_r = read_file({"path": str(target)})
            assert res_r["result"] == "hello"

            res_l = list_files({"path": str(temp_dir)})
            assert res_l["count"] == 3
            assert "demo.txt" in res_l["items"]

            res_m = modify_file({"path": str(target), "content": "updated", "mode": "overwrite"})
            assert "Updated" in res_m["result"]
            assert target.read_text(encoding="utf-8") == "updated"

            # System folders, UNC, traversal, and secrets MUST remain blocked even when unlocked
            with pytest.raises(ToolError, match=r"protected Windows system folder"):
                read_file({"path": r"C:\Windows\System32\drivers\etc\hosts"})
            with pytest.raises(ToolError, match=r"UNC and network paths"):
                read_file({"path": r"\\evil\share\file.txt"})
            with pytest.raises(ToolError, match=r"Directory traversal"):
                _ensure_safe(temp_dir / ".." / "escape.txt")
            with pytest.raises(ToolError, match=r"protected secret or credential pattern"):
                create_file({"path": str(temp_dir / ".env"), "content": "SECRET=1"})
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
