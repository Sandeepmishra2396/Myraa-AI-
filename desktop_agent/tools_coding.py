"""
Coding assistance: create code files, run Python scripts, scaffold projects.

  createPythonFile   -> write a .py file (uses createFile semantics w/ safety)
  writeCodeFile      -> write an arbitrary-language file with proper extension
  createProjectFolder-> make a folder structure (with optional subfolders)
  runPythonScript    -> execute a .py file with the known-good interpreter,
                        capturing stdout/stderr and exit code.

The Python interpreter used for running scripts is auto-detected so it works
even when the bare `python` shim is broken (common on this machine).
"""

from __future__ import annotations

import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .registry import ToolError, register
from .tools_files import _ensure_safe, _resolve_file


# ---------------------------------------------------------------------------
# Phase 17.3: Thread-safe subprocess & execution cancellation tracking
# ---------------------------------------------------------------------------

_PROC_LOCK = threading.Lock()
_EXECUTION_EVENTS: Dict[str, threading.Event] = {}
_ACTIVE_PROCS: Dict[str, Set[subprocess.Popen]] = {}
_EXECUTION_CTX = threading.local()


def register_execution(execution_id: Optional[str]) -> Optional[threading.Event]:
    if not execution_id:
        return None
    with _PROC_LOCK:
        ev = _EXECUTION_EVENTS.get(execution_id)
        if ev is None:
            ev = threading.Event()
            _EXECUTION_EVENTS[execution_id] = ev
        _ACTIVE_PROCS.setdefault(execution_id, set())
        return ev


def unregister_execution(execution_id: Optional[str]) -> None:
    if not execution_id:
        return
    with _PROC_LOCK:
        _EXECUTION_EVENTS.pop(execution_id, None)
        _ACTIVE_PROCS.pop(execution_id, None)


@contextmanager
def bind_execution_context(execution_id: Optional[str], cancel_event: Optional[threading.Event]):
    prev_id = getattr(_EXECUTION_CTX, "execution_id", None)
    prev_ev = getattr(_EXECUTION_CTX, "cancel_event", None)
    _EXECUTION_CTX.execution_id = execution_id
    _EXECUTION_CTX.cancel_event = cancel_event
    try:
        yield
    finally:
        _EXECUTION_CTX.execution_id = prev_id
        _EXECUTION_CTX.cancel_event = prev_ev


def _terminate_process_tree(proc: subprocess.Popen) -> None:
    """Forcefully terminate a subprocess and any child process tree it spawned."""
    if proc.poll() is not None:
        return
    try:
        if sys.platform == "win32":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            )
        else:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except Exception:
        pass
    try:
        if proc.poll() is None:
            proc.kill()
    except Exception:
        pass
    try:
        proc.wait(timeout=2)
    except Exception:
        pass


def cancel_execution(execution_id: Optional[str] = None, cancel_all: bool = False) -> int:
    """Cancel one active execution (or all) and terminate tracked subprocess trees."""
    procs_to_kill: List[subprocess.Popen] = []
    with _PROC_LOCK:
        if cancel_all:
            for ev in _EXECUTION_EVENTS.values():
                ev.set()
            for proc_set in _ACTIVE_PROCS.values():
                procs_to_kill.extend(proc_set)
        elif execution_id:
            ev = _EXECUTION_EVENTS.get(execution_id)
            if ev is not None:
                ev.set()
            procs_to_kill.extend(_ACTIVE_PROCS.get(execution_id, ()))

    killed = 0
    for proc in procs_to_kill:
        if proc.poll() is None:
            _terminate_process_tree(proc)
            killed += 1
    return killed


def _run_managed_subprocess(
    cmd: List[str],
    cwd: str,
    timeout: int,
    *,
    encoding: Optional[str] = None,
    errors: Optional[str] = None,
) -> Tuple[Optional[int], str, str, bool, bool]:
    """Run a subprocess with tree-kill on timeout or external cancellation.

    Returns `(returncode, stdout, stderr, timed_out, cancelled)`.
    """
    execution_id: Optional[str] = getattr(_EXECUTION_CTX, "execution_id", None)
    cancel_event: Optional[threading.Event] = getattr(_EXECUTION_CTX, "cancel_event", None)

    if cancel_event is not None and cancel_event.is_set():
        return None, "", "Execution cancelled before process launch.", False, True

    popen_kwargs: Dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "cwd": cwd,
    }
    if encoding:
        popen_kwargs["encoding"] = encoding
    if errors:
        popen_kwargs["errors"] = errors
    if sys.platform == "win32":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x200)
    else:
        popen_kwargs["start_new_session"] = True

    proc = subprocess.Popen(cmd, **popen_kwargs)
    track_key = execution_id or f"__anon_{id(proc)}"
    with _PROC_LOCK:
        _ACTIVE_PROCS.setdefault(track_key, set()).add(proc)

    stdout_chunks: List[str] = []
    stderr_chunks: List[str] = []

    def _drain(stream, sink: List[str]) -> None:
        if stream is None:
            return
        try:
            sink.append(stream.read() or "")
        except Exception:
            pass
        finally:
            try:
                stream.close()
            except Exception:
                pass

    t_out = threading.Thread(target=_drain, args=(proc.stdout, stdout_chunks), daemon=True)
    t_err = threading.Thread(target=_drain, args=(proc.stderr, stderr_chunks), daemon=True)
    t_out.start()
    t_err.start()

    timed_out = False
    cancelled = False
    deadline = time.monotonic() + float(timeout)
    try:
        while proc.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                cancelled = True
                _terminate_process_tree(proc)
                break
            if time.monotonic() >= deadline:
                timed_out = True
                _terminate_process_tree(proc)
                break
            time.sleep(0.05)
    finally:
        if proc.poll() is None:
            _terminate_process_tree(proc)
        with _PROC_LOCK:
            proc_set = _ACTIVE_PROCS.get(track_key)
            if proc_set is not None:
                proc_set.discard(proc)
                if execution_id is None and not proc_set:
                    _ACTIVE_PROCS.pop(track_key, None)
        t_out.join(timeout=1.0)
        t_err.join(timeout=1.0)

    return proc.returncode, "".join(stdout_chunks), "".join(stderr_chunks), timed_out, cancelled


# Extension map for writeCodeFile.
LANG_EXT: Dict[str, str] = {
    "python": "py",
    "py": "py",
    "javascript": "js",
    "js": "js",
    "typescript": "ts",
    "ts": "ts",
    "html": "html",
    "css": "css",
    "json": "json",
    "markdown": "md",
    "md": "md",
    "java": "java",
    "c": "c",
    "cpp": "cpp",
    "csharp": "cs",
    "cs": "cs",
    "go": "go",
    "rust": "rs",
    "rs": "rs",
    "ruby": "rb",
    "rb": "rb",
    "php": "php",
    "shell": "sh",
    "bash": "sh",
    "sh": "sh",
    "sql": "sql",
    "yaml": "yaml",
    "yml": "yaml",
    "xml": "xml",
    "text": "txt",
    "txt": "txt",
}


def _detect_python() -> str:
    """Return a working Python interpreter path.

    Prefers sys.executable (the interpreter running this agent), which is the
    most reliable choice. Falls back to a known Windows location.
    """
    exe = sys.executable
    if exe and Path(exe).exists():
        return exe
    candidates = [
        r"C:\Python311\python.exe",
        "python",
        "python3",
    ]
    for c in candidates:
        if shutil.which(c):
            return c
    raise ToolError("No usable Python interpreter found on this system.")


@register("createPythonFile")
def create_python_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path") or args.get("file") or args.get("name")
    content = args.get("content", "")
    if not path:
        raise ToolError("Parameter 'path' is required.")
    raw_path = str(path).strip()
    if not raw_path.lower().endswith(".py"):
        raw_path += ".py"
    p = _resolve_file(raw_path)
    _ensure_safe(p)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(str(content) + ("" if str(content).endswith("\n") else "\n"), encoding="utf-8")
    return {"result": f"Created Python file: {p}", "path": str(p)}


@register("writeCodeFile")
def write_code_file(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path") or args.get("file") or args.get("name")
    content = args.get("content", "")
    language = (args.get("language") or "txt").strip().lower()
    if not path:
        raise ToolError("Parameter 'path' is required.")
    p = _resolve_file(str(path))
    # If the caller gave a basename without extension, append the language's.
    ext = LANG_EXT.get(language)
    if ext and p.suffix == "":
        p = p.with_suffix("." + ext)
    _ensure_safe(p)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(str(content), encoding="utf-8")
    return {"result": f"Wrote {language} file: {p}", "path": str(p)}


@register("createProjectFolder")
def create_project_folder(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path") or args.get("name")
    if not path:
        raise ToolError("Parameter 'path' (project root) is required.")
    root = Path(os.path.expandvars(os.path.expanduser(str(path)))).resolve()
    _ensure_safe(root)
    root.mkdir(parents=True, exist_ok=True)

    subfolders: List[str] = args.get("subfolders") or args.get("structure") or []
    created = [str(root)]
    default_scaffold = {
        "src": None,
        "tests": None,
        "docs": None,
    }
    if args.get("scaffold_standard", False):
        for sub in default_scaffold:
            (root / sub).mkdir(exist_ok=True)
            created.append(str(root / sub))
    if subfolders:
        for sub in subfolders:
            sp = (root / str(sub)).resolve()
            _ensure_safe(sp)
            sp.mkdir(parents=True, exist_ok=True)
            created.append(str(sp))

    # Optional starter files.
    files: Dict[str, str] = args.get("files") or {}
    for rel, content in files.items():
        fp = (root / str(rel)).resolve()
        _ensure_safe(fp)
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_text(str(content), encoding="utf-8")
        created.append(str(fp))

    return {"result": f"Project folder created at {root}.", "path": str(root), "created": created}


@register("runPythonScript")
def run_python_script(args: Dict[str, Any]) -> Dict[str, Any]:
    path = args.get("path")
    if not path:
        raise ToolError("Parameter 'path' (script path) is required.")
    p = Path(os.path.expandvars(os.path.expanduser(str(path)))).resolve()
    _ensure_safe(p)
    if not p.exists():
        raise ToolError(f"Script does not exist: {p}")
    if p.suffix.lower() != ".py":
        p = p.with_suffix(".py")
        if not p.exists():
            raise ToolError(f"Script does not exist: {p}")

    interpreter = _detect_python()
    script_args: List[str] = args.get("args") or []
    if isinstance(script_args, str):
        script_args = [script_args]
    try:
        raw_timeout = int(args.get("timeout", 20))
    except (TypeError, ValueError):
        raise ToolError("Parameter 'timeout' must be an integer.")
    timeout = max(1, min(120, raw_timeout))

    raw_cwd = args.get("cwd")
    if raw_cwd is not None:
        raw_cwd_str = str(raw_cwd).strip()
        if not raw_cwd_str or raw_cwd_str.startswith(("\\\\", "//")):
            raise ToolError("Access denied: Invalid or UNC working directory.")
        cwd_path = Path(os.path.expandvars(os.path.expanduser(raw_cwd_str))).resolve()
        _ensure_safe(cwd_path)
        if not cwd_path.exists() or not cwd_path.is_dir():
            raise ToolError(f"Working directory does not exist: {cwd_path}")
    else:
        cwd_path = p.parent.resolve()
        _ensure_safe(cwd_path)

    cmd = [interpreter, str(p)] + [str(a) for a in script_args]
    rc, out, err, timed_out, cancelled = _run_managed_subprocess(cmd, str(cwd_path), timeout)
    if cancelled:
        return {
            "result": f"Script execution cancelled.",
            "stdout": out,
            "stderr": err or "Execution aborted by cancellation/emergency stop.",
            "exit_code": None,
            "cancelled": True,
        }
    if timed_out:
        return {
            "result": f"Script timed out after {timeout}s.",
            "stdout": "",
            "stderr": f"Execution exceeded {timeout}s and was terminated.",
            "exit_code": None,
            "timed_out": True,
        }
    # Trim large outputs.
    if len(out) > 8000:
        out = out[:8000] + "…[truncated]"
    if len(err) > 4000:
        err = err[:4000] + "…[truncated]"
    status = "completed successfully" if rc == 0 else f"exited with code {rc}"
    return {
        "result": f"Ran {p.name}: {status}.",
        "stdout": out,
        "stderr": err,
        "exit_code": rc,
    }


@register("runShellCommand")
def run_shell_command(args: Dict[str, Any]) -> Dict[str, Any]:
    """Execute an approved developer command on Windows and return stdout/stderr.

    SECURITY ENFORCEMENT (FIX-01):
    Unrestricted shell execution is strictly disabled.
    Only approved, non-destructive developer tooling commands (npm, pip, python, git, node, etc.)
    are permitted. Arbitrary script execution, execution policy bypass, and download cradles
    are blocked.
    """
    command = args.get("command") or args.get("cmd")
    if not command:
        raise ToolError("Parameter 'command' is required.")

    cmd_str = str(command).strip()
    cmd_lower = cmd_str.lower()
    shell_type = str(args.get("shell", "powershell")).strip().lower()
    try:
        raw_timeout = int(args.get("timeout", 20))
    except (TypeError, ValueError):
        raise ToolError("Parameter 'timeout' must be an integer.")
    timeout = max(1, min(120, raw_timeout))

    raw_cwd = args.get("cwd") or os.getcwd()
    raw_cwd_str = str(raw_cwd).strip()
    if not raw_cwd_str or raw_cwd_str.startswith(("\\\\", "//")):
        raise ToolError("Access denied: Invalid or UNC working directory.")
    for part in Path(raw_cwd_str).parts:
        if part in ("..", "..."):
            raise ToolError("Access denied: Directory traversal (..) detected in cwd.")
    cwd_path = Path(os.path.expandvars(os.path.expanduser(raw_cwd_str))).resolve()
    _ensure_safe(cwd_path)
    if not cwd_path.exists() or not cwd_path.is_dir():
        raise ToolError(f"Working directory does not exist: {cwd_path}")

    # 0. Block command chaining, subshell substitution, pipes, and control newlines
    if any(ch in cmd_str for ch in ("\r", "\n", "\x00")):
        raise ToolError(
            "Command blocked for safety: Multiline or control characters are prohibited."
        )

    CHAINING_TOKENS = (";", "&&", "||", "|", "`", "$(", "<(", ">(", "&")
    for tok in CHAINING_TOKENS:
        if tok in cmd_str:
            raise ToolError(
                f"Command blocked for safety (contains chaining/subshell operator '{tok}'). "
                "Command chaining, pipes, backticks, and subshell substitution are prohibited."
            )

    # 1. Block destructive commands & administrative tamper tools
    BLOCKED_PATTERNS = [
        "format ", "del /s", "rmdir /s", "rm -rf", "remove-item -recurse",
        "rd /s /q", "> /dev/", "dd if=",
        "diskpart", "bcdedit", "vssadmin", "wevtutil",
        "net user", "net localgroup", "netsh advfirewall",
        "reg add", "reg delete", "schtasks", "taskkill /f /im",
        "shutdown", "restart-computer", "stop-computer",
    ]
    for b in BLOCKED_PATTERNS:
        if b in cmd_lower:
            raise ToolError(
                f"Command blocked for safety (matches '{b}'). "
                "Destructive and administrative commands are disabled."
            )

    # 2. Block download cradles, remote command execution, and encoded payloads
    CRADLE_PATTERNS = [
        "invoke-expression", "iex", "downloadstring", "downloadfile",
        "invoke-webrequest", "iwr", "bitsadmin", "certutil",
        "webclient", "frombase64string", "-enc", "-encodedcommand",
        "invoke-command", "enter-pssession", "start-process", "rundll32",
        "mshta", "cscript", "wscript", "regsvr32",
    ]
    for c in CRADLE_PATTERNS:
        if re.search(r"\b" + re.escape(c) + r"\b", cmd_lower) or c in cmd_lower:
            raise ToolError(
                f"Command blocked for safety (matches suspicious execution pattern '{c}'). "
                "Download cradles, encoded execution, and command chaining are prohibited."
            )

    # 3. Allowlist of permitted developer tools and safe system commands
    APPROVED_COMMANDS = {
        "npm", "npx", "pnpm", "yarn",
        "pip", "pip3", "python", "python3", "py",
        "git", "node", "tsc", "tsx",
        "pytest", "vitest", "jest",
        "dir", "echo", "type", "where", "which",
        "hostname", "whoami",
        "get-process", "get-service", "get-childitem",
    }
    tokens = cmd_lower.split()
    raw_first = tokens[0] if tokens else ""
    first_token = raw_first
    for ext in (".exe", ".cmd", ".bat"):
        if first_token.endswith(ext):
            first_token = first_token[: -len(ext)]
            break
    is_exec_policy = bool(re.match(r"^set-executionpolicy\s+remotesigned(?:\s|$)", cmd_lower))
    if ("/" in raw_first or "\\" in raw_first) or (first_token not in APPROVED_COMMANDS and not is_exec_policy):
        raise ToolError(
            f"Command '{first_token}' blocked: Unrestricted shell execution is disabled. "
            "Only approved developer commands (npm, pip, python, git, node, etc.) are permitted."
        )

    # 4. Execute with non-elevated, non-bypassing parameters (strictly NO -ExecutionPolicy Bypass)
    if shell_type == "cmd":
        full_cmd = ["cmd.exe", "/C", cmd_str]
    else:
        # PowerShell: strictly enforce NoProfile and NonInteractive without Bypass
        full_cmd = [
            "powershell.exe",
            "-NonInteractive",
            "-NoProfile",
            "-Command", cmd_str,
        ]

    try:
        rc, out, err, timed_out, cancelled = _run_managed_subprocess(
            full_cmd,
            str(cwd_path),
            timeout,
            encoding="utf-8",
            errors="replace",
        )
    except Exception as e:
        raise ToolError(f"Failed to run command: {e}") from e

    if cancelled:
        return {
            "result": "Command cancelled.",
            "stdout": out.strip(),
            "stderr": err.strip() or "Execution aborted by cancellation/emergency stop.",
            "exit_code": None,
            "cancelled": True,
        }
    if timed_out:
        return {
            "result": f"Command timed out after {timeout}s.",
            "stdout": "",
            "stderr": f"Execution exceeded {timeout}s and was terminated.",
            "exit_code": None,
            "timed_out": True,
        }

    if len(out) > 8000:
        out = out[:8000] + "…[truncated]"
    if len(err) > 4000:
        err = err[:4000] + "…[truncated]"

    status = "completed successfully" if rc == 0 else f"exited with code {rc}"
    return {
        "result": f"Command {status}.",
        "stdout": out.strip(),
        "stderr": err.strip(),
        "exit_code": rc,
    }


__all__ = [
    "create_python_file",
    "write_code_file",
    "create_project_folder",
    "run_python_script",
    "run_shell_command",
]
