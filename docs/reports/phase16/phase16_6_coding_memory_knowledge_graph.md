# Phase 16.6 — Coding Memory, Knowledge Graph & Grounded Documentation Integration

**Status / Verdict:** **PASS** (Phase 16.6 coding intelligence scope)  
**Scope Completed:** Coding Knowledge Graph integration, Human-Gated Project Coding Memory, Grounded Documentation & Version Verification, `AutonomousCodingEngineer` & REST gateway wiring, and Regression Verification.  
**Stopped Before:** Phase 16.7 (not started).

---

## 1. Files Created & Modified

### Created
- [CodingMemoryService.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/CodingMemoryService.ts) — Reuses `GoverningMemoryGate`, `MemoryManager`, `ProjectDecisionStore`, and `KnowledgeGraphCodingBridge` to manage coding conventions, architectural decisions, resolved bugs, and verified solutions with duplicate/conflict detection, unverified-solution rejection, strict `(projectId, ownerId)` isolation, and mandatory explicit human approval (`AWAITING_HUMAN_APPROVAL`).
- [GroundedDocsService.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/GroundedDocsService.ts) — Reuses `DocumentationRetriever`, `ProjectResearchBridge`, `isSsrfSafeUrl`, and `ContentSanitizer` to read `package.json` / `requirements.txt` / `pyproject.toml` dependency versions within workspace bounds, verify doc version compatibility (`EXACT_OR_COMPATIBLE`, `VERSION_MISMATCH`, `UNVERIFIED_VERSION`), flag deprecated APIs with citations, enforce SSRF & prompt-injection rejection/fencing (`<<<UNTRUSTED_WEB_DATA>>>`), and separate `observedFacts`, `inferredConclusions`, and `externalResearch`.
- [phase16_6_coding_memory_knowledge_graph.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase16_6_coding_memory_knowledge_graph.test.ts) — 7 comprehensive unit & integration tests covering KG sync, evidence gating, human-gated memory writes, duplicate/conflict detection, cross-project/cross-owner isolation, doc version matching, SSRF & prompt-injection rejection, restart recovery, HTTP RBAC/redaction, and the 129-tool invariant.
- [phase16_6_coding_memory_knowledge_graph.md](file:///d:/SORA%20AI/Sora%20AI/docs/reports/phase16/phase16_6_coding_memory_knowledge_graph.md) — This report.

### Modified
- [KnowledgeGraphCodingBridge.ts](file:///d:/SORA%20AI/Sora%20AI/backend/knowledge/KnowledgeGraphCodingBridge.ts) — Extended with real AST symbol extraction (`CODE_SYMBOL` + `CONTAINS` + `AFFECTS`) via `ProjectAstIndexer`, `VERIFIED_BY` edges alongside `FIXED_BY`, `DECIDED` / `SUPERSEDES` architectural decision ingestion (`ingestArchitecturalDecision`), strict `queryScopedCodingContext`, and strict rejection of unverified/failed/non-zero execution reports.
- [CodingEngineerTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/CodingEngineerTypes.ts) — Added `ExternalDocInputSpec`, `CodingKnowledgeContextSummary`, scoped request fields (`ownerId`, `projectId`, `externalDocs`, `groundedDocLibraries`, `proposeSolutionMemory`, `issueNodeId`), and result fields (`codingContext`, `kgSyncResult`, `memoryProposal`).
- [AutonomousCodingEngineer.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/AutonomousCodingEngineer.ts) — Integrated scoped memory retrieval, scoped KG context & issue ingestion during diagnosis, grounded docs analysis, and verified-only (`hasVerifiedRunnerEvidence`) KG `FIXED_BY`/`VERIFIED_BY` sync and optional human-gated `verified_solution` proposal on verified completion.
- [index.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/index.ts) — Exported `CodingMemoryService` and `GroundedDocsService`.
- [HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts) — Added authenticated endpoints `GET /api/coding/knowledge`, `POST /api/coding/docs/ground`, and `POST /api/coding/memory/propose` with RBAC, Emergency Stop/Lockdown checks, workspace containment, and token redaction.

---

## 2. Implemented Capabilities & Security Controls

### 2.1 Coding Knowledge Graph (`KnowledgeGraphCodingBridge`)
- Tracks `PROJECT`, `CODE_FILE`, `CODE_SYMBOL` (populated from `projectAstIndexer.inspectFile`), `ISSUE`, `DECISION`, and relationships `HAS_ISSUE`, `AFFECTS`, `CONTAINS`, `FIXED_BY`, `VERIFIED_BY`, `DECIDED`, and `SUPERSEDES`.
- `ingestVerifiedFix` rejects `UNVERIFIED`, `FAILED`, `TIMEOUT`, `CANCELLED`, `BLOCKED`, `exitCode !== 0`, or reports without passing test/build execution before mutating the graph.
- All KG queries in `queryScopedCodingContext` enforce strict `(ownerId, projectId)` isolation (`includeUnscopedDefault: false`) and sanitize summaries via `outputDataFirewall`.

### 2.2 Governed Project Coding Memory (`CodingMemoryService`)
- Never writes directly to canonical memory (`MemoryStore`); every proposal routes through `GoverningMemoryGate.requestWrite` (`always_ask` -> `AWAITING_HUMAN_APPROVAL`).
- `assertVerifiedEvidenceForCodingMemory` enforces `UNVERIFIED_SOLUTION_FORBIDDEN` whenever `verified_solution` or `resolved_bug` proposals lack passing executed verification evidence.
- `detectDuplicatesAndConflicts` detects exact duplicates, key/text similarity, and opposing directives / mutually exclusive choices (e.g., `Vitest` vs `Jest`) before queuing for human review.
- `proposeArchitecturalDecision` stores unconfirmed proposals (`confirmed: false`) in `ProjectDecisionStore` alongside `GoverningMemoryGate` requests; only `confirmArchitecturalDecision({ humanConfirmed: true })` marks them confirmed and writes `DECIDED` / `AFFECTS` edges into KG.

### 2.3 Grounded Documentation Intelligence (`GroundedDocsService`)
- Reads project dependency versions from workspace manifests (`package.json`, `requirements.txt`, `pyproject.toml`) strictly inside `workspaceRoot`.
- Validates every external URL with `isSsrfSafeUrl` (blocking loopback `127.0.0.1`, metadata `169.254.169.254`, private LAN ranges, restricted TLDs, and non-HTTP schemes).
- Sanitizes and fences external docs with `contentSanitizer.sanitizeWebContent` (`<<<UNTRUSTED_WEB_DATA>>>` + HTML script/iframe stripping); documents triggering prompt-injection scans are quarantined and rejected from claim extraction and citations.
- Separates output into `observedFacts`, `inferredConclusions`, and fenced `externalResearch`, attaching `DocCitation` entries with `versionMatch` and deprecation warnings.

---

## 3. Verification Evidence

### Build & Static Analysis
| Check | Command | Outcome | Notes |
| :--- | :--- | :--- | :--- |
| TypeScript | `npx tsc --noEmit` | **PASS** (exit 0) | 0 type errors across repository |
| Production Build | `npm run build` | **PASS** (exit 0) | Built `dist/index.html`, `dist/assets/*`, `dist/server.cjs` (17.0 MB) |
| Live Tools Invariant | `phase16_6` test 7 | **PASS** | `LIVE_TOOLS[0].functionDeclarations` verified: **129 unique tools** |

### Vitest & Pytest Results
| Suite / Batch | Outcome | Passed / Total | Key Coverage |
| :--- | :--- | :--- | :--- |
| `tests/unit/phase16_6_coding_memory_knowledge_graph.test.ts` | **PASS** | 7 / 7 | KG sync, evidence gates, human-gated memory, dedup/conflict, cross-project/owner isolation, docs version matching + SSRF + injection, restart recovery, E2E + HTTP RBAC + 129 tools |
| `tests/integration/phase24_personal_knowledge_graph.test.ts` | **PASS** | 50 / 50 | Full Knowledge Graph regression |
| `tests/unit/phase16_5_engineering_verification.test.ts` | **PASS** | 6 / 6 | Real runners, bounded self-correction, diagnostics |
| `tests/unit/phase16_4_patch_engine_rollback.test.ts` | **PASS** | 6 / 6 | Unified diff, snapshots, rollback |
| `tests/unit/phase16_3_repository_intelligence.test.ts` | **PASS** | 6 / 6 | AST indexing, dependency graph, search |
| `tests/unit/phase16_2_security_hardening.test.ts` | **PASS** | 15 / 15 | Shell security, RBAC, token hardening |
| `tests/integration/phase23_autonomous_coding_engineer.test.ts` | **PASS** | 34 / 34 | AutonomousCodingEngineer workflow |
| `tests/unit/planner.test.ts` | **PASS** | 93 / 93 | TaskPlanner security & workflow |
| `tests/fix/fix07_coding_approval_security.test.ts` | **PASS** | 13 / 13 | Coding approval token enforcement |
| `tests/unit/projects.test.ts` & `tests/unit/projects_dashboard.test.ts` | **PASS** | 24 / 24 | Project subsystem & dashboard |
| `tests/integration/phase12_6_memory_approval_workflow_ui.test.ts` | **PASS** | 10 / 10 | GoverningMemoryGate API & UI flow |
| `tests/integration/phase12_7_durable_memory_approval_queue.test.ts` | **PASS** | 5 / 5 | Encrypted durable memory queue restart recovery |
| `tests/unit/phase10_project_continuity.test.ts` | **1 FAIL** | 89 / 90 | Pre-existing unrelated error-text assertion mismatch at line 4479 (`"Provided checkpoint credential is invalid, unapproved, expired, or mismatched (status: not found)."` vs `"Provided checkpoint credential is invalid or not approved"`) |
| Python Pytest Security & Desktop (`test_fix01`, `test_fix04`, `test_phase16_2`, `test_phase16_3`, `test_desktop_agent_app_resolution` [2 files]) | **PASS** | 33 / 33 | Python execution boundary & filesystem security |

---

## 4. Mocked vs Live Boundaries & Limitations

- **Live Execution & Persistence Tested:** Real TypeScript AST parsing (`ProjectAstIndexer`), real `tsc --noEmit` verification inside isolated temporary workspaces, real encrypted `ApprovalQueueStore` disk persistence, real `ProjectDecisionStore` and `KnowledgeGraphStore` atomic disk save/reload across simulated restart, and real Express HTTP gateway routing (`createHttpApp()`).
- **Test Isolation / Fixtures:** Phase 16.6 tests used an in-memory `IsolatedMemoryStore` subclass (instead of mutating the operator's `memories.json`) and inline `externalDocs` payloads to test semver mismatch, SSRF rejection, and prompt-injection defense deterministically without external WAN network calls.
- **Unmodified Security & Legacy Items:** `LIVE_TOOLS` count (129), Emergency Stop, Lockdown, DLP, RBAC, `.env`, secrets, and Git history remain untouched. Live internet `fetchLive: true` calls via `DocumentationRetriever` still depend on upstream external HTTP availability at runtime and fail gracefully when offline.
