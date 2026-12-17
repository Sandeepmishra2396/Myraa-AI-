"""
System information: CPU, RAM, disk usage, GPU (best-effort), temperature.

All read-only. psutil powers the core metrics; GPU stats come from
nvidia-ml-py3 (pynvml) when an NVIDIA GPU is present, and degrade gracefully
otherwise. Temperature is best-effort via psutil.sensors_temperatures (Linux)
or WMI on Windows when available.
"""

from __future__ import annotations

import platform
from typing import Any, Dict

from .registry import ToolError, register


def _bytes_human(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB", "PB"):
        if n < 1024.0:
            return f"{n:.1f}{unit}"
        n /= 1024.0
    return f"{n:.1f}EB"


@register("systemInfo")
def system_info(args: Dict[str, Any]) -> Dict[str, Any]:
    import psutil

    cpu_percent = psutil.cpu_percent(interval=0.3)
    cpu_count_logical = psutil.cpu_count(logical=True)
    cpu_count_physical = psutil.cpu_count(logical=False) or cpu_count_logical

    vm = psutil.virtual_memory()
    ram_total = vm.total
    ram_used = vm.used
    ram_percent = vm.percent

    # Disk usage on the system drive (and project drive if different).
    disks: Dict[str, Dict[str, Any]] = {}
    seen = set()
    try:
        for part in psutil.disk_partitions(all=False):
            mp = part.mountpoint
            if mp in seen:
                continue
            seen.add(mp)
            try:
                du = psutil.disk_usage(mp)
                disks[mp] = {
                    "total": _bytes_human(du.total),
                    "used": _bytes_human(du.used),
                    "free": _bytes_human(du.free),
                    "percent": du.percent,
                }
            except Exception:
                continue
    except Exception:
        pass

    boot = psutil.boot_time()
    import datetime as _dt

    uptime = _dt.datetime.now() - _dt.datetime.fromtimestamp(boot)

    return {
        "result": (
            f"CPU {cpu_percent}% ({cpu_count_physical} cores / {cpu_count_logical} threads). "
            f"RAM {ram_percent}% ({_bytes_human(ram_used)}/{_bytes_human(ram_total)}). "
            f"{len(disks)} disk(s) monitored. Uptime {uptime}."
        ),
        "cpu": {"percent": cpu_percent, "physical_cores": cpu_count_physical, "logical_cores": cpu_count_logical},
        "ram": {"percent": ram_percent, "used": _bytes_human(ram_used), "total": _bytes_human(ram_total)},
        "disks": disks,
        "uptime_seconds": int(uptime.total_seconds()),
        "os": platform.platform(),
    }


def _gpu_stats() -> list:
    try:
        import pynvml  # type: ignore
        from pynvml import (  # type: ignore
            NVML_TEMPERATURE_GPU,
            NVML_CLOCK_GRAPHICS,
            NVML_CLOCK_MEM,
            nvmlInit,
            nvmlDeviceGetCount,
            nvmlDeviceGetHandleByIndex,
            nvmlDeviceGetName,
            nvmlDeviceGetUtilizationRates,
            nvmlDeviceGetMemoryInfo,
            nvmlDeviceGetTemperature,
            nvmlDeviceGetClockInfo,
        )
    except Exception:
        return []

    gpus = []
    try:
        nvmlInit()
        count = nvmlDeviceGetCount()
        for i in range(count):
            h = nvmlDeviceGetHandleByIndex(i)
            util = nvmlDeviceGetUtilizationRates(h)
            mem = nvmlDeviceGetMemoryInfo(h)
            gpus.append(
                {
                    "index": i,
                    "name": nvmlDeviceGetName(h).decode() if isinstance(nvmlDeviceGetName(h), bytes) else str(nvmlDeviceGetName(h)),
                    "gpu_utilization_percent": util.gpu,
                    "memory_utilization_percent": util.memory,
                    "memory_total": _bytes_human(mem.total),
                    "memory_used": _bytes_human(mem.used),
                    "memory_free": _bytes_human(mem.free),
                    "temperature_c": nvmlDeviceGetTemperature(h, NVML_TEMPERATURE_GPU),
                }
            )
    except Exception:
        return []
    return gpus


@register("gpuInfo")
def gpu_info(args: Dict[str, Any]) -> Dict[str, Any]:
    gpus = _gpu_stats()
    if not gpus:
        return {
            "result": (
                "No NVIDIA GPU stats available via pynvml (no NVIDIA GPU, "
                "driver missing, or nvidia-ml-py3 not installed)."
            ),
            "gpus": [],
        }
    summary = "; ".join(
        f"{g['name']}: {g['gpu_utilization_percent']}% GPU, "
        f"{g['memory_used']}/{g['memory_total']} VRAM, {g['temperature_c']}°C"
        for g in gpus
    )
    return {"result": summary, "gpus": gpus}


@register("temperatureInfo")
def temperature_info(args: Dict[str, Any]) -> Dict[str, Any]:
    # Prefer GPU temp if available (NVIDIA), then psutil sensors.
    gpus = _gpu_stats()
    temps: Dict[str, Any] = {}
    for g in gpus:
        temps[f"gpu{g['index']}"] = g["temperature_c"]

    try:
        import psutil

        sensors = psutil.sensors_temperatures() if hasattr(psutil, "sensors_temperatures") else {}
        for name, entries in (sensors or {}).items():
            for entry in entries[:1]:
                temps[name] = entry.current
    except Exception:
        pass

    # Windows CPU temps generally require admin + OpenHardwareMonitor/LibreHardwareMonitor.
    if not temps:
        return {
            "result": (
                "Temperature reading unavailable. On Windows, CPU temps need "
                "LibreHardwareMonitor or admin access; GPU temps need an NVIDIA GPU."
            ),
            "temperatures": {},
        }
    summary = ", ".join(f"{k}={v}°C" for k, v in temps.items())
    return {"result": f"Temperatures: {summary}.", "temperatures": temps}


_WIN_PERSONALIZE_SUBKEY = r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"


def _read_windows_theme_state(winreg_mod: Any) -> Dict[str, int]:
    with winreg_mod.OpenKey(winreg_mod.HKEY_CURRENT_USER, _WIN_PERSONALIZE_SUBKEY, 0, winreg_mod.KEY_READ) as key:
        try:
            apps_val, _ = winreg_mod.QueryValueEx(key, "AppsUseLightTheme")
        except FileNotFoundError:
            apps_val = 1
        try:
            sys_val, _ = winreg_mod.QueryValueEx(key, "SystemUsesLightTheme")
        except FileNotFoundError:
            sys_val = 1
    return {
        "appsUseLightTheme": int(apps_val),
        "systemUsesLightTheme": int(sys_val),
    }


def _broadcast_windows_theme_change() -> None:
    try:
        import ctypes

        HWND_BROADCAST = 0xFFFF
        WM_SETTINGCHANGE = 0x001A
        SMTO_ABORTIFHUNG = 0x0002
        ctypes.windll.user32.SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0,
            "ImmersiveColorSet",
            SMTO_ABORTIFHUNG,
            1000,
            None,
        )
    except Exception:
        pass


def set_windows_theme(mode: str) -> Dict[str, Any]:
    """Safely read or update Windows 10/11 Light/Dark theme via HKCU Personalize registry and verify state."""
    if platform.system() != "Windows":
        raise ToolError("UNSUPPORTED_OS: Windows OS Light/Dark theme control is only supported on Windows.")

    norm = str(mode or "").strip().lower()
    if norm not in {"light", "dark", "toggle", "status"}:
        raise ToolError(f"Unsupported Windows theme mode '{mode}'. Supported modes: light, dark, toggle, status.")

    import winreg  # type: ignore

    current = _read_windows_theme_state(winreg)
    if norm == "status":
        cur_mode = "light" if current["appsUseLightTheme"] == 1 else "dark"
        return {
            "ok": True,
            "verified": True,
            "target": "windows",
            "mode": cur_mode,
            "appsUseLightTheme": current["appsUseLightTheme"],
            "systemUsesLightTheme": current["systemUsesLightTheme"],
            "result": f"Windows system theme is currently {cur_mode}.",
        }

    if norm == "toggle":
        target_mode = "dark" if current["appsUseLightTheme"] == 1 else "light"
    else:
        target_mode = norm

    target_dword = 1 if target_mode == "light" else 0
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, _WIN_PERSONALIZE_SUBKEY, 0, winreg.KEY_SET_VALUE) as key:
        winreg.SetValueEx(key, "AppsUseLightTheme", 0, winreg.REG_DWORD, target_dword)
        winreg.SetValueEx(key, "SystemUsesLightTheme", 0, winreg.REG_DWORD, target_dword)

    _broadcast_windows_theme_change()
    verified_state = _read_windows_theme_state(winreg)
    if (
        verified_state["appsUseLightTheme"] != target_dword
        or verified_state["systemUsesLightTheme"] != target_dword
    ):
        raise ToolError(
            "WINDOWS_THEME_VERIFY_FAILED: Registry values did not match requested Windows theme after update."
        )

    return {
        "ok": True,
        "verified": True,
        "target": "windows",
        "mode": target_mode,
        "appsUseLightTheme": verified_state["appsUseLightTheme"],
        "systemUsesLightTheme": verified_state["systemUsesLightTheme"],
        "result": f"Windows OS theme switched to {target_mode} mode and verified.",
    }


__all__ = ["system_info", "gpu_info", "temperature_info", "set_windows_theme"]
