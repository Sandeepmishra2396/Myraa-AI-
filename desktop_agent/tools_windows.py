"""
Window management: minimize / maximize / close the active window or switch apps.

Uses win32gui for the foreground window and pygetwindow for title-based lookups,
with graceful degradation if a backend isn't present.
"""

from __future__ import annotations

import platform
import subprocess
import time
from typing import Any, Dict, Optional

from .registry import ToolError, register

SW_MINIMIZE = 6
SW_MAXIMIZE = 3
SW_RESTORE = 9
SW_HIDE = 0


def _get_foreground_window():
    if platform.system() != "Windows":
        return None
    try:
        import win32gui

        hwnd = win32gui.GetForegroundWindow()
        if not hwnd:
            return None
        return hwnd
    except Exception:
        return None


def _window_title(hwnd) -> str:
    try:
        import win32gui

        return win32gui.GetWindowText(hwnd)
    except Exception:
        return ""


def _show_window(hwnd, cmd) -> None:
    try:
        import win32gui

        win32gui.ShowWindow(hwnd, cmd)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not change window state: {e}")


def _close_window_hwnd(hwnd) -> None:
    try:
        import win32con
        import win32gui

        win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"Could not close window: {e}")


def _find_window_by_title(query: str):
    """Return the hwnd of the first window whose title contains query."""
    if platform.system() != "Windows":
        return None
    try:
        import win32gui

        matches = []

        def cb(hwnd, _):
            if win32gui.IsWindowVisible(hwnd):
                title = win32gui.GetWindowText(hwnd)
                if title and query.lower() in title.lower():
                    matches.append(hwnd)
            return True

        win32gui.EnumWindows(cb, None)
        return matches[0] if matches else None
    except Exception:
        return None


def force_bring_to_foreground(target: Any) -> bool:
    """Forces a window to the top foreground on Windows desktop, bypassing Windows focus lock."""
    if platform.system() != "Windows":
        return False
    if target is None:
        return False
    if isinstance(target, str) and not target.strip():
        return False

    try:
        import ctypes
        import win32gui
        import win32con

        hwnd = target if isinstance(target, int) else None
        if not hwnd and isinstance(target, str):
            hwnd = _find_window_by_title(target)
            if not hwnd:
                clean_target = target.strip().lower()
                def cb(h, matches):
                    if win32gui.IsWindowVisible(h):
                        t = win32gui.GetWindowText(h)
                        if t and clean_target in t.lower():
                            matches.append(h)
                    return True
                found: list[int] = []
                win32gui.EnumWindows(cb, found)
                if found:
                    hwnd = found[0]

        if not hwnd or not win32gui.IsWindow(hwnd):
            return False

        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32

        # 1. Un-minimize / restore if minimized
        if win32gui.IsIconic(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        else:
            win32gui.ShowWindow(hwnd, win32con.SW_SHOW)

        # 2. Unlock foreground lock in Windows
        try:
            user32.LockSetForegroundWindow(2)  # LSFW_UNLOCK = 2
            user32.AllowSetForegroundWindow(-1)  # ASFW_ANY = -1
        except Exception:
            pass

        # 3. Simulate an ALT key tap (the canonical Windows focus-stealing bypass)
        try:
            user32.keybd_event(0x12, 0, 0, 0)  # VK_MENU down
            user32.keybd_event(0x12, 0, 2, 0)  # VK_MENU up
        except Exception:
            pass

        # 4. Attach thread input to bypass foreground lockout
        fore_hwnd = user32.GetForegroundWindow()
        cur_thread = kernel32.GetCurrentThreadId()
        fore_thread = user32.GetWindowThreadProcessId(fore_hwnd, None) if fore_hwnd else 0
        target_thread = user32.GetWindowThreadProcessId(hwnd, None) if hwnd else 0

        attached_fore = False
        attached_target = False
        if fore_thread and fore_thread != cur_thread:
            attached_fore = bool(user32.AttachThreadInput(cur_thread, fore_thread, True))
        if target_thread and target_thread != cur_thread:
            attached_target = bool(user32.AttachThreadInput(cur_thread, target_thread, True))

        try:
            win32gui.SetForegroundWindow(hwnd)
            user32.BringWindowToTop(hwnd)
            user32.SwitchToThisWindow(hwnd, True)

            # Momentarily set TOPMOST, then NOTOPMOST to force DWM compositor to raise it above other windows
            SWP_FLAGS = win32con.SWP_NOMOVE | win32con.SWP_NOSIZE
            user32.SetWindowPos(hwnd, win32con.HWND_TOPMOST, 0, 0, 0, 0, SWP_FLAGS)
            user32.SetWindowPos(hwnd, win32con.HWND_NOTOPMOST, 0, 0, 0, 0, SWP_FLAGS | win32con.SWP_SHOWWINDOW)
        finally:
            if attached_fore:
                user32.AttachThreadInput(cur_thread, fore_thread, False)
            if attached_target:
                user32.AttachThreadInput(cur_thread, target_thread, False)

        return True
    except Exception:
        try:
            if isinstance(target, str):
                cmd = f"(New-Object -ComObject WScript.Shell).AppActivate('{target}')"
                subprocess.run(["powershell", "-NoProfile", "-Command", cmd], capture_output=True, timeout=3)
                return True
        except Exception:
            pass
        return False


def wait_and_bring_to_foreground(
    target: Any = None,
    pid: Optional[int] = None,
    folder_path: Optional[str] = None,
    timeout_sec: float = 3.0,
    poll_interval: float = 0.15,
) -> bool:
    """Waits for a newly spawned application or folder window to appear, and forces it to the foreground.

    Handles:
      - Window creation delay (polling up to timeout_sec)
      - Finding window by PID or child PID
      - Finding Explorer window via Shell.Application (by folder path/URL/name)
      - Finding window by candidate titles/labels (list or str)
    """
    if platform.system() != "Windows":
        return False

    import win32gui
    import win32process

    start_time = time.time()
    targets: list[str] = []
    if isinstance(target, list):
        targets = [str(t).strip() for t in target if str(t).strip()]
    elif isinstance(target, str) and target.strip():
        targets = [target.strip()]

    # Normalize folder path if provided
    clean_folder_path = folder_path.strip().replace("/", "\\").lower() if folder_path else None
    drive_letter = None
    if clean_folder_path and len(clean_folder_path) >= 2 and clean_folder_path[1] == ":":
        drive_letter = clean_folder_path[:2]  # e.g. "d:"

    while time.time() - start_time < timeout_sec:
        # Strategy A: Check Explorer via Shell.Application for folder matches
        if clean_folder_path or drive_letter:
            try:
                import win32com.client
                shell = win32com.client.Dispatch("Shell.Application")
                for w in shell.Windows():
                    try:
                        loc_url = str(getattr(w, "LocationURL", "")).lower().replace("%20", " ")
                        loc_name = str(getattr(w, "LocationName", "")).lower()
                        hwnd = getattr(w, "HWND", 0)
                        if not hwnd or not win32gui.IsWindowVisible(hwnd):
                            continue
                        matched = False
                        if drive_letter and (drive_letter in loc_url or f"({drive_letter})" in loc_name or drive_letter in loc_name):
                            matched = True
                        elif clean_folder_path and (clean_folder_path in loc_url or clean_folder_path in loc_name):
                            matched = True
                        if matched:
                            if force_bring_to_foreground(hwnd):
                                return True
                    except Exception:
                        pass
            except Exception:
                pass

        # Strategy B: Find window by process PID
        if pid and pid > 0:
            found_hwnds: list[int] = []
            def cb_pid(h, _):
                if win32gui.IsWindowVisible(h):
                    try:
                        _, win_pid = win32process.GetWindowThreadProcessId(h)
                        if win_pid == pid and win32gui.GetWindowText(h):
                            found_hwnds.append(h)
                    except Exception:
                        pass
                return True
            try:
                win32gui.EnumWindows(cb_pid, None)
                if found_hwnds:
                    for h in found_hwnds:
                        if force_bring_to_foreground(h):
                            return True
            except Exception:
                pass

        # Strategy C: Check target titles
        if targets:
            found_hwnds: list[int] = []
            def cb_title(h, _):
                if win32gui.IsWindowVisible(h):
                    t = win32gui.GetWindowText(h)
                    if t:
                        t_lower = t.lower()
                        for tgt in targets:
                            tgt_lower = tgt.lower()
                            if tgt_lower in t_lower:
                                found_hwnds.append(h)
                                break
                            # Drive letter check (e.g. "(D:)" or "D:")
                            if len(tgt_lower) == 2 and tgt_lower[1] == ":" and (f"({tgt_lower})" in t_lower or f" {tgt_lower}" in t_lower):
                                found_hwnds.append(h)
                                break
                return True
            try:
                win32gui.EnumWindows(cb_title, None)
                if found_hwnds:
                    for h in found_hwnds:
                        if force_bring_to_foreground(h):
                            return True
            except Exception:
                pass

        time.sleep(poll_interval)

    # Final fallback attempt if targets exist
    for tgt in targets:
        if force_bring_to_foreground(tgt):
            return True

    return False


def _focus(hwnd) -> None:
    if not force_bring_to_foreground(hwnd):
        _show_window(hwnd, SW_RESTORE)
        time.sleep(0.1)
        try:
            import win32gui
            win32gui.SetForegroundWindow(hwnd)
        except Exception as e:
            raise ToolError(f"Could not focus window: {e}")


def _resolve_target(args: Dict[str, Any]):
    """Pick the hwnd to operate on: explicit title, or the foreground window."""
    title: Optional[str] = args.get("title") or args.get("application")
    if title:
        hwnd = _find_window_by_title(str(title))
        if not hwnd:
            raise ToolError(f"No visible window with title containing '{title}'.")
        return hwnd, str(title)
    hwnd = _get_foreground_window()
    if not hwnd:
        raise ToolError("No active window found.")
    return hwnd, _window_title(hwnd)


@register("minimizeWindow")
def minimize_window(args: Dict[str, Any]) -> Dict[str, Any]:
    hwnd, title = _resolve_target(args)
    _show_window(hwnd, SW_MINIMIZE)
    return {"result": f"Minimized window: {title or 'active window'}."}


@register("maximizeWindow")
def maximize_window(args: Dict[str, Any]) -> Dict[str, Any]:
    hwnd, title = _resolve_target(args)
    _show_window(hwnd, SW_MAXIMIZE)
    return {"result": f"Maximized window: {title or 'active window'}."}


@register("closeWindow")
def close_window(args: Dict[str, Any]) -> Dict[str, Any]:
    hwnd, title = _resolve_target(args)
    _close_window_hwnd(hwnd)
    return {"result": f"Closed window: {title or 'active window'}."}


@register("switchApplication")
def switch_application(args: Dict[str, Any]) -> Dict[str, Any]:
    """Focus a window by title, or cycle windows (Alt+Tab) if no title given."""
    title = args.get("title") or args.get("application")
    if title:
        hwnd = _find_window_by_title(str(title))
        if not hwnd:
            raise ToolError(f"No visible window matching '{title}'.")
        _show_window(hwnd, SW_RESTORE)
        _focus(hwnd)
        return {"result": f"Switched to: {str(title)}."}

    # No specific title -> Alt+Tab cycle.
    try:
        import pyautogui

        pyautogui.hotkey("alt", "tab")
        return {"result": "Cycled to the next window."}
    except Exception:
        # Fallback: cycle by enumerating windows and focusing the next one.
        if platform.system() == "Windows":
            try:
                import win32gui

                order = []

                def cb(hwnd, _):
                    if win32gui.IsWindowVisible(hwnd) and win32gui.GetWindowText(hwnd):
                        order.append(hwnd)
                    return True

                win32gui.EnumWindows(cb, None)
                fg = win32gui.GetForegroundWindow()
                if order:
                    idx = order.index(fg) if fg in order else -1
                    nxt = order[(idx + 1) % len(order)]
                    _focus(nxt)
                    return {"result": f"Switched to: {win32gui.GetWindowText(nxt)}."}
            except Exception:
                pass
        raise ToolError("Could not switch applications.")


__all__ = [
    "minimize_window",
    "maximize_window",
    "close_window",
    "switch_application",
    "force_bring_to_foreground",
    "wait_and_bring_to_foreground",
]
