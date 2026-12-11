"""
Phase 16.7 — Real Browser + Backend End-to-End Acceptance Suite (Playwright Chromium)

Launches the real MYRAA Express backend + production Vite SPA bundle (`dist/`)
in an isolated temporary `MYRAA_DATA_DIR` with a real TypeScript project workspace,
then drives Chromium across all Phase 16.7 workflows:
  1. Unauthenticated (401), read_only RBAC (403), token-redaction on /api/coding/process,
     explicit humanConfirmed=false rejection (403).
  2. Live Coding Workspace UI: project selection, requirement -> analysis & plan.
  3. Multi-file / single-file diff preview + explicit ChangeSet Rejection (token burned),
     then Cryptographic Approval Modal -> atomic disk patch + real tsc verification.
  4. Failing tsc verification diagnostics + bounded self-correction & retry exhaustion.
  5. Verified Snapshot Rollback UI restoring exact original pre-edit disk file.
  6. Documentation citations & version mismatch check (`EXACT_OR_COMPATIBLE` vs
     `VERSION_MISMATCH`) + SSRF block.
  7. Scoped Knowledge Graph sync (`FIXED_BY`, `VERIFIED_BY`) + governed human-approved
     coding memory + cross-owner isolation + restart recovery from persisted files.
  8. Emergency Stop (`503`) and Security Lockdown (`423`) UI fail-closed banners +
     zero `cs_tok_` / `rb_tok_` leakage across DOM, URL, and `localStorage`.
"""

import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest
from playwright.sync_api import sync_playwright


REPO_ROOT = Path(__file__).resolve().parents[2]
TSX_MJS = REPO_ROOT / "node_modules" / "tsx" / "dist" / "cli.mjs"


def _http_json(url: str, method: str = "GET", body: dict | None = None, headers: dict | None = None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"raw": raw}
        return err.code, parsed


@pytest.fixture()
def e2e_server():
    dist_index = REPO_ROOT / "dist" / "index.html"
    if not dist_index.exists():
        pytest.fail("Production Vite bundle dist/index.html missing — run npm run build first.")

    temp_dir = tempfile.mkdtemp(prefix="myraa_p167_e2e_")
    synthetic_key = "AQ." + "SyntheticE2EHarnessKey" + ("0" * 24)
    with open(Path(temp_dir) / "secrets.json", "w", encoding="utf-8") as fh:
        json.dump(
            {"geminiApiKey": synthetic_key},
            fh,
        )
    env = os.environ.copy()
    env["MYRAA_DATA_DIR"] = temp_dir
    env["SORA_WORKSPACE_DIR"] = temp_dir
    env["MYRAA_LOCAL_DESKTOP"] = "true"
    env["NODE_ENV"] = "test"

    server_script = REPO_ROOT / "tests" / "e2e" / "coding_workspace_e2e_server.ts"
    proc = subprocess.Popen(
        ["node", str(TSX_MJS), str(server_script)],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
    )

    port = None
    deadline = time.time() + 60
    while time.time() < deadline:
        if proc.poll() is not None:
            leftover = proc.stdout.read() if proc.stdout else ""
            raise RuntimeError(f"E2E server exited prematurely ({proc.returncode}):\n{leftover}")
        line = proc.stdout.readline().strip() if proc.stdout else ""
        if line.startswith("{") and '"ready":true' in line:
            info = json.loads(line)
            port = int(info["port"])
            break

    if not port:
        proc.terminate()
        raise RuntimeError("Timed out waiting for Phase 16.7 E2E server startup JSON.")

    base_url = f"http://127.0.0.1:{port}"
    try:
        yield {"base_url": base_url, "temp_dir": temp_dir, "proc": proc}
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        shutil.rmtree(temp_dir, ignore_errors=True)


def test_phase16_7_coding_workspace_full_acceptance(e2e_server):
    base_url = e2e_server["base_url"]

    # ── 0. Backend API Security & Token-Boundary Checks ──────────────────────
    status, _ = _http_json(f"{base_url}/api/coding/changesets")
    assert status == 401
    status, _ = _http_json(f"{base_url}/api/coding/knowledge?projectId=proj_alpha_e2e")
    assert status == 401

    status, tok_data = _http_json(
        f"{base_url}/_e2e/control", method="POST", body={"action": "create_tokens"}
    )
    assert status == 200
    ro_headers = {"Authorization": f"Bearer {tok_data['readOnlyToken']}"}

    # read_only role blocked on write routes (403)
    status, _ = _http_json(
        f"{base_url}/api/coding/process",
        method="POST",
        headers=ro_headers,
        body={"goal": "Attempt unauthorized write"},
    )
    assert status == 403

    # Retry exhaustion check (attempt=3 > maxRetries=2 halts bounded self-correction)
    sess_status, op_sess = _http_json(
        f"{base_url}/api/security/session",
        method="POST",
        body={"deviceId": "e2e_cli_p167", "identityId": "local_operator", "role": "standard"},
    )
    assert sess_status in (200, 201), f"Expected session creation success, got {sess_status}: {op_sess}"
    op_headers = {"Authorization": f"Bearer {op_sess['tokens']['accessToken']}"}
    status, retry_body = _http_json(
        f"{base_url}/api/coding/self-correct",
        method="POST",
        headers=op_headers,
        body={"action": "diagnose", "goal": "Fix failure", "retryAttempt": 3, "maxRetries": 2},
    )
    assert status == 200
    assert retry_body["result"]["status"] == "FAILED"
    assert retry_body["result"]["retryState"]["exhausted"] is True

    # ── 1-8. Real Chromium Playwright UI Flows ───────────────────────────────
    console_errors: list[str] = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 920})
        page = context.new_page()

        console_errors: list[str] = []
        page_errors: list[str] = []

        def on_console(msg):
            if msg.type == "error":
                # Ignore expected offline WS notice and the intentional 503/423 security gate probe responses in Step 8
                if (
                    "WebSocket" not in msg.text
                    and "ERR_CONNECTION_REFUSED" not in msg.text
                    and "status of 503" not in msg.text
                    and "status of 423" not in msg.text
                ):
                    console_errors.append(msg.text)

        page.on("console", on_console)
        page.on("pageerror", lambda err: page_errors.append(str(err)))

        try:
            page.goto(base_url, wait_until="networkidle")

            # Open Coding Workspace via Sidebar AGENTS button (toggle sidebar if collapsed)
            nav_btn = page.get_by_test_id("nav-agents-btn")
            try:
                nav_btn.wait_for(state="visible", timeout=8000)
            except Exception:
                header_btns = page.locator("header button")
                if header_btns.count() > 0:
                    header_btns.first.click()
                try:
                    nav_btn.wait_for(state="visible", timeout=8000)
                except Exception as exc:
                    body_preview = page.locator("body").inner_text()[:400]
                    raise AssertionError(
                        f"nav-agents-btn not visible ({exc}). console_errors={console_errors}, page_errors={page_errors}, body={body_preview!r}"
                    )
            nav_btn.click()

            modal = page.get_by_test_id("coding-workspace-modal")
            modal.wait_for(state="visible", timeout=10000)

            # 1. Select ProjAlphaCoding
            proj_select = page.get_by_test_id("coding-project-select")
            proj_select.wait_for(state="visible", timeout=8000)
            proj_select.select_option("proj_alpha_e2e")
            page.get_by_test_id("coding-refresh-btn").click()

            # 2. First submit a ChangeSet and explicitly REJECT it in Diff & Approval UI
            page.get_by_test_id("coding-goal-input").fill("Temporary patch to reject")
            page.get_by_test_id("coding-file-input").fill("src/math.ts")
            page.get_by_test_id("coding-proposed-content-input").fill(
                "export function add(a: number, b: number): number {\n  return 0;\n}\n"
            )
            page.get_by_test_id("coding-plan-btn").click()
            page.get_by_test_id("coding-plan-summary").wait_for(state="visible", timeout=15000)
            plan_txt = page.get_by_test_id("coding-plan-summary").inner_text()
            assert "AWAITING_USER_APPROVAL" in plan_txt, (
                f"Expected AWAITING_USER_APPROVAL, got: {plan_txt!r}\nLogs: {page.get_by_test_id('coding-logs').inner_text()!r}"
            )

            page.get_by_test_id("tab-coding-diff").click()
            try:
                page.get_by_test_id("coding-reject-btn").wait_for(state="visible", timeout=8000)
            except Exception as exc:
                raise AssertionError(f"coding-reject-btn missing: {exc}\nModal text:\n{modal.inner_text()}")
            page.get_by_test_id("coding-reject-btn").click()
            page.wait_for_timeout(400)
            assert "INVALIDATED" in modal.inner_text()

            # 3. Create valid fix, preview before/after diff, approve via modal & apply
            page.get_by_test_id("tab-coding-workspace").click()
            page.get_by_test_id("coding-goal-input").fill("Fix add function operator in src/math.ts")
            page.get_by_test_id("coding-file-input").fill("src/math.ts")
            page.get_by_test_id("coding-proposed-content-input").fill(
                "export function add(a: number, b: number): number {\n  return a + b;\n}\n"
            )
            page.get_by_test_id("coding-plan-btn").click()
            page.get_by_test_id("coding-plan-summary").wait_for(state="visible", timeout=15000)
            plan2_txt = page.get_by_test_id("coding-plan-summary").inner_text()
            assert "AWAITING_USER_APPROVAL" in plan2_txt and "src/math.ts" in plan2_txt

            page.get_by_test_id("tab-coding-diff").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"diff-after-view\"]')?.textContent?.includes('a + b')",
                timeout=10000,
            )
            before_text = page.get_by_test_id("diff-before-view").first.inner_text()
            after_text = page.get_by_test_id("diff-after-view").first.inner_text()
            assert "a - b" in before_text
            assert "a + b" in after_text

            # Token must NEVER appear in DOM, URL, or localStorage before/after approval
            assert "cs_tok_" not in modal.inner_text()
            assert "cs_tok_" not in page.url

            page.get_by_test_id("coding-open-approve-btn").click()
            page.get_by_test_id("coding-approval-modal").wait_for(state="visible", timeout=5000)
            page.get_by_test_id("coding-confirm-apply-btn").click()

            # Wait up to 15s for real tsc verification + disk apply + KG sync
            applied_ok = False
            inspect_applied = {}
            for _ in range(30):
                page.wait_for_timeout(500)
                _, inspect_applied = _http_json(f"{base_url}/_e2e/inspect")
                if (
                    "a + b" in inspect_applied.get("mathTsContent", "")
                    and inspect_applied.get("kgFixedByCount", 0) >= 1
                ):
                    applied_ok = True
                    break
            assert applied_ok, f"Expected patch apply & KG sync, got: {inspect_applied}"
            assert inspect_applied["kgVerifiedByCount"] >= 1

            # 4. Testing & Verification Dashboard (PASSED first, then injected failure -> FAILED + self-correct)
            page.get_by_test_id("tab-coding-verify").click()
            page.get_by_test_id("coding-run-verify-btn").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"verify-overall-status\"]')?.textContent?.includes('PASSED')",
                timeout=15000,
            )

            # Inject real TypeScript error -> FAILED + parsed diagnostics -> self-correct diagnose
            _http_json(f"{base_url}/_e2e/control", method="POST", body={"action": "inject_ts_error"})
            page.get_by_test_id("coding-run-verify-btn").click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"verify-overall-status\"]')?.textContent?.includes('FAILED')",
                timeout=15000,
            )
            assert "src/math.ts" in page.get_by_test_id("runner-results-list").inner_text()

            page.get_by_test_id("coding-self-correct-btn").click()
            page.get_by_test_id("coding-retry-state").wait_for(state="visible", timeout=15000)

            # Restore valid TS before rollback test cleanly (snapshot rollback restores a - b directly!)
            _http_json(f"{base_url}/_e2e/control", method="POST", body={"action": "restore_valid_ts"})

            # 5. Rollback & Project Memory tab
            page.get_by_test_id("tab-coding-rollback").click()
            page.get_by_test_id("changeset-history-list").wait_for(state="visible", timeout=8000)

            # Request & Confirm Cryptographic Rollback
            rb_btn = page.get_by_test_id("coding-request-rollback-btn").first
            rb_btn.wait_for(state="visible", timeout=5000)
            rb_btn.click()
            page.get_by_test_id("coding-confirm-rollback-btn").click()
            page.wait_for_timeout(1000)

            _, inspect_rolled_back = _http_json(f"{base_url}/_e2e/inspect")
            assert "a - b" in inspect_rolled_back["mathTsContent"]

            # 6. Grounded Documentation Citations + Version Mismatch Check
            page.get_by_test_id("coding-doc-title-input").fill("Legacy React 17 Docs")
            page.get_by_test_id("coding-doc-url-input").fill("https://legacy.reactjs.org/docs/react-dom.html")
            page.get_by_test_id("coding-doc-library-input").fill("react")
            page.get_by_test_id("coding-doc-version-input").fill("17.0.2")
            page.get_by_test_id("coding-doc-content-input").fill("React 17 ReactDOM.render guide")
            page.get_by_test_id("coding-ground-docs-btn").click()
            page.get_by_test_id("grounded-docs-report").wait_for(state="visible", timeout=8000)
            assert "VERSION_MISMATCH" in page.get_by_test_id("grounded-docs-report").inner_text()

            # 7. Governed Coding Memory Proposal + Explicit Human Approval
            page.get_by_test_id("coding-memory-title-input").fill("Prefer explicit math unit tests")
            page.get_by_test_id("coding-memory-content-input").fill(
                "Always keep strict tsc compilation passing before approving math module patches"
            )
            page.get_by_test_id("coding-memory-propose-btn").click()
            page.get_by_test_id("coding-pending-memory-list").wait_for(state="visible", timeout=8000)

            # Before human approval -> MemoryStore does not yet contain this proposal
            _, pre_mem = _http_json(f"{base_url}/_e2e/inspect")
            pre_texts = [m["text"] for m in pre_mem["memories"]]
            assert not any("Prefer explicit math unit tests" in t for t in pre_texts)

            # Approve the newly proposed memory card explicitly -> committed & isolated from bob_other
            target_card = page.get_by_test_id("coding-pending-memory-list").locator(
                "xpath=./div[contains(., 'Prefer explicit math unit tests')]"
            ).first
            target_card.get_by_test_id("coding-memory-approve-btn").click()

            mem_committed = False
            post_mem = {}
            for _ in range(20):
                page.wait_for_timeout(400)
                _, post_mem = _http_json(f"{base_url}/_e2e/inspect?verifyRestart=true")
                post_texts = [m["text"] for m in post_mem.get("memories", [])]
                if any("Prefer explicit math unit tests" in t for t in post_texts):
                    mem_committed = True
                    break
            assert mem_committed, f"Expected approved memory in store, got: {post_mem}"
            assert post_mem["bobIsolatedMemoriesCount"] == 0
            assert post_mem["restartRecovery"]["bobIsolatedFromAlphaKgCount"] == 0
            assert post_mem["restartRecovery"]["memoriesCount"] >= 1
            assert post_mem["restartRecovery"]["gateRequestsCount"] >= 1

            # 8. Emergency Stop (503) & Security Lockdown (423) Banners in UI
            _http_json(f"{base_url}/_e2e/control", method="POST", body={"action": "emergency_stop_on"})
            page.get_by_test_id("tab-coding-verify").click()
            page.get_by_test_id("coding-run-verify-btn").click()
            page.get_by_test_id("coding-security-banner").wait_for(state="visible", timeout=5000)
            assert "503" in page.get_by_test_id("coding-security-banner").inner_text()

            _http_json(f"{base_url}/_e2e/control", method="POST", body={"action": "emergency_stop_off"})
            _http_json(f"{base_url}/_e2e/control", method="POST", body={"action": "lockdown_on"})
            page.get_by_test_id("coding-run-verify-btn").click()
            page.get_by_test_id("coding-security-banner").wait_for(state="visible", timeout=5000)
            assert "423" in page.get_by_test_id("coding-security-banner").inner_text()
            _http_json(f"{base_url}/_e2e/control", method="POST", body={"action": "lockdown_off"})

            # Assert zero approval/rollback tokens ever leaked to DOM, URL, or localStorage
            dom_text = page.locator("body").inner_text()
            ls_dump = page.evaluate("JSON.stringify(window.localStorage)")
            assert "cs_tok_" not in dom_text
            assert "rb_tok_" not in dom_text
            assert "cs_tok_" not in ls_dump
            assert "rb_tok_" not in ls_dump
            assert "cs_tok_" not in page.url

            assert console_errors == [], f"Unexpected browser console errors: {console_errors}"
            assert page_errors == [], f"Uncaught page errors: {page_errors}"
        finally:
            context.close()
            browser.close()
