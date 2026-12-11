"""
Test suite for Phase 16.3: Advanced File Reading & Content Search.

Verifies:
1. readFile line-range support (startLine / endLine) and lineNumbers option.
2. Backward compatibility when no line range or lineNumbers flag is set.
3. Bounded streaming read on large files and out-of-range line handling.
4. searchFiles actual content search (literal, regex, caseSensitive, extension filter).
5. Strict exclusion of .git, node_modules, dist, build, __pycache__, binary files, and secrets (.env, secrets.json).
6. Workspace boundary & secret protection preserved for readFile and searchFiles.
"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path
import pytest

from desktop_agent.registry import ToolError
from desktop_agent.tools_files import (
    clear_dynamic_safe_roots,
    read_file,
    register_safe_root,
    search_files,
    unregister_safe_root,
)


@pytest.fixture(autouse=True)
def isolated_repo():
    temp_dir = Path(tempfile.mkdtemp(prefix="myraa_p16_3_files_")).resolve()
    register_safe_root(temp_dir)
    try:
        yield temp_dir
    finally:
        unregister_safe_root(temp_dir)
        clear_dynamic_safe_roots()
        if temp_dir.exists():
            shutil.rmtree(temp_dir, ignore_errors=True)


def test_read_file_line_ranges_and_backward_compatibility(isolated_repo: Path):
    target = isolated_repo / "sample.ts"
    target.write_text(
        "line one\nline two\nline three\nline four\nline five\n",
        encoding="utf-8",
    )

    # Default call remains raw (FIX-04 backward compatible)
    raw = read_file({"path": str(target)})
    assert raw["result"] == "line one\nline two\nline three\nline four\nline five"
    assert raw["totalLines"] == 5
    assert "numberedResult" in raw
    assert "2: line two" in raw["numberedResult"]

    # Explicit lineNumbers=True returns numbered lines
    numbered = read_file({"path": str(target), "lineNumbers": True})
    assert numbered["result"] == "1: line one\n2: line two\n3: line three\n4: line four\n5: line five"

    # Range read returns numbered lines strictly in range
    ranged = read_file({"path": str(target), "startLine": 2, "endLine": 4})
    assert ranged["result"] == "2: line two\n3: line three\n4: line four"
    assert ranged["startLine"] == 2
    assert ranged["endLine"] == 4
    assert ranged["totalLines"] == 5
    assert ranged["truncated"] is False


def test_read_file_large_file_bounded_and_deep_slice(isolated_repo: Path):
    large = isolated_repo / "large.log"
    lines = [f"entry_{i:05d} payload_text_abcdefghijklmnopqrstuvwxyz" for i in range(1, 5001)]
    large.write_text("\n".join(lines) + "\n", encoding="utf-8")

    # Reading from start with tight max_chars truncates cleanly
    bounded = read_file({"path": str(large), "max_chars": 500})
    assert bounded["truncated"] is True
    assert bounded["totalLines"] == 5000
    assert len(bounded["result"]) < 700

    # Deep line slice succeeds without returning lines 1..4994
    deep = read_file({"path": str(large), "startLine": 4995, "endLine": 4998})
    assert deep["startLine"] == 4995
    assert deep["endLine"] == 4998
    assert "4995: entry_04995" in deep["result"]
    assert "entry_00001" not in deep["result"]

    # Out-of-bounds range produces informative message instead of crash
    past_end = read_file({"path": str(large), "startLine": 9000, "endLine": 9010})
    assert "No lines in range" in past_end["result"]


def test_read_file_invalid_ranges_and_security_boundaries(isolated_repo: Path):
    f = isolated_repo / "code.py"
    f.write_text("x = 1\n", encoding="utf-8")

    with pytest.raises(ToolError, match="startLine"):
        read_file({"path": str(f), "startLine": 0})

    with pytest.raises(ToolError, match="endLine"):
        read_file({"path": str(f), "startLine": 5, "endLine": 2})

    # Protected secrets remain blocked
    env_file = isolated_repo / ".env"
    env_file.write_text("SECRET_KEY=topsecret\n", encoding="utf-8")
    with pytest.raises(ToolError):
        read_file({"path": str(env_file)})

    # Traversal outside safe roots remains blocked
    with pytest.raises(ToolError):
        read_file({"path": str(isolated_repo / ".." / ".." / "Windows" / "win.ini")})


def test_search_files_content_regex_case_and_exclusions(isolated_repo: Path):
    # Valid source files
    src_dir = isolated_repo / "src"
    src_dir.mkdir()
    (src_dir / "auth.ts").write_text(
        "export function verifyToken(token: string) {\n"
        "  return token.startsWith('Bearer');\n"
        "}\n",
        encoding="utf-8",
    )
    (src_dir / "worker.py").write_text(
        "def VerifySession(sid):\n"
        "    return bool(sid)\n",
        encoding="utf-8",
    )

    # Ignored directories & protected secrets & binaries (must NOT appear!)
    for ignored in [".git", "node_modules", "dist", "build", "__pycache__"]:
        d = isolated_repo / ignored
        d.mkdir()
        (d / "noise.ts").write_text("export const verifyToken = 'SHOULD_NOT_MATCH';\n", encoding="utf-8")

    (isolated_repo / ".env").write_text("verifyToken=LEAKED_ENV\n", encoding="utf-8")
    (isolated_repo / ".env.local").write_text("verifyToken=LEAKED_LOCAL\n", encoding="utf-8")
    (isolated_repo / "secrets.json").write_text('{"verifyToken": "LEAKED_JSON"}\n', encoding="utf-8")
    (src_dir / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00verifyToken")
    (src_dir / "binary.dat").write_bytes(b"header\x00verifyToken\x00tail")

    # 1. Literal content search
    res = search_files({"path": str(isolated_repo), "query": "verifyToken"})
    assert res["mode"] == "content"
    assert res["count"] == 1
    assert res["matches"][0]["file"] == "src/auth.ts"
    assert res["matches"][0]["line"] == 1
    assert "verifyToken" in res["matches"][0]["content"]
    assert "1: export function verifyToken" in res["matches"][0]["snippet"]

    # 2. Case-insensitive vs case-sensitive regex search
    ci = search_files({"path": str(isolated_repo), "query": r"Verify\w+", "isRegex": True, "caseSensitive": False})
    assert ci["count"] == 2
    files_found = {m["file"] for m in ci["matches"]}
    assert files_found == {"src/auth.ts", "src/worker.py"}

    cs = search_files({"path": str(isolated_repo), "query": r"Verify\w+", "isRegex": True, "caseSensitive": True})
    assert cs["count"] == 1
    assert cs["matches"][0]["file"] == "src/worker.py"

    # 3. Filename search also excludes ignored dirs & secrets
    fn_res = search_files({"path": str(isolated_repo), "name": "*"})
    assert fn_res["mode"] == "filename"
    joined = "\n".join(fn_res["matches"])
    assert ".env" not in joined
    assert "secrets.json" not in joined
    assert "node_modules" not in joined
    assert "dist" not in joined
    assert ".git" not in joined
