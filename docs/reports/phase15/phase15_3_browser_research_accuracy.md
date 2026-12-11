# Phase 15.3 — Browser DOM Extraction & Research Accuracy

**Date:** 2026-12-11  
**Workspace:** `d:\SORA AI\Sora AI`  
**Audit & Hardening Baseline:**  
- `docs/reports/phase15/phase15_1_autonomous_research_architecture_audit.md`  
- `docs/reports/phase15/phase15_2_research_security_hardening.md`  
**Final Verdict:** **PASS**

---

## 1. Executive Summary

All six Phase 15.3 browser DOM extraction, grounded synthesis handoff, claim/evidence fidelity, multi-section extraction, version/keyword scoring, and `ResearcherAgent` delegation improvements have been implemented and verified while preserving existing security controls and tool invariants:

- **TypeScript compilation:** `npx tsc --noEmit` exited with code `0` (`0` errors) after the final edit.
- **362 tests passed across 16 targeted TS & Python suites (`0` failed, `0` skipped):**
  - 13 Vitest suites (`338` tests passed across two sequential batches): Phase 15.3 (`13`), Phase 15.2 (`14`), Stage 1–4 browser/epistemic/comparison suites (`109`), Phase 8 research (`49`), Research Workspace (`4`), Phase 22 & 23 multi-agent (`65`), Knowledge (`26`), and security suites (`58`).
  - 3 Python `pytest` suites (`24` tests passed via `python -m pytest`): Playwright DOM extraction & FastAPI auth (`6`), Phase 15.2 URL scheme blocking (`8`), and desktop agent security (`10`).
- **Constraints preserved:**
  - **129 unique `LIVE_TOOLS`** preserved in `backend/ai/GeminiSessionFactory.ts` (verified by `phase15_3_browser_research_accuracy.test.ts`, `phase15_2_research_security_hardening.test.ts`, `stage1`, `stage2`, `stage3`, and `stage8`).
  - **62 registered tools in `desktop_agent/registry.py` (`TOOLS`)** preserved without adding a 63rd tool (`test_phase15_3_playwright_dom_extract.py`).
  - No new database, approval gate, or Phase 15.4 Research-to-Memory persistence bridge added.
  - All SSRF, DLP, prompt-injection, RBAC, origin-allowlist, Emergency Stop, and Lockdown controls preserved.

---

## 2. Implemented Changes & Architecture Alignment

### 1. Real Playwright Browser DOM & Visible-Text Extraction
- **`desktop_agent/tools_browser.py`:**
  - Added async `_extract_page_snapshot(page, selector, max_html_chars=250_000, max_text_chars=50_000)` extracting live `page.url`, `await page.title()`, bounded `await page.content()`, and `await page.inner_text("body")` (or selector `outerHTML` / `inner_text`) with fail-closed SSRF and unsafe-scheme checks on live URLs.
  - Exported `extract_active_page_dom()` and `extract_active_page_dom_sync()` without modifying `DESKTOP_TOOL_NAMES` or registering extra `TOOLS`.
  - Updated `desktopBrowserOpen`, `desktopBrowserNavigate`, `desktopBrowserOpenTab`, `desktopBrowserSearch`, `desktopBrowserGoBack`, and `desktopBrowserGoForward` to attach optional `dom` snapshot when `extractDom: true` is passed.
- **`desktop_agent/main.py`:**
  - Added Bearer-authenticated `POST /browser/extract` endpoint (`Depends(verify_agent_token)`) returning the active Playwright DOM/visible-text snapshot cleanly.
- **`backend/tasks/TaskManager.ts`:**
  - Added `extractDesktopBrowserDom(selector?, signal?)` calling `POST ${DESKTOP_AGENT_URL}/browser/extract` with `AbortController` registration (`activeControllers`) and fast offline failure without blocking on process spawn.
- **`backend/research/browser/BrowserDomExtractor.ts`:**
  - Updated `extract(rawHtmlOrText, url, titleHint = "", runtimeVisibleText?)` to combine raw HTML structural parsing with live Playwright `innerText` while scanning raw HTML once and runtime text once cleanly (avoiding duplicate per-field `SecurityMonitor` escalation bursts on a single page).
  - Improved HTML entity decoding in `_stripTags()`.
- **`backend/research/browser/BrowserActionExecutor.ts`:**
  - Passed `extractDom: true` on Playwright navigation/search/open-tab dispatches, preferred inline/endpoint Playwright DOM before falling back to SSRF-safe `sourceFetcher.fetch()`, validated redirected/extracted DOM URLs against `_validateOriginAndSsrf()`, refreshed live DOM on `EXTRACT_DOM` / `EXTRACT_TABLE`, and preserved `context.lastExtracted` fallback cleanly in `_handleWaitFor` and `_executeDynamicSequence` when offline.

### 2. Grounded `extractedPages` Handoff into Synthesis (Zero Ungrounded Searches)
- **`backend/research/AdvancedResearchTypes.ts`:**
  - Added optional `browserContexts?: BrowserPageContext[]`, `disableExternalSearch?: boolean`, and `projectVersion?: string` to `ResearchQueryRequest` and `EpistemicQueryRequest`, plus optional `publishedAt?: string` and `detectedVersion?: string` on `ResearchSource` and `publishedAt?: string` on `BrowserPageContext`.
- **`backend/research/browser/BrowserIntelligenceCoordinator.ts`:**
  - Updated `_handoffToResearchPipeline()` to transform all `result.extractedPages` (including table summaries and headings) into `BrowserPageContext[]` and pass them directly into `advancedResearchCoordinator.epistemicQuery({ question: goal, browserContexts, maxSources, allowRefinement: false, disableExternalSearch: browserContexts.length > 0 })`, eliminating duplicate per-page extraction and ungrounded external DuckDuckGo searches when pages are already extracted.
- **`backend/research/AdvancedResearchCoordinator.ts`:**
  - Processed both `req.browserContext` and `req.browserContexts` (deduplicated by URL), respected `req.disableExternalSearch`, and passed `excludeUrls` into `multiSourceSearchEngine.search()` so external search never duplicates already-extracted URLs.

### 3. `ResearchClaimExtractor` Published Date Preservation & Evidence Separation
- **`backend/research/ResearchClaimExtractor.ts`:**
  - Preserved `publishedAt: source.publishedAt || source.reliability?.publishedAt` and inherited `source.detectedVersion` when a claim sentence lacks an inline version string.
  - Separated concise claim summaries (`_summarizeClaim()`) from verbatim multi-sentence source passages (`_extractVerbatimEvidence()`, pulling surrounding sentence context up to 500 chars directly from `source.sanitizedContent`), ensuring `EpistemicVerifier._isEvidenceGrounded()` validates real grounding instead of `claim === evidence`.
  - Expanded `CLAIM_SIGNAL_PATTERNS` to capture declarative technical specs (`defaults to`, `introduced in`, `removed in`, `enforces`, `limits`, `uses`, `provides`, `enables`, `allows`, `returns`, `throws`).

### 4. Multi-Section Evidence Extraction
- **`backend/research/EvidenceNormalizer.ts`:**
  - Added `extractRelevantSections(text, topic, opts)` leveraging `DocumentExtractor` headings/sections (or sentence-aware non-overlapping partitioning across plain text) to select top-K distinct sections across beginning, middle, and late portions of large documents.
  - Kept small-budget behavior (`maxLength <= 800`) intact in `extractRelevantPortion()` while upgrading larger budgets to combine top non-overlapping sections.
- **`backend/research/AdvancedResearchCoordinator.ts`:**
  - Wired `_extractMultiSectionClaims()` using `evidenceNormalizer.extractRelevantSections()` (`maxSections: 4`, `maxTotalLength: 10_000`) for both fetched web sources and browser contexts.

### 5. `SourceReliabilityEngine` Project Version & Query Keywords Propagation
- **`backend/research/SourceFetcher.ts` & `backend/research/BrowserContextResearcher.ts`:**
  - Detected `sourceVersion` (`_extractSourceVersion()` / title-URL-content regexes), accepted `{ signal, projectVersion, queryKeywords }`, and passed `projectVersion`, `sourceVersion`, `queryKeywords`, and `content` into `sourceReliabilityEngine.score()`.
- **`backend/research/MultiSourceSearchEngine.ts`:**
  - Added `MultiSourceSearchOptions` (`excludeUrls`, `projectVersion`, `queryKeywords`, `signal`) and forwarded version/keyword options to `sourceFetcher.fetch()`.
- **`backend/research/AdvancedResearchCoordinator.ts`:**
  - Extracted stop-word-filtered `queryKeywords` (`_extractQueryKeywords()`), resolved `projectVersion` upfront from `req.projectVersion` or `package.json` dependency matching via `ProjectResearchBridge` (`_resolveProjectVersion()`), and passed both to `browserContextResearcher` and `multiSourceSearchEngine`.

### 6. Real `ResearcherAgent` Delegation (Zero Hardcoded Responses)
- **`backend/multiagent/agents/ResearcherAgent.ts`:**
  - Removed all hardcoded canned replies (`auth`, `build`, `weather`, fallback stubs).
  - Delegated research queries cleanly (read-only, `proposedActions: []`) to local `knowledgeManager.queryKnowledge()`, timeout-bounded `advancedResearchCoordinator.query()`, and `knowledgeManager.researchWeb()` fallback, sanitizing outputs via `ContentSanitizer`, `OutputDataFirewall`, and `MultiAgentContextManager`.
  - Enforced `EmergencyStopCoordinator` fail-closed halt and skipped external network queries during `LOCKDOWN`, returning honest `"LOW"` confidence and `sources: []` when no verified sources exist.

---

## 3. Changed Files Inventory

### Modified Source Files (14)
1. `desktop_agent/tools_browser.py`
2. `desktop_agent/main.py`
3. `backend/tasks/TaskManager.ts`
4. `backend/research/browser/BrowserDomExtractor.ts`
5. `backend/research/browser/BrowserActionExecutor.ts`
6. `backend/research/browser/BrowserIntelligenceCoordinator.ts`
7. `backend/research/AdvancedResearchTypes.ts`
8. `backend/research/EvidenceNormalizer.ts`
9. `backend/research/ResearchClaimExtractor.ts`
10. `backend/research/SourceFetcher.ts`
11. `backend/research/MultiSourceSearchEngine.ts`
12. `backend/research/BrowserContextResearcher.ts`
13. `backend/research/AdvancedResearchCoordinator.ts`
14. `backend/multiagent/agents/ResearcherAgent.ts`

*(Total: 14 source files modified across Python `desktop_agent`, `backend/tasks`, `backend/research`, and `backend/multiagent`.)*

### New & Updated Test Files (3)
1. `tests/unit/phase15_3_browser_research_accuracy.test.ts` *(new — 13 tests covering all 6 Phase 15.3 items + `129` `LIVE_TOOLS` invariant)*
2. `tests/fix/test_phase15_3_playwright_dom_extract.py` *(new — 6 pytest tests covering `_extract_page_snapshot`, SSRF/scheme guard, Bearer auth on `/browser/extract`, `extractDom=True` on `desktopBrowserOpen`, and `62`-tool `TOOLS` preservation)*
3. `tests/integration/phase22_multi_agent_brain.test.ts` *(updated Section 3 `Researcher Delegation` test to mock `advancedResearchCoordinator.query` deterministically now that `ResearcherAgent` delegates rather than returning canned strings)*

---

## 4. Verification Results (Run After Final Edit)

### 4.1 TypeScript Check
- **Command:** `npx tsc --noEmit`
- **Outcome:** Exit code `0` (`0` errors).

### 4.2 Python Pytest Suites (`24 passed, 0 failed`)
- **Command:** `python -m pytest -v tests/fix/test_phase15_3_playwright_dom_extract.py tests/fix/test_phase15_2_browser_schemes.py tests/fix/test_fix01_desktop_security.py`
- **Outcome:** Exit code `0` — **24 passed in 2.01s**:
  - `tests/fix/test_phase15_3_playwright_dom_extract.py` — `6 passed`
  - `tests/fix/test_phase15_2_browser_schemes.py` — `8 passed`
  - `tests/fix/test_fix01_desktop_security.py` — `10 passed`

### 4.3 Vitest Batch 1 — Browser Control, Epistemic Research & Phase 15 Suites (`6 passed, 160 tests passed`)
- **Command:** `npx vitest run --fileParallelism=false tests/unit/phase15_3_browser_research_accuracy.test.ts tests/unit/phase15_2_research_security_hardening.test.ts tests/integration/phase8_advanced_browser_research.test.ts tests/integration/stage1_browser_intelligence_coordinator.test.ts tests/integration/stage2_intelligent_search_epistemic.test.ts tests/integration/stage3_browser_control.test.ts`
- **Outcome:** Exit code `0` — **6 passed (6), 160 tests passed (160), 0 failed, 0 skipped** (`Duration 10.80s`):
  - `tests/integration/stage3_browser_control.test.ts` — `36 passed` (`2135ms`)
  - `tests/unit/phase15_3_browser_research_accuracy.test.ts` — `13 passed` (`127ms`)
  - `tests/integration/stage2_intelligent_search_epistemic.test.ts` — `30 passed` (`3294ms`)
  - `tests/integration/stage1_browser_intelligence_coordinator.test.ts` — `18 passed` (`618ms`)
  - `tests/integration/phase8_advanced_browser_research.test.ts` — `49 passed` (`203ms`)
  - `tests/unit/phase15_2_research_security_hardening.test.ts` — `14 passed` (`200ms`)

### 4.4 Vitest Batch 2 — Comparison, Workspace, Multi-Agent, Knowledge & Security (`7 passed, 178 tests passed`)
- **Command:** `npx vitest run --fileParallelism=false tests/integration/stage4_document_comparison.test.ts tests/unit/research_workspace.test.ts tests/integration/phase22_multi_agent_brain.test.ts tests/integration/phase23_autonomous_coding_engineer.test.ts tests/integration/stage8_security_boundary_audit.test.ts tests/integration/comprehensive_security_suite.test.ts tests/unit/knowledge.test.ts`
- **Outcome:** Exit code `0` — **7 passed (7), 178 tests passed (178), 0 failed, 0 skipped** (`Duration 25.74s`):
  - `tests/unit/research_workspace.test.ts` — `4 passed` (`7715ms`)
  - `tests/integration/comprehensive_security_suite.test.ts` — `40 passed` (`336ms`)
  - `tests/integration/phase23_autonomous_coding_engineer.test.ts` — `34 passed` (`5002ms`)
  - `tests/integration/phase22_multi_agent_brain.test.ts` — `31 passed` (`8171ms`)
  - `tests/integration/stage4_document_comparison.test.ts` — `25 passed` (`187ms`)
  - `tests/integration/stage8_security_boundary_audit.test.ts` — `18 passed` (`78ms`)
  - `tests/unit/knowledge.test.ts` — `26 passed` (`50ms`)

---

## 5. Honest Verdict & Scope Disclosure

**Verdict: PASS**

- All 6 Phase 15.3 objectives are implemented, type-checked cleanly (`npx tsc --noEmit`), and pass all `362` executed tests across `13` Vitest suites and `3` Python `pytest` suites with `0` failures and `0` skips.
- **Verification Scope Disclosure:**
  - Python Playwright snapshot extraction (`tools_browser.py` and `/browser/extract`) was verified with mocked Playwright `Page`/`BrowserContext` objects and FastAPI `TestClient`, and TypeScript integration suites mocked `TaskManager`/`SourceFetcher` at boundaries rather than launching a live Chromium + `uvicorn` server process end-to-end in this run.
  - Non-research/non-security unrelated suites (such as voice/TTS or frontend UI tests) were not executed.
- **Readiness for Phase 15.4:** Grounded extraction, timestamps, multi-section claims, version/keyword scoring, and `ResearcherAgent` delegation are verified cleanly, so **Phase 15.4** (Governed Research-to-Memory Bridge routed through `GoverningMemoryGate`) can begin when requested.
