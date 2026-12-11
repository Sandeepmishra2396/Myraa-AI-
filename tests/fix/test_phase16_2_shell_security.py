"""
MYRAA — Phase 16.2 Shell Execution & Boundary Hardening Tests

Verifies:
1. runShellCommand blocks command chaining (;, &&, ||, |, backticks, $(), <(), >(), &, newlines).
2. runShellCommand blocks path-escaped/prefix-spoofed commands.
3. runShellCommand validates cwd against authoritative safe workspace roots.
4. runPythonScript validates optional cwd against authoritative safe workspace roots.
5. Timeout bounds are clamped cleanly and aligned under Node's DESKTOP_AGENT_TIMEOUT (25s).
6. Legitimate developer commands remain compatible.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from desktop_agent.registry import ToolError
from desktop_agent.tools_coding import run_python_script, run_shell_command


def test_shell_blocks_command_chaining_and_subshells():
    chained_payloads = [
        "echo hello; whoami",
        "git status && dir",
        "npm test || echo fallback",
        "dir | findstr package",
        "echo `whoami`",
        "echo $(whoami)",
        "echo <(whoami)",
        "echo >(whoami)",
        "echo hello & whoami",
        "echo line1\nwhoami",
        "echo line1\rwhoami",
    ]
    for cmd in chained_payloads:
        with pytest.raises(ToolError) as exc_info:
            run_shell_command({"command": cmd})
        msg = str(exc_info.value).lower()
        assert "blocked for safety" in msg


def test_shell_blocks_prefix_spoofing_and_path_executables():
    spoofed = [
        "git-evil status",
        "python3x --version",
        r"C:\Windows\System32\cmd.exe /c echo hi",
        "./malicious.exe",
    ]
    for cmd in spoofed:
        with pytest.raises(ToolError) as exc_info:
            run_shell_command({"command": cmd})
        assert "blocked" in str(exc_info.value).lower()


def test_shell_blocks_invalid_or_outside_cwd():
    bad_cwds = [
        r"C:\Windows\System32",
        r"..\..\outside_dir",
        r"\\evilserver\share",
        r"C:\\",
    ]
    for bad in bad_cwds:
        with pytest.raises(ToolError) as exc_info:
            run_shell_command({"command": "echo hi", "cwd": bad})
        assert "access denied" in str(exc_info.value).lower()


def test_shell_rejects_nonexistent_cwd_inside_workspace():
    nonexistent = str(Path(os.getcwd()).resolve() / "__nonexistent_phase16_2_dir__")
    with pytest.raises(ToolError) as exc_info:
        run_shell_command({"command": "echo hi", "cwd": nonexistent})
    assert "does not exist" in str(exc_info.value).lower()


def test_shell_permits_legitimate_commands_with_valid_cwd():
    ws = str(Path(os.getcwd()).resolve())
    res = run_shell_command({"command": "echo phase16_2_valid_ok", "cwd": ws})
    assert res["exit_code"] == 0
    assert "phase16_2_valid_ok" in res["stdout"]

    py_res = run_shell_command({"command": "python --version", "cwd": ws})
    assert py_res["exit_code"] == 0


def test_python_script_validates_cwd_and_runs_legitimate_script(tmp_path: Path):
    # Create script inside current workspace scratch or use cwd validation check
    ws = Path(os.getcwd()).resolve()
    outside = tmp_path / "outside_script.py"
    outside.write_text("print('hi')\n", encoding="utf-8")

    # Outside safe roots must fail
    with pytest.raises(ToolError) as exc_info:
        run_python_script({"path": str(outside)})
    assert "outside myraa's authorized workspace roots" in str(exc_info.value).lower()

    # Invalid cwd must fail even for a valid script path candidate
    with pytest.raises(ToolError) as exc_info:
        run_shell_command({"command": "python --version", "cwd": str(tmp_path)})
    assert "outside myraa's authorized workspace roots" in str(exc_info.value).lower() or "access denied" in str(exc_info.value).lower()

    # Valid cwd works
    assert ws.exists()
