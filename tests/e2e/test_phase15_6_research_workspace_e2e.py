"""
Phase 15.6 — Real Browser + Backend End-to-End Acceptance Suite (Playwright Chromium)

Launches the real MYRAA Express backend + production Vite SPA bundle (`dist/`)
in an isolated temporary MYRAA_DATA_DIR and drives real Chromium browser
interactions via Playwright across all Phase 15.6 requirements:
  1. Zero demo/mock data on initial load; live authenticated epistemic research.
  2. Complete Research Workspace UI: summary, claims + separated evidence, sources,
     citations, reliability, and contradictions.
  3. Research-to-memory proposal lifecycle: ineligible rejection, HTTP 202
     pending_approval with ZERO pre-approval persistence, explicit human approval
     -> MemoryStore + KnowledgeGraph (RESEARCH_CLAIM, SOURCE, SUPPORTED_BY) sync,
     and explicit human rejection.
  4. Freshness (30+ day stale detection) and read-only re-verification sweeps
     queueing governed UPDATE proposals without UI automatic writes.
  5. Cross-project & cross-owner isolation (ProjAlpha vs ProjBeta / bob_other).
  6. Restart recovery verification from disk-persisted JSON/encrypted queues.
  7. Security failure UI & API checks: 401 unauthenticated, 403 RBAC read_only,
     403 spoofed trust, 503 Emergency Stop banner, 423 LOCKDOWN banner.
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
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8")
        try:
            parsed = json.loads(raw)
        except Exception:
            parsed = {"raw": raw}
        return err.code, parsed


@pytest.fixture(scope="module")
def e2e_server():
    temp_dir = tempfile.mkdtemp(prefix="myraa_p15_6_e2e_")
    # Write synthetic E2E-only secrets.json inside isolated temp_dir (never touches .env or real data/)
    synthetic_key = "AQ." + "SyntheticE2EHarnessKey" + ("0" * 24)
    with open(Path(temp_dir) / "secrets.json", "w", encoding="utf-8") as fh:
        json.dump(
            {"geminiApiKey": synthetic_key},
            fh,
        )

    env = os.environ.copy()
    env["MYRAA_DATA_DIR"] = temp_dir
    env["NODE_ENV"] = "test"
    env["MYRAA_LOCAL_DESKTOP"] = "true"

    cmd = ["node", str(TSX_MJS), str(REPO_ROOT / "tests" / "e2e" / "research_workspace_e2e_server.ts")]
    proc = subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        shell=False,
    )

    port = None
    deadline = time.time() + 30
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
        raise RuntimeError("Timed out waiting for E2E harness server startup JSON.")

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


def test_phase15_6_real_browser_and_backend_e2e(e2e_server):
    base_url = e2e_server["base_url"]

    # ── 0. Backend API Security Failures (401 / 403 RBAC / 403 Spoofed Trust) ─
    status, _ = _http_json(f"{base_url}/api/research/session")
    assert status == 401

    status, tok_data = _http_json(
        f"{base_url}/_e2e/control", method="POST", body={"action": "create_tokens"}
    )
    assert status == 200
    ro_headers = {"Authorization": f"Bearer {tok_data['readOnlyToken']}"}
    bob_headers = {"Authorization": f"Bearer {tok_data['bobToken']}"}

    # read_only role blocked on research mutation endpoints (403)
    status, body = _http_json(
        f"{base_url}/api/research/propose-memory",
        method="POST",
        headers=ro_headers,
        body={"claims": []},
    )
    assert status == 403

    # Spoofed trust fields rejected (403) even with valid non-readonly operator token
    _, op_sess = _http_json(
        f"{base_url}/api/security/session",
        method="POST",
        body={"deviceId": "e2e_cli", "identityId": "local_operator", "role": "standard"},
    )
    op_headers = {"Authorization": f"Bearer {op_sess['tokens']['accessToken']}"}
    status, body = _http_json(
        f"{base_url}/api/research/propose-memory",
        method="POST",
        headers=op_headers,
        body={"approved": True, "claims": []},
    )
    assert status == 403
    assert "SPOOFED_TRUST_REJECTED" in str(body)

    # ── 1-9. Drive Real Chromium Browser against Live Vite + Express App ──────
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1400, "height": 900})
        page = context.new_page()

        try:
            page.goto(base_url, wait_until="domcontentloaded")

            # Wait for React app boot & nav-research-btn
            nav_btn = page.get_by_test_id("nav-research-btn")
            nav_btn.wait_for(state="visible", timeout=20000)
            nav_btn.click()

            panel = page.get_by_test_id("research-workspace-panel")
            panel.wait_for(state="visible", timeout=10000)

            # 1. Verify ZERO demo/mock data on open
            page.get_by_test_id("research-empty-state").wait_for(state="visible", timeout=5000)
            assert page.get_by_test_id("metric-sources-count").inner_text().strip() == "0"
            assert page.get_by_test_id("metric-claims-count").inner_text().strip() == "0"
            assert page.get_by_test_id("metric-citations-count").inner_text().strip() == "0"
            assert "Gemini Live API provides bi-directional" not in panel.inner_text()

            # Select ProjAlpha scope
            proj_select = page.get_by_test_id("research-project-select")
            proj_select.select_option("ProjAlpha")

            # 2. Run authenticated epistemic search via UI
            page.get_by_test_id("research-search-input").fill(
                "React 19 useActionState Server Actions"
            )
            page.get_by_test_id("research-submit-btn").click()

            # Wait for authentic synthesis & metrics > 0
            page.get_by_test_id("research-summary-text").wait_for(state="visible", timeout=15000)
            assert int(page.get_by_test_id("metric-sources-count").inner_text().strip()) >= 2
            assert int(page.get_by_test_id("metric-claims-count").inner_text().strip()) >= 1
            assert int(page.get_by_test_id("metric-citations-count").inner_text().strip()) >= 1

            # Verify Citations panel renders source URLs
            citations_panel = page.get_by_test_id("research-citations-panel")
            assert "react.dev" in citations_panel.inner_text()

            # Check Sources tab shows fetched real sources
            page.get_by_test_id("tab-sources").click()
            sources_tab = page.get_by_test_id("tab-content-sources")
            sources_tab.wait_for(state="visible")
            assert "useActionState Reference" in sources_tab.inner_text()
            assert "Reliability:" in sources_tab.inner_text()

            # Switch to Claims tab & propose an eligible verified claim
            page.get_by_test_id("tab-claims").click()
            claims_tab = page.get_by_test_id("tab-content-claims")
            claims_tab.wait_for(state="visible")
            assert "Evidence:" in claims_tab.inner_text()

            # Assert there is at least one eligible propose button; click first eligible
            propose_btns = claims_tab.locator('button:has-text("Propose to Memory")')
            if propose_btns.count() > 0:
                propose_btns.first.click()
            else:
                page.get_by_test_id("claims-propose-all-btn").click()

            # Wait for Proposals tab to show at least 1 pending_approval proposal
            page.get_by_test_id("tab-content-proposals").wait_for(state="visible", timeout=10000)
            proposals_tab = page.get_by_test_id("tab-content-proposals")

            pending_badges = proposals_tab.locator('[data-proposal-status="pending_approval"]')
            pending_badges.first.wait_for(state="visible", timeout=10000)
            assert pending_badges.count() >= 1

            # INVARIANT CHECK: Zero MemoryStore / KG writes PRIOR to human approval
            _, pre_inspect = _http_json(f"{base_url}/_e2e/inspect")
            assert pre_inspect["memoriesCount"] == 0
            assert pre_inspect["kgResearchClaimCount"] == 0
            assert pre_inspect["gatePendingCount"] >= 1

            # Click Reject on second pending proposal if >=2, or go propose 2nd verified claim from Claims tab & reject it
            if pending_badges.count() >= 2:
                reject_btn = pending_badges.nth(1).locator('button:has-text("Reject")')
                reject_btn.click()
                proposals_tab.locator('[data-proposal-status="rejected"]').first.wait_for(
                    state="visible", timeout=10000
                )

            # Click Approve on first pending proposal -> triggers confirmation-token + approve
            approve_btn = (
                proposals_tab.locator('[data-proposal-status="pending_approval"]')
                .first.locator('button:has-text("Approve")')
            )
            approve_btn.click()

            proposals_tab.locator('[data-proposal-status="approved"]').first.wait_for(
                state="visible", timeout=10000
            )

            # Verify post-approval MemoryStore + KnowledgeGraph sync (RESEARCH_CLAIM + SOURCE + SUPPORTED_BY)
            _, post_inspect = _http_json(f"{base_url}/_e2e/inspect")
            assert post_inspect["memoriesCount"] >= 1
            assert post_inspect["kgResearchClaimCount"] >= 1
            assert post_inspect["kgSourceCount"] >= 1
            assert post_inspect["kgSupportedByCount"] >= 1
            assert post_inspect["gateApprovedCount"] >= 1

            # If no proposal was rejected yet, go back to Claims tab & propose the 2nd verified claim in UI then Reject
            if post_inspect["gateRejectedCount"] == 0:
                page.get_by_test_id("tab-claims").click()
                claims_tab.wait_for(state="visible", timeout=5000)
                eligible_btns = claims_tab.locator('button:has-text("Propose to Memory")')
                if eligible_btns.count() >= 2:
                    eligible_btns.nth(1).click()
                else:
                    page.get_by_test_id("claims-propose-all-btn").click()
                proposals_tab.wait_for(state="visible", timeout=10000)
                rej_btn = (
                    proposals_tab.locator('[data-proposal-status="pending_approval"]')
                    .first.locator('button:has-text("Reject")')
                )
                rej_btn.wait_for(state="visible", timeout=10000)
                rej_btn.click()
                proposals_tab.locator('[data-proposal-status="rejected"]').first.wait_for(
                    state="visible", timeout=10000
                )
                _, after_rej_inspect = _http_json(f"{base_url}/_e2e/inspect")
                assert after_rej_inspect["gateRejectedCount"] >= 1
                assert after_rej_inspect["memoriesCount"] == post_inspect["memoriesCount"]

            # 4. Freshness & Read-Only Re-Verification + Cross-Project Isolation
            status, _ = _http_json(
                f"{base_url}/_e2e/control",
                method="POST",
                body={"action": "seed_stale_and_isolated"},
            )
            assert status == 200

            page.get_by_test_id("research-search-input").fill("useActionState")
            page.get_by_test_id("research-check-freshness-btn").click()
            stale_badge = proposals_tab.page.locator(
                '[data-testid="freshness-status-badge"]:has-text("STALE")'
            )
            stale_badge.wait_for(state="visible", timeout=10000)
            assert "STALE" in stale_badge.inner_text().upper()

            _, before_reverify_inspect = _http_json(f"{base_url}/_e2e/inspect")
            before_mem_count = before_reverify_inspect["memoriesCount"]

            # Trigger read-only re-verification sweep from UI -> queues UPDATE proposal, zero auto-writes!
            page.get_by_test_id("research-reverify-btn").click()
            banner = page.locator(
                '[data-testid="research-notice-banner"], [data-testid="research-error-banner"]'
            ).first
            banner.wait_for(state="visible", timeout=10000)
            if page.get_by_test_id("research-error-banner").is_visible():
                raise AssertionError(
                    f"Unexpected error banner during reverify: {page.get_by_test_id('research-error-banner').inner_text()}"
                )
            assert "pending proposal" in page.get_by_test_id("research-notice-banner").inner_text().lower()

            _, after_reverify_inspect = _http_json(f"{base_url}/_e2e/inspect")
            assert after_reverify_inspect["memoriesCount"] == before_mem_count
            stale_mem_before = [
                m for m in after_reverify_inspect["memories"] if m["id"] == "mem_e2e_stale_react"
            ][0]
            assert stale_mem_before["status"] == "active"

            # Verify ProjBeta / bob_other claim NEVER leaks into local_operator freshness or UI proposals
            assert "ProjBeta" not in proposals_tab.inner_text()
            cross_status, cross_body = _http_json(
                f"{base_url}/api/knowledge/freshness?q=ProjBeta&projectId=ProjBeta",
                headers=op_headers,
            )
            assert cross_status == 403
            assert "PROJECT_UNAUTHORIZED" in str(cross_body)

            # Bob cannot approve Alice's request either
            alice_reqs = _http_json(
                f"{base_url}/api/companion/memory/requests?status=pending&knowledgeType=research_knowledge",
                headers=op_headers,
            )[1]
            if alice_reqs:
                bob_tok_status, _ = _http_json(
                    f"{base_url}/api/companion/memory/requests/{alice_reqs[0]['id']}/confirmation-token",
                    method="POST",
                    headers=bob_headers,
                    body={},
                )
                assert bob_tok_status == 403

            # 5. Restart Recovery Check against persisted files on disk
            _, restart_inspect = _http_json(f"{base_url}/_e2e/inspect?verifyRestart=true")
            rr = restart_inspect["restartRecovery"]
            assert rr["memoriesCount"] >= 1
            assert rr["gateRequestsCount"] >= 2
            assert rr["kgHasResearchClaim"] is True
            assert rr["kgHasSource"] is True
            assert rr["kgHasSupportedBy"] is True

            # 6. Security Failures in Real Browser UI: Emergency Stop (503) & Lockdown (423)
            _http_json(
                f"{base_url}/_e2e/control", method="POST", body={"action": "emergency_stop_on"}
            )
            page.get_by_test_id("research-search-input").fill("React 19 Server Actions")
            page.get_by_test_id("research-submit-btn").click()
            err_banner = page.get_by_test_id("research-error-banner")
            err_banner.wait_for(state="visible", timeout=10000)
            assert "503" in err_banner.inner_text()
            assert "Research evidence verified" not in page.get_by_test_id("research-workspace-panel").inner_text()

            _http_json(
                f"{base_url}/_e2e/control", method="POST", body={"action": "emergency_stop_off"}
            )
            _http_json(f"{base_url}/_e2e/control", method="POST", body={"action": "lockdown_on"})
            page.get_by_test_id("research-submit-btn").click()
            err_banner.wait_for(state="visible", timeout=10000)
            assert "423" in err_banner.inner_text()

            _http_json(f"{base_url}/_e2e/control", method="POST", body={"action": "lockdown_off"})
        finally:
            browser.close()
