"""
File management: create / read / rename / delete / move / open / search.

Safety model:
  * All paths are resolved with expanduser and normalized to absolute.
  * Deletion sends files/folders to the Recycle Bin via `send2trash` when
    available (preferred), and otherwise refuses to delete rather than
    permanently removing data.
  * Operations are confined to a set of SAFE_ROOTS by default; paths that
    escape these roots (e.g. C:\\Windows) are rejected unless explicitly
    marked `allow_anywhere` by the caller.
"""

from __future__ import annotations

import fnmatch
import os
import platform
import re
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional

from .registry import ToolError, register

IGNORED_SEARCH_DIRS = {
    ".git",
    "node_modules",
    "dist",
    "build",
    "out",
    "target",
    ".next",
    ".nuxt",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    ".idea",
    ".vscode",
    "coverage",
    ".turbo",
    "release",
    ".cache",
    ".svn",
    ".hg",
    "bower_components",
    ".electron",
    "agent_dist",
    "scratch",
    "logs",
    ".pytest_cache",
}

BINARY_EXTENSIONS = {
    ".exe", ".dll", ".so", ".dylib", ".bin", ".iso", ".zip", ".tar", ".gz", ".7z", ".rar",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".mp3", ".mp4", ".wav", ".ogg",
    ".vrm", ".glb", ".gltf", ".pdf", ".woff", ".woff2", ".ttf", ".eot", ".pyc", ".pyo",
    ".pyd", ".map", ".sqlite", ".db",
}

_SECRET_PATH_PATTERNS = (
    re.compile(r"(?:^|[\\/])\.ssh(?:$|[\\/])", re.I),
    re.compile(r"(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:$|\.)", re.I),
    re.compile(r"(?:^|[\\/])known_hosts(?:$|\.)", re.I),
    re.compile(r"(?:^|[\\/])authorized_keys(?:$|\.)", re.I),
    re.compile(r"(?:^|[\\/])\.aws(?:$|[\\/])", re.I),
    re.compile(r"(?:^|[\\/])\.azure(?:$|[\\/])", re.I),
    re.compile(r"(?:^|[\\/])\.config[\\/]gcloud(?:$|[\\/])", re.I),
    re.compile(r"(?:^|[\\/])\.gnupg(?:$|[\\/])", re.I),
    re.compile(r"\.env(?:\..+)?$", re.I),
    re.compile(r"(?:^|[\\/])secrets?\.json$", re.I),
    re.compile(r"(?:^|[\\/])credentials?\.json$", re.I),
)


def _is_protected_secret_path(p: Path) -> bool:
    s = str(p).lower()
    return any(pat.search(s) for pat in _SECRET_PATH_PATTERNS)

HOME = Path(os.path.expanduser("~")).resolve()

# Dynamic registry for explicitly approved workspace directories
_EXTRA_SAFE_ROOTS: List[Path] = []


def register_safe_root(p: str | Path) -> None:
    try:
        rp = Path(p).resolve()
        if rp not in _EXTRA_SAFE_ROOTS:
            _EXTRA_SAFE_ROOTS.append(rp)
    except Exception:
        pass


def unregister_safe_root(p: str | Path) -> None:
    try:
        rp = Path(p).resolve()
        if rp in _EXTRA_SAFE_ROOTS:
            _EXTRA_SAFE_ROOTS.remove(rp)
    except Exception:
        pass


def clear_dynamic_safe_roots() -> None:
    _EXTRA_SAFE_ROOTS.clear()


def get_safe_roots() -> List[Path]:
    """Returns the authoritative list of approved filesystem roots."""
    roots = [
        (HOME / "Desktop").resolve(),
        (HOME / "Documents").resolve(),
        (HOME / "Downloads").resolve(),
        Path(os.getcwd()).resolve(),
    ]
    daily_coding = Path("D:/Daily New Coding Game").resolve()
    if daily_coding.exists() and daily_coding not in roots:
        roots.append(daily_coding)
    for r in _EXTRA_SAFE_ROOTS:
        if r not in roots:
            roots.append(r)
    return roots


SAFE_ROOTS: List[Path] = get_safe_roots()

# Friendly folder aliases -> resolved path.
FOLDER_ALIASES: Dict[str, Path] = {
    "desktop": HOME / "Desktop",
    "documents": HOME / "Documents",
    "downloads": HOME / "Downloads",
    "pictures": HOME / "Pictures",
    "photos": HOME / "Pictures",
    "music": HOME / "Music",
    "videos": HOME / "Videos",
    "this pc": Path(os.environ.get("SystemDrive", "C:") + "\\"),
    "my computer": Path(os.environ.get("SystemDrive", "C:") + "\\"),
    "file manager": Path(os.environ.get("SystemDrive", "C:") + "\\"),
    "filemanager": Path(os.environ.get("SystemDrive", "C:") + "\\"),
    "file explorer": Path(os.environ.get("SystemDrive", "C:") + "\\"),
    "explorer": Path(os.environ.get("SystemDrive", "C:") + "\\"),
    "files": Path(os.environ.get("SystemDrive", "C:") + "\\"),
    "windows explorer": Path(os.environ.get("SystemDrive", "C:") + "\\"),
}


def _resolve_folder(name_or_path: Optional[str]) -> Path:
    if not name_or_path:
        raise ToolError("Parameter 'path' or 'name' is required.")
    raw = str(name_or_path).strip()
    if raw.startswith(("\\\\", "//")):
        raise ToolError("Access denied: UNC and network paths are not permitted.")

    key = raw.lower().rstrip("/\\")
    if key in FOLDER_ALIASES:
        return FOLDER_ALIASES[key]

    expanded = os.path.expandvars(os.path.expanduser(raw))
    p = Path(expanded)

    # 1. Absolute path or drive path (e.g. "D:\QYROX", "D:/QYROX", "D:", "D:\")
    if p.is_absolute() or (len(raw) >= 2 and raw[1] == ":"):
        if len(raw) == 2 and raw[1] == ":":
            p = Path(f"{raw}\\")
        resolved = p.resolve()
        if resolved.exists():
            return resolved
        # If absolute path doesn't exist directly, check parent directory for fuzzy-matching folder
        # e.g. "D:\coding game" -> check D:\ for folders matching "coding game" -> "D:\Daily New Coding Game"
        target_norm = resolved.name.lower().replace(" ", "").replace("_", "").replace("-", "")
        parent = resolved.parent
        try:
            if parent.exists():
                for entry in parent.iterdir():
                    if entry.is_dir():
                        e_norm = entry.name.lower().replace(" ", "").replace("_", "").replace("-", "")
                        if target_norm in e_norm or e_norm in target_norm:
                            return entry.resolve()
        except Exception:
            pass
        return resolved

    # 2. Check current working directory
    cwd_candidate = (Path(os.getcwd()) / p).resolve()
    if cwd_candidate.exists():
        return cwd_candidate

    # 3. Check approved safe roots
    for base in get_safe_roots():
        candidate = (base / p).resolve()
        if candidate.exists():
            return candidate

    # 4. Search across approved safe roots only
    target_name = p.name.lower()
    target_norm = target_name.replace(" ", "").replace("_", "").replace("-", "")
    for s_root in get_safe_roots():
        try:
            if s_root.exists():
                for entry in s_root.iterdir():
                    if entry.is_dir():
                        e_lower = entry.name.lower()
                        e_norm = e_lower.replace(" ", "").replace("_", "").replace("-", "")
                        if e_lower == target_name or target_norm in e_norm or e_norm in target_norm:
                            return entry.resolve()
        except Exception:
            pass

    return cwd_candidate


def _resolve_file(path_or_name: Optional[str], *, must_exist: bool = False) -> Path:
    if not path_or_name:
        raise ToolError("Parameter 'path' or 'name' is required.")
    raw = str(path_or_name).strip()
    if raw.startswith(("\\\\", "//")):
        raise ToolError("Access denied: UNC and network paths are not permitted.")

    expanded = os.path.expandvars(os.path.expanduser(raw))
    p = Path(expanded)

    # 1. Absolute path or drive path
    if p.is_absolute() or (len(raw) >= 2 and raw[1] == ":"):
        resolved = p.resolve()
        if resolved.exists():
            return resolved
        # If parent folder doesn't exist, try resolving parent folder via fuzzy matching
        if not resolved.parent.exists():
            resolved_parent = _resolve_folder(str(resolved.parent))
            candidate = (resolved_parent / resolved.name).resolve()
            if candidate.exists() or not must_exist:
                return candidate
        if must_exist and not resolved.exists():
            raise ToolError(f"File does not exist: {resolved}")
        return resolved

    # 2. Check current working directory
    cwd_candidate = (Path(os.getcwd()) / p).resolve()
    if cwd_candidate.exists():
        return cwd_candidate

    # 3. Check approved safe roots
    for base in get_safe_roots():
        candidate = (base / p).resolve()
        if candidate.exists():
            return candidate

    # 4. Search for matching file within approved safe roots only
    if must_exist:
        fname_lower = p.name.lower()
        for s_dir in get_safe_roots():
            try:
                if s_dir.exists():
                    for entry in s_dir.iterdir():
                        if entry.is_file() and entry.name.lower() == fname_lower:
                            return entry.resolve()
            except Exception:
                pass
        raise ToolError(f"File does not exist: {cwd_candidate}")

    return cwd_candidate


def _ensure_safe(p: Path) -> None:
    raw_str = str(p).strip()
    # 1. Block UNC and network paths
    if raw_str.startswith(("\\\\", "//")):
        raise ToolError("Access denied: UNC and network paths are not permitted.")

    # 2. Block directory traversal sequences in path components
    for part in p.parts:
        if part in ("..", "..."):
            raise ToolError("Access denied: Directory traversal (..) detected in path.")

    try:
        p_resolved = p.resolve(strict=False)
    except Exception:
        p_resolved = p.absolute()

    # 3. Block direct Windows drive root access (e.g. C:\ or D:\)
    if platform.system() == "Windows":
        drv = p_resolved.drive
        if drv and str(p_resolved).rstrip("/\\").lower() == drv.lower():
            raise ToolError(f"Access denied: Direct drive root access to '{drv}' is not permitted.")

    p_lower = str(p_resolved).lower()

    # 4. Block protected system folders
    critical_blocked = [
        os.environ.get("SystemRoot", "c:\\windows").lower(),
        os.path.join(os.environ.get("SystemRoot", "c:\\windows"), "system32").lower(),
        os.path.join(os.environ.get("SystemRoot", "c:\\windows"), "syswow64").lower(),
        "c:\\windows",
        "c:\\program files",
        "c:\\program files (x86)",
        "system volume information",
        "$recycle.bin",
    ]
    for cb in critical_blocked:
        if p_lower == cb or p_lower.startswith(cb + os.sep) or (os.sep + cb + os.sep) in (os.sep + p_lower + os.sep):
            raise ToolError(f"Access denied: Path '{p}' is inside a protected Windows system folder.")

    # 5. Block protected credentials, secrets, and private keys
    import re
    blocked_patterns = [
        r"[\\/]\.ssh($|[\\/])",
        r"[\\/]id_rsa($|\.)",
        r"[\\/]id_ed25519($|\.)",
        r"[\\/]id_ecdsa($|\.)",
        r"[\\/]id_dsa($|\.)",
        r"[\\/]known_hosts($|\.)",
        r"[\\/]authorized_keys($|\.)",
        r"[\\/]\.aws($|[\\/])",
        r"[\\/]\.azure($|[\\/])",
        r"[\\/]\.config[\\/]gcloud($|[\\/])",
        r"[\\/]\.gnupg($|[\\/])",
        r"google[\\/]chrome[\\/]user data",
        r"mozilla[\\/]firefox",
        r"\.env(\..+)?$",
        r"secrets?\.json$",
        r"credentials?\.json$",
        r"[\\/]sam$",
        r"[\\/]ntds\.dit$",
    ]
    for pat in blocked_patterns:
        if re.search(pat, p_lower):
            raise ToolError(f"Access denied: Path '{p}' matches a protected secret or credential pattern.")

    # 6. Check containment within approved safe roots
    safe_roots = get_safe_roots()
    is_safe = False
    for root in safe_roots:
        try:
            r_resolved = root.resolve()
            if p_resolved == r_resolved:
                is_safe = True
                break
            if hasattr(p_resolved, "is_relative_to") and p_resolved.is_relative_to(r_resolved):
                is_safe = True
                break
            r_str = str(r_resolved).rstrip(os.sep)
            if p_lower.startswith(r_str.lower() + os.sep):
                is_safe = True
                break
        except Exception:
            continue

    if not is_safe:
        raise ToolError(
            f"Access denied: Path '{p}' is outside MYRAA's authorized workspace roots."
        )


@register("modifyFile")
def modify_file(args: Dict[str, Any]) -> Dict[str, Any]:
    """Modify, edit, or update an existing file on disk.

    Supports overwrite, append, or string replacement.
    """
    path = args.get("path") or args.get("file")
    if not path:
        raise ToolError("Parameter 'path' is required.")
    p = _resolve_file(path)
    _ensure_safe(p)

    mode = (args.get("mode") or "overwrite").strip().lower()
    content = args.get("content")

    if not p.exists():
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(str(content or ""), encoding="utf-8")
        return {"result": f"Created and wrote file: {p}", "path": str(p)}

    if mode == "append":
        existing = p.read_text(encoding="utf-8", errors="replace")
        new_text = existing + ("\n" if not existing.endswith("\n") else "") + str(content or "")
        p.write_text(new_text, encoding="utf-8")
        return {"result": f"Appended content to {p.name}.", "path": str(p)}
    elif mode == "replace":
        target = str(args.get("target") or "")
        replacement = str(args.get("replacement") or content or "")
        if not target:
            raise ToolError("Parameter 'target' is required when mode is 'replace'.")
        existing = p.read_text(encoding="utf-8", errors="replace")
        if target not in existing:
            raise ToolError(f"Target text '{target[:50]}' not found in {p.name}.")
        new_text = existing.replace(target, replacement)
        p.write_text(new_text, encoding="utf-8")
        return {"result": f"Replaced target text in {p.name}.", "path": str(p)}
    else:  # overwrite
        p.write_text(str(content or ""), encoding="utf-8")
        return {"result": f"Updated {p.name} with new content.", "path": str(p)}


@register("createFile")
def create_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    content = args.get("content", "")
    overwrite = bool(args.get("overwrite", False))
    p = _resolve_file(path)
    _ensure_safe(p)

    if p.exists() and not overwrite:
        raise ToolError(
            f"File already exists: {p}. Pass overwrite=true to replace it."
        )
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(str(content), encoding="utf-8")
    return {"result": f"Created file: {p}", "path": str(p)}


@register("readFile")
def read_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    raw_max_chars = args.get("max_chars", args.get("maxChars", 8000))
    try:
        max_chars = max(1, min(40000, int(raw_max_chars)))
    except (TypeError, ValueError):
        raise ToolError("Parameter 'max_chars' must be an integer.")

    raw_start = args.get("startLine", args.get("start_line"))
    raw_end = args.get("endLine", args.get("end_line"))
    line_numbers_flag = bool(
        args.get("lineNumbers", args.get("line_numbers", args.get("numbered", False)))
    )

    start_line: Optional[int] = None
    end_line: Optional[int] = None
    if raw_start is not None:
        try:
            start_line = int(raw_start)
        except (TypeError, ValueError):
            raise ToolError("Parameter 'startLine' must be an integer.")
        if start_line < 1:
            raise ToolError("Parameter 'startLine' must be >= 1.")
    if raw_end is not None:
        try:
            end_line = int(raw_end)
        except (TypeError, ValueError):
            raise ToolError("Parameter 'endLine' must be an integer.")
        if end_line < 1:
            raise ToolError("Parameter 'endLine' must be >= 1.")
    if start_line is not None and end_line is not None and end_line < start_line:
        raise ToolError("Parameter 'endLine' must be >= 'startLine'.")

    p = _resolve_file(path, must_exist=True)
    _ensure_safe(p)
    if not p.is_file():
        raise ToolError(f"Path is not a regular file: {p}")

    file_size = p.stat().st_size
    if p.suffix.lower() in BINARY_EXTENSIONS:
        return {"result": f"(Binary file, {file_size} bytes): {p}", "path": str(p), "isBinary": True}

    try:
        with p.open("rb") as bf:
            sample = bf.read(4096)
            if b"\x00" in sample:
                return {"result": f"(Binary file, {file_size} bytes): {p}", "path": str(p), "isBinary": True}
    except Exception as e:
        raise ToolError(f"Could not read file '{p}': {e}") from e

    # Bounded streaming line-by-line read (protects RAM on very large files)
    MAX_SCAN_BYTES = 5 * 1024 * 1024  # 5 MB streaming scan limit per call
    eff_start = start_line if start_line is not None else 1
    selected_raw: List[str] = []
    selected_numbered: List[str] = []
    total_lines = 0
    bytes_scanned = 0
    raw_len = 0
    num_len = 0
    truncated = False
    scan_capped = False
    actual_end = eff_start - 1

    with p.open("r", encoding="utf-8", errors="replace") as f:
        for idx, line in enumerate(f, start=1):
            total_lines = idx
            bytes_scanned += len(line.encode("utf-8", errors="replace"))
            stripped_line = line.rstrip("\r\n")

            if idx >= eff_start and (end_line is None or idx <= end_line):
                numbered_line = f"{idx}: {stripped_line}"
                # Enforce bounded character budget while streaming
                if (raw_len + len(stripped_line) + 1) <= max_chars and (num_len + len(numbered_line) + 1) <= max_chars + 4096:
                    selected_raw.append(stripped_line)
                    selected_numbered.append(numbered_line)
                    raw_len += len(stripped_line) + 1
                    num_len += len(numbered_line) + 1
                    actual_end = idx
                else:
                    truncated = True
                    if end_line is None and bytes_scanned >= MAX_SCAN_BYTES:
                        scan_capped = True
                        break

            if end_line is not None and idx >= end_line:
                # Finish counting total_lines only up to MAX_SCAN_BYTES
                for extra_idx, extra_line in enumerate(f, start=idx + 1):
                    total_lines = extra_idx
                    bytes_scanned += len(extra_line.encode("utf-8", errors="replace"))
                    if bytes_scanned >= MAX_SCAN_BYTES:
                        scan_capped = True
                        break
                break

            if bytes_scanned >= MAX_SCAN_BYTES:
                scan_capped = True
                if idx >= eff_start:
                    truncated = True
                break

    if start_line is not None and total_lines > 0 and start_line > total_lines:
        return {
            "result": f"(No lines in range {start_line}-{end_line or start_line}; file has {total_lines} lines)",
            "path": str(p),
            "startLine": start_line,
            "endLine": actual_end,
            "totalLines": total_lines,
            "truncated": False,
        }

    # Preserve exact raw formatting when no line-range/numbered mode requested (FIX-04 compat)
    raw_joined = "\n".join(selected_raw)
    numbered_joined = "\n".join(selected_numbered)
    if truncated:
        trunc_note = f"\n…[truncated at {max_chars} chars]"
        raw_joined = raw_joined[:max_chars] + trunc_note
        numbered_joined = numbered_joined[: max_chars + 4096] + trunc_note

    use_numbered_result = (start_line is not None) or (end_line is not None) or line_numbers_flag
    return {
        "result": numbered_joined if use_numbered_result else raw_joined,
        "numberedResult": numbered_joined,
        "path": str(p),
        "startLine": eff_start if selected_raw else start_line,
        "endLine": actual_end if selected_raw else (end_line or 0),
        "totalLines": total_lines,
        "truncated": truncated,
        "scanCapped": scan_capped,
    }


@register("renameFile")
def rename_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    new_name = args.get("new_name")
    if not new_name:
        raise ToolError("Parameter 'new_name' is required.")
    p = _resolve_file(path, must_exist=True)
    _ensure_safe(p)
    target = (p.parent / str(new_name)).resolve()
    _ensure_safe(target)
    if target.exists():
        raise ToolError(f"A file already exists at the target name: {target}")
    p.rename(target)
    return {"result": f"Renamed {p.name} -> {target.name}", "path": str(target)}


@register("deleteFile")
def delete_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    permanent = bool(args.get("permanent", False))
    p = _resolve_file(path, must_exist=True)
    _ensure_safe(p)

    # SEC-03 safety guard: never allow deleting any registered safe root itself
    p_resolved = p.resolve()
    for root in get_safe_roots():
        is_same = False
        try:
            r_res = root.resolve()
            is_same = (str(p_resolved).rstrip("/\\").lower() == str(r_res).rstrip("/\\").lower()) or (
                p_resolved.exists() and r_res.exists() and os.path.samefile(p_resolved, r_res)
            )
        except Exception:
            continue
        if is_same:
            raise ToolError(f"Access denied: Deleting authorized safe root directory '{p}' is strictly prohibited.")

    if permanent:
        if p.is_dir():
            import shutil

            shutil.rmtree(p)
        else:
            p.unlink()
        return {"result": f"Permanently deleted: {p}"}

    # Prefer recycle bin.
    try:
        import send2trash  # type: ignore

        send2trash.send2trash(str(p))
        return {"result": f"Moved to Recycle Bin: {p}"}
    except ImportError:
        raise ToolError(
            "Safe deletion requires the 'send2trash' package. Install it or pass "
            "permanent=true (use with care)."
        )
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not move to Recycle Bin: {e}")


@register("moveFile")
def move_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    destination = args.get("destination")
    p = _resolve_file(path, must_exist=True)
    _ensure_safe(p)
    dest = Path(os.path.expandvars(os.path.expanduser(str(destination)))).resolve()
    # If destination is an existing directory, keep the filename.
    if dest.is_dir():
        dest = dest / p.name
    _ensure_safe(dest)
    if dest.exists():
        raise ToolError(f"Destination already exists: {dest}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    p.rename(dest)
    return {"result": f"Moved {p.name} -> {dest}", "path": str(dest)}


@register("openFolder")
def open_folder(args: Dict[str, Any]) -> Dict[str, Any]:
    raw_target = args.get("path") or args.get("name") or args.get("folder")
    norm_target = str(raw_target or "").strip().lower()

    # Direct File Manager / File Explorer activation
    if not norm_target or norm_target in {
        "file manager",
        "filemanager",
        "file explorer",
        "explorer",
        "files",
        "windows explorer",
        "this pc",
        "my computer",
    }:
        if platform.system() == "Windows":
            explorer_exe = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "explorer.exe")
            if os.path.exists(explorer_exe):
                subprocess.Popen([explorer_exe], close_fds=True)
            else:
                subprocess.Popen("explorer", shell=True, close_fds=True)
            try:
                from .tools_windows import wait_and_bring_to_foreground
                wait_and_bring_to_foreground(target=["File Explorer", "This PC", "Explorer"], timeout_sec=2.5)
            except Exception:
                pass
            return {"result": "Opened File Explorer.", "path": "explorer", "verified": True}

    folder = _resolve_folder(raw_target)
    _ensure_safe(folder)
    if not folder.exists():
        raise ToolError(f"Folder does not exist: {folder}")
    # Explorer on Windows, open elsewhere.
    if platform.system() == "Windows":
        if folder.is_file():
            os.startfile(str(folder))
            try:
                from .tools_windows import wait_and_bring_to_foreground
                wait_and_bring_to_foreground(target=[folder.name, folder.stem], timeout_sec=2.5)
            except Exception:
                pass
            return {"result": f"Opened file: {folder}", "path": str(folder)}
        else:
            subprocess.Popen(f'explorer "{folder}"', shell=True, close_fds=True)
            try:
                from .tools_windows import wait_and_bring_to_foreground
                drive, _ = os.path.splitdrive(str(folder))
                search_targets = []
                if folder.name:
                    search_targets.append(folder.name)
                if folder.stem:
                    search_targets.append(folder.stem)
                if drive:
                    search_targets.append(f"({drive})")
                    search_targets.append(drive)
                search_targets.append(str(folder))
                search_targets.append("File Explorer")
                wait_and_bring_to_foreground(target=search_targets, folder_path=str(folder), timeout_sec=2.5)
            except Exception:
                pass
            return {"result": f"Opened folder: {folder}", "path": str(folder)}
    elif platform.system() == "Darwin":
        subprocess.Popen(["open", str(folder)], close_fds=True)
    else:
        subprocess.Popen(["xdg-open", str(folder)], close_fds=True)
    return {"result": f"Opened folder: {folder}", "path": str(folder)}


@register("openFile")
def open_file(args: Dict[str, Any]) -> Dict[str, Any]:
    raw_target = args.get("path") or args.get("name") or args.get("file")
    p = _resolve_file(raw_target, must_exist=True)
    _ensure_safe(p)
    if platform.system() == "Windows":
        os.startfile(str(p))
        try:
            from .tools_windows import wait_and_bring_to_foreground
            wait_and_bring_to_foreground(target=[p.name, p.stem], timeout_sec=2.5)
        except Exception:
            pass
    elif platform.system() == "Darwin":
        subprocess.Popen(["open", str(p)], close_fds=True)
    else:
        subprocess.Popen(["xdg-open", str(p)], close_fds=True)
    return {"result": f"Opened file: {p}", "path": str(p)}


@register("listFiles")
def list_files(args: Dict[str, Any]) -> Dict[str, Any]:
    raw_target = args.get("path") or args.get("name")
    folder = _resolve_folder(raw_target)
    _ensure_safe(folder)
    if not folder.exists():
        raise ToolError(f"Folder does not exist: {folder}")
    pattern = args.get("pattern") or "*"
    try:
        names = sorted(
            [p.name + ("/" if p.is_dir() else "") for p in folder.glob(pattern)]
        )
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not list folder: {e}")
    return {
        "result": f"{len(names)} item(s) in {folder}",
        "items": names[:500],
        "count": len(names),
    }


@register("searchFiles")
def search_files(args: Dict[str, Any]) -> Dict[str, Any]:
    """Search for files by filename/extension OR search file contents safely.

    Excludes .git, node_modules, dist, build, binaries, and protected secrets.
    Examples:
      name="*.py" under "Documents"          -> all python files
      extension="py"                          -> same as name="*.py"
      query="def main" path="."               -> content search with line numbers
    """
    raw_folder = args.get("path") or args.get("folder") or args.get("under") or "."
    folder = _resolve_folder(raw_folder)
    _ensure_safe(folder)
    name = args.get("name") or args.get("pattern")
    extension = args.get("extension")
    content_query = args.get("query") or args.get("content")
    is_regex = bool(args.get("isRegex", args.get("is_regex", False)))
    case_sensitive = bool(args.get("caseSensitive", args.get("case_sensitive", False)))
    raw_limit = args.get("limit", args.get("maxResults", args.get("max_results", 100)))
    try:
        limit = max(1, min(500, int(raw_limit)))
    except (TypeError, ValueError):
        raise ToolError("Parameter 'limit' must be an integer.")

    if not folder.exists() or not folder.is_dir():
        raise ToolError(f"Folder does not exist: {folder}")

    if extension:
        ext_str = str(extension).strip()
        if not ext_str.startswith("."):
            ext_str = "." + ext_str
        file_pattern: Optional[str] = "*" + ext_str
    elif name:
        file_pattern = str(name).strip()
    else:
        file_pattern = None

    if not file_pattern and not content_query:
        raise ToolError("Provide 'query' for content search or 'name'/'extension' for filename search.")

    # Compile content matcher if content search requested
    content_matcher: Optional[re.Pattern[str]] = None
    if content_query is not None:
        q_str = str(content_query)
        if not q_str.strip():
            raise ToolError("Parameter 'query' cannot be empty.")
        flags = 0 if case_sensitive else re.IGNORECASE
        try:
            content_matcher = re.compile(q_str if is_regex else re.escape(q_str), flags)
        except re.error as exc:
            raise ToolError(f"Invalid search regex: {exc}") from exc

    MAX_CONTENT_FILE_BYTES = 512 * 1024  # 512 KB cap per file

    if content_matcher is not None:
        content_limit = min(limit, 100)
        content_matches: List[Dict[str, Any]] = []
        for root, dirs, files in os.walk(folder):
            dirs[:] = [
                d for d in sorted(dirs)
                if d not in IGNORED_SEARCH_DIRS and not d.startswith(".")
            ]
            for fname in sorted(files):
                if file_pattern and not fnmatch.fnmatch(fname.lower(), file_pattern.lower()):
                    continue
                fpath = Path(root) / fname
                if _is_protected_secret_path(fpath):
                    continue
                if fpath.suffix.lower() in BINARY_EXTENSIONS:
                    continue
                try:
                    if fpath.stat().st_size > MAX_CONTENT_FILE_BYTES:
                        continue
                    with fpath.open("rb") as bf:
                        if b"\x00" in bf.read(2048):
                            continue
                    lines = fpath.read_text(encoding="utf-8", errors="replace").splitlines()
                except Exception:
                    continue

                rel = str(fpath.relative_to(folder)).replace("\\", "/")
                for idx, line_text in enumerate(lines):
                    m = content_matcher.search(line_text)
                    if m:
                        prev_line = lines[idx - 1] if idx > 0 else ""
                        next_line = lines[idx + 1] if idx + 1 < len(lines) else ""
                        snippet_parts = []
                        if idx > 0:
                            snippet_parts.append(f"{idx}: {prev_line}")
                        snippet_parts.append(f"{idx + 1}: {line_text}")
                        if idx + 1 < len(lines):
                            snippet_parts.append(f"{idx + 2}: {next_line}")
                        content_matches.append({
                            "file": rel,
                            "path": str(fpath),
                            "line": idx + 1,
                            "column": m.start() + 1,
                            "content": line_text.strip()[:300],
                            "snippet": "\n".join(snippet_parts)[:800],
                        })
                        if len(content_matches) >= content_limit:
                            break
                if len(content_matches) >= content_limit:
                    break
            if len(content_matches) >= content_limit:
                break

        return {
            "result": f"Found {len(content_matches)} content match(es) for '{content_query}' under {folder}",
            "matches": content_matches,
            "count": len(content_matches),
            "mode": "content",
        }

    # Filename glob search (excluding ignored dirs, binaries? No, keep non-secret filenames, skip ignored dirs & secrets)
    matches: List[str] = []
    assert file_pattern is not None
    for root, dirs, files in os.walk(folder):
        dirs[:] = [
            d for d in sorted(dirs)
            if d not in IGNORED_SEARCH_DIRS and not d.startswith(".")
        ]
        for fname in sorted(files):
            fpath = Path(root) / fname
            if _is_protected_secret_path(fpath):
                continue
            if fnmatch.fnmatch(fname.lower(), file_pattern.lower()):
                matches.append(str(fpath))
                if len(matches) >= limit:
                    break
        if len(matches) >= limit:
            break

    return {
        "result": f"Found {len(matches)} file(s) matching '{file_pattern}' under {folder}",
        "matches": matches,
        "count": len(matches),
        "mode": "filename",
    }


__all__ = [
    "create_file",
    "modify_file",
    "read_file",
    "rename_file",
    "delete_file",
    "move_file",
    "open_folder",
    "open_file",
    "list_files",
    "search_files",
]
