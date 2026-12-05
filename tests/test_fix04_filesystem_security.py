"""
Test suite for FIX-04: SEC-03 Filesystem Access Scope & Safe Roots Policy.

Verifies:
1. Operations within approved safe roots (workspace, temp safe root, desktop/docs/downloads) succeed.
2. Raw Windows drive roots (C:\\, D:\\) are rejected.
3. UNC/network paths (\\\\attacker\\share) are rejected.
4. Directory traversal (..) escaping safe roots is rejected.
5. Sensitive system directories (C:\\Windows, System32, Program Files) are rejected.
6. Sensitive credentials/secrets (.ssh/id_rsa, .aws, .env, secrets.json) are rejected.
7. Deleting a registered safe root directory itself is blocked.
8. Dynamic registration and unregistration of safe roots functions safely.
"""

from __future__ import annotations

import os
import shutil
import tempfile
from pathlib import Path
import pytest

from desktop_agent.registry import ToolError
from desktop_agent.tools_files import (
    clear_dynamic_safe_roots,
    create_file,
    delete_file,
    get_safe_roots,
    list_files,
    modify_file,
    move_file,
    open_file,
    open_folder,
    read_file,
    register_safe_root,
    rename_file,
    search_files,
    unregister_safe_root,
)


@pytest.fixture(autouse=True)
def isolated_workspace():
    """Create a temporary directory, register it as a dynamic safe root, and clean up after."""
    temp_dir = Path(tempfile.mkdtemp(prefix="myraa_sec03_test_")).resolve()
    register_safe_root(temp_dir)
    try:
        yield temp_dir
    finally:
        unregister_safe_root(temp_dir)
        clear_dynamic_safe_roots()
        if temp_dir.exists():
            shutil.rmtree(temp_dir, ignore_errors=True)


def test_approved_root_create_read_modify_delete(isolated_workspace: Path):
    """File operations within registered safe roots must succeed."""
    target_file = isolated_workspace / "sample.txt"

    # 1. Create file
    res_create = create_file({"path": str(target_file), "content": "Initial content"})
    assert "Created file" in res_create["result"]
    assert target_file.exists()

    # 2. Read file
    res_read = read_file({"path": str(target_file)})
    assert res_read["result"] == "Initial content"

    # 3. Modify file (append)
    res_mod = modify_file({"path": str(target_file), "mode": "append", "content": "More data"})
    assert "Appended" in res_mod["result"]
    assert "More data" in target_file.read_text(encoding="utf-8")

    # 4. Modify file (replace)
    res_rep = modify_file({
        "path": str(target_file),
        "mode": "replace",
        "target": "Initial",
        "replacement": "Updated",
    })
    assert "Replaced" in res_rep["result"]
    assert "Updated" in target_file.read_text(encoding="utf-8")

    # 5. Rename file
    res_ren = rename_file({"path": str(target_file), "new_name": "renamed.txt"})
    renamed_file = isolated_workspace / "renamed.txt"
    assert renamed_file.exists()
    assert not target_file.exists()

    # 6. Delete file (permanent)
    res_del = delete_file({"path": str(renamed_file), "permanent": True})
    assert "Permanently deleted" in res_del["result"]
    assert not renamed_file.exists()


def test_reject_raw_drive_roots():
    """Direct drive root paths (C:\\, D:\\) must be rejected."""
    for drive_path in ["C:\\", "c:/", "D:\\", "d:/", "C:", "D:"]:
        with pytest.raises(ToolError, match=r"outside MYRAA's authorized workspace roots|Direct drive root access|protected Windows system folder"):
            list_files({"path": drive_path})


def test_reject_unc_and_network_paths():
    """UNC network paths must be rejected immediately."""
    unc_paths = [
        r"\\attacker-server\share\exploit.txt",
        r"//evil.com/payload.py",
        r"\\127.0.0.1\c$\Windows\System32",
    ]
    for unc in unc_paths:
        with pytest.raises(ToolError, match=r"UNC and network paths are not permitted"):
            create_file({"path": unc, "content": "test"})

        with pytest.raises(ToolError, match=r"UNC and network paths are not permitted"):
            read_file({"path": unc})

        with pytest.raises(ToolError, match=r"UNC and network paths are not permitted"):
            list_files({"path": unc})


def test_reject_path_traversal(isolated_workspace: Path):
    """Directory traversal sequences (..) attempting to escape safe roots must be rejected."""
    traversal_targets = [
        str(isolated_workspace / ".." / "escaped.txt"),
        str(isolated_workspace / "sub" / ".." / ".." / "escaped.txt"),
        "../../sensitive.txt",
    ]
    for target in traversal_targets:
        with pytest.raises(ToolError, match=r"Directory traversal \(\.\.\) detected|outside MYRAA's authorized workspace roots"):
            create_file({"path": target, "content": "traversal"})


def test_reject_protected_system_paths():
    """Access to Windows system paths (C:\\Windows, System32, Program Files) must be blocked."""
    sys_paths = [
        r"C:\Windows\System32\drivers\etc\hosts",
        r"C:\Windows\explorer.exe",
        r"C:\Program Files\Common Files",
        r"C:\Program Files (x86)\Common Files",
    ]
    for sp in sys_paths:
        with pytest.raises(ToolError, match=r"protected Windows system folder|outside MYRAA's authorized workspace roots"):
            read_file({"path": sp})


def test_reject_credential_and_secret_patterns(isolated_workspace: Path):
    """Access to credentials, private keys, and environment secret files must be blocked even inside workspace."""
    sensitive_files = [
        isolated_workspace / ".env",
        isolated_workspace / ".env.production",
        isolated_workspace / "secrets.json",
        isolated_workspace / "credentials.json",
        isolated_workspace / "id_rsa",
        isolated_workspace / "id_ed25519",
        isolated_workspace / ".ssh" / "authorized_keys",
        isolated_workspace / ".aws" / "credentials",
    ]
    for sf in sensitive_files:
        with pytest.raises(ToolError, match=r"protected secret or credential pattern"):
            create_file({"path": str(sf), "content": "SECRET_KEY=12345"})


def test_block_deletion_of_safe_root_itself(isolated_workspace: Path):
    """Attempting to delete a registered safe root directory must be rejected."""
    with pytest.raises(ToolError, match=r"Deleting authorized safe root directory .* is strictly prohibited"):
        delete_file({"path": str(isolated_workspace), "permanent": True})


def test_move_file_boundary_validation(isolated_workspace: Path):
    """MoveFile must validate BOTH source and destination boundaries."""
    src = isolated_workspace / "valid_src.txt"
    src.write_text("Hello Move", encoding="utf-8")

    # 1. Invalid destination (raw drive or outside safe root)
    with pytest.raises(ToolError, match=r"outside MYRAA's authorized workspace roots|Direct drive root access|protected Windows system folder"):
        move_file({"path": str(src), "destination": r"C:\Windows\escaped.txt"})

    # 2. Invalid destination with UNC
    with pytest.raises(ToolError, match=r"UNC and network paths are not permitted"):
        move_file({"path": str(src), "destination": r"\\evil-host\share\exfil.txt"})

    # 3. Valid move within safe workspace
    dst = isolated_workspace / "moved_dst.txt"
    res_move = move_file({"path": str(src), "destination": str(dst)})
    assert "Moved" in res_move["result"]
    assert dst.exists()
    assert not src.exists()


def test_search_and_list_files_containment(isolated_workspace: Path):
    """ListFiles and SearchFiles must respect safe root containment."""
    sub = isolated_workspace / "subdir"
    sub.mkdir()
    (sub / "test1.py").write_text("print(1)", encoding="utf-8")
    (sub / "test2.js").write_text("console.log(2)", encoding="utf-8")

    # List files
    res_list = list_files({"path": str(sub)})
    assert res_list["count"] == 2

    # Search files
    res_search = search_files({"path": str(sub), "extension": "py"})
    assert res_search["count"] == 1
    assert "test1.py" in res_search["matches"][0]

    # Attempting to list outside safe root
    with pytest.raises(ToolError, match=r"outside MYRAA's authorized workspace roots|protected Windows system folder"):
        list_files({"path": r"C:\Windows"})
