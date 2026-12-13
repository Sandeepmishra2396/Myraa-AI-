"""
MYRAA — Phase 17.3 Python Subprocess Cancellation & Timeout Tree-Kill Verification

Verifies:
1. /cancel requires valid Bearer authentication (401 without token).
2. Managed subprocesses spawned by run_python_script terminate their entire process tree
   promptly upon timeout=1 (no orphan child processes remaining).
3. In-flight /execute subprocesses terminate immediately when cancel_execution() / POST /cancel
   is triggered, returning cancelled=True with exit_code=None and leaving 0 orphan PIDs.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

from fastapi.testclient import TestClient

from desktop_agent.main import app, get_expected_auth_token  # noqa: E402
from desktop_agent.tools_coding import (  # noqa: E402
    _ACTIVE_PROCS,
    run_python_script,
)

client = TestClient(app)


def _is_pid_running(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        res = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
            capture_output=True,
            text=True,
            check=False,
        )
        return str(pid) in (res.stdout or "")
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def test_cancel_endpoint_requires_auth():
    res_no_auth = client.post("/cancel", json={"all": True})
    assert res_no_auth.status_code == 401

    res_bad = client.post(
        "/cancel",
        headers={"Authorization": "Bearer wrong_token"},
        json={"all": True},
    )
    assert res_bad.status_code == 401


def test_timeout_kills_managed_subprocess_without_orphan():
    ws_data = Path(os.getcwd()).resolve() / "data"
    ws_data.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:8]
    pid_file = ws_data / f"tmp_p17_3_timeout_{uid}.pid"
    script_file = ws_data / f"tmp_p17_3_sleep_{uid}.py"

    script_file.write_text(
        f"import os, time\n"
        f"open(r'{pid_file}', 'w').write(str(os.getpid()))\n"
        f"time.sleep(20)\n",
        encoding="utf-8",
    )

    try:
        res = run_python_script({"path": str(script_file), "timeout": 1})
        assert res["timed_out"] is True
        assert res["exit_code"] is None
        assert pid_file.exists()
        child_pid = int(pid_file.read_text(encoding="utf-8").strip())
        # Give OS tiny grace window to finish reaping PID
        deadline = time.monotonic() + 2.0
        while _is_pid_running(child_pid) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not _is_pid_running(child_pid), f"Orphaned PID {child_pid} still running after timeout"
    finally:
        script_file.unlink(missing_ok=True)
        pid_file.unlink(missing_ok=True)


def test_post_cancel_terminates_in_flight_subprocess_promptly():
    ws_data = Path(os.getcwd()).resolve() / "data"
    ws_data.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:8]
    pid_file = ws_data / f"tmp_p17_3_cancel_{uid}.pid"
    script_file = ws_data / f"tmp_p17_3_cancel_{uid}.py"
    exec_id = f"exec_{uid}"

    script_file.write_text(
        f"import os, time\n"
        f"open(r'{pid_file}', 'w').write(str(os.getpid()))\n"
        f"time.sleep(20)\n",
        encoding="utf-8",
    )

    response_holder = {}

    def _run_execute():
        token = get_expected_auth_token()
        response_holder["res"] = client.post(
            "/execute",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "tool": "runPythonScript",
                "args": {"path": str(script_file), "timeout": 15},
                "execution_id": exec_id,
            },
        )

    try:
        t = threading.Thread(target=_run_execute, daemon=True)
        t.start()

        # Wait until child PID file is written and process is active
        wait_deadline = time.monotonic() + 5.0
        while not pid_file.exists() and time.monotonic() < wait_deadline:
            time.sleep(0.05)
        assert pid_file.exists(), "Subprocess did not start within 5s"
        child_pid = int(pid_file.read_text(encoding="utf-8").strip())

        cancel_res = client.post(
            "/cancel",
            headers={"Authorization": f"Bearer {get_expected_auth_token()}"},
            json={"execution_id": exec_id},
        )
        assert cancel_res.status_code == 200
        assert cancel_res.json()["ok"] is True

        t.join(timeout=5.0)
        assert not t.is_alive(), "Blocked /execute did not return promptly after /cancel"
        body = response_holder["res"].json()
        assert body["ok"] is True
        assert body["result"]["cancelled"] is True
        assert body["result"]["exit_code"] is None

        # Verify child process is dead and no active procs remain for exec_id
        deadline = time.monotonic() + 2.0
        while _is_pid_running(child_pid) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not _is_pid_running(child_pid), f"Orphaned PID {child_pid} still running after /cancel"
        assert exec_id not in _ACTIVE_PROCS
    finally:
        script_file.unlink(missing_ok=True)
        pid_file.unlink(missing_ok=True)
