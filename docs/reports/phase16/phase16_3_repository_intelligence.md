# Phase 16.3 — Real Repository Intelligence & AST Indexing

**Date:** 2026-12-11  
**Deliverable Path:** `docs/reports/phase16/phase16_3_repository_intelligence.md`  
**Verdict:** **PASS**

---

## 1. Summary of Phase 16.3 Changes

Phase 16.3 implemented read-only repository intelligence, bounded line-range file reading & content search, real TypeScript and Python AST indexing, symbol/reference/dependency-graph resolution, and live repository architecture & subsystem discovery — while strictly staying within read-only scope (no patch engine, rollback engine, or test-runner execution started), preserving **129 unique `LIVE_TOOLS`**, and keeping all Phase 16.2 security boundaries intact.

### Changed & Added Files

| File | Scope | Key Changes |
|---|---|---|
| [desktop_agent/tools_files.py](file:///d:/SORA%20AI/Sora%20AI/desktop_agent/tools_files.py) | File Reading & Content Search | Added optional `startLine`/`endLine` and `lineNumbers` support plus bounded streaming reads (`MAX_SCAN_BYTES = 5 MB`, `max_chars` clamp `1..40000`) to `read_file` while keeping default raw `result` output backward compatible (`test_fix04` safe). Implemented actual content search (`query`/`content`, `isRegex`, `caseSensitive`, 512 KB per-file cap, 3-line snippets) in `search_files` while excluding `IGNORED_SEARCH_DIRS` (`.git`, `node_modules`, `dist`, `build`, `__pycache__`, etc.), binary files, null-byte files, and `_SECRET_PATH_PATTERNS` (`.env`, `.env.*`, `secrets.json`, `credentials.json`, SSH/cloud keys) and preserving `_ensure_safe()` workspace containment. |
| [backend/ai/GeminiSessionFactory.ts](file:///d:/SORA%20AI/Sora%20AI/backend/ai/GeminiSessionFactory.ts) | Live Tool Schemas | Extended `readFile` with `startLine`, `endLine`, `lineNumbers` and `searchFiles` with `query`, `isRegex`, `caseSensitive` parameters while preserving **129 unique `LIVE_TOOLS`** declarations. |
| [backend/projects/ProjectTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectTypes.ts) | AST & Graph Types | Added `AstSymbolKind`, `AstSymbolInfo`, `AstImportInfo`, `AstExportInfo`, `AstReferenceKind`, `AstReferenceInfo`, `AstDiagnostic`, `IndexedFileAst`, `DependencyGraphResult`, and `WorkspaceCodeIndex`. |
| [backend/projects/ProjectAstIndexer.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectAstIndexer.ts) *(New)* | Real AST & Dependency Indexer | Implemented `ProjectAstIndexer` (`projectAstIndexer` singleton) using the local `typescript` Compiler API (`ts.createSourceFile`, `parseDiagnostics`, node traversal) for `.ts`/`.tsx`/`.js`/`.jsx`/`.mts`/`.cts`/`.mjs`/`.cjs` and Python's standard-library `ast` module invoked cleanly via `execFileSync` with JSON stdin (zero shell). Extracts classes, interfaces, type aliases, enums, functions, methods (with `parentName`), top-level variables, imports (with internal `.ts`/`.tsx`/ESM `.js->.ts`/`index.*` & Python relative/package import resolution), exports (`export`, `export default`, re-exports, `__all__`), call/instantiation/heritage/type/import references, and syntax/type/security/maintainability diagnostics. Builds `dependencies` + reverse `dependents` graphs and runs 3-color DFS circular dependency detection (up to `50` cycles). Maintains project-scoped isolated caches keyed by resolved workspace root with BFS collection (`maxFiles`, `maxDepth`, `maxFileSizeBytes`), secret filtering, `mtimeMs` incremental refresh, and `assertWithinWorkspace` enforcement. |
| [backend/projects/ProjectScanner.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectScanner.ts) | Repository Scanning | Switched directory traversal from DFS to breadth-first search (`queue`) so root config files and all top-level directories (`frontend/`, `backend/`, `desktop_agent/`, `electron/`, `tests/`) are discovered cleanly before deep subtrees hit `maxFiles`. |
| [backend/orchestrator/OrchestratorTypes.ts](file:///d:/SORA%20AI/Sora%20AI/backend/orchestrator/OrchestratorTypes.ts) | Inspection Report Contract | Extended `CodeInspectionReport` with optional `exports`, `dependencies`, `symbols`, and `parseError` fields. |
| [backend/orchestrator/IntentCapabilityOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/orchestrator/IntentCapabilityOrchestrator.ts) | AST-Backed Inspection | Replaced regex-only `inspectCodeFile()` line scanning with `projectAstIndexer.inspectFile()`, preserving extension-based `language` labels for backward compatibility and enforcing workspace/safe-root/secret guards. |
| [backend/projects/ProjectManager.ts](file:///d:/SORA%20AI/Sora%20AI/backend/projects/ProjectManager.ts) | Architecture & AST Queries | Fixed stale `src/backend/*` and `src/components/*` paths in `generateArchitectureMap()` to accurately map `frontend/`, `backend/`, `desktop_agent/`, `electron/`, and `tests/` (with `src/` fallback). Added `getCodeIndex()`, `searchSymbols()`, `findSymbolReferences()`, and `getDependencyGraph()` bounded by `assertWithinWorkspace(..., this.baseWorkspace)` and refreshed AST index during `analyzeProject()`. |
| [backend/coding/ProjectSubsystemDetector.ts](file:///d:/SORA%20AI/Sora%20AI/backend/coding/ProjectSubsystemDetector.ts) | Real Subsystem Discovery | Removed all hardcoded fake paths (`src/auth.ts`, `src/backend/db.ts`, `prisma/schema.prisma`, `src/backend/__tests__/...`); replaced with BFS repository scanning, real `configFiles`/`testFiles`/`architectureLayers` detection, AST dependency enrichment when `targetFile` is supplied, and real workspace file selection bounded to `< 10` files. |
| [backend/tools/ToolOrchestrator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/tools/ToolOrchestrator.ts) | Tool Integration | Enriched `analyzeProject` with bounded `astSummary` (`indexedFiles`, `circularDependenciesCount`) and `searchProjectCode` with `symbolMatches`. |
| [backend/gateway/HttpGateway.ts](file:///d:/SORA%20AI/Sora%20AI/backend/gateway/HttpGateway.ts) | Read-Only AST Endpoints | Added `GET /api/projects/symbols`, `GET /api/projects/references`, and `GET /api/projects/dependencies` behind `requireAuthenticatedClient`, workspace boundary enforcement (`assertWithinWorkspace` returning HTTP `403` on traversal), and `sanitizeError`. |
| [tests/integration/phase23_autonomous_coding_engineer.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase23_autonomous_coding_engineer.test.ts) | Legacy Mock Update | Updated 2 legacy assertions (`line 96`, `line 605`) that previously expected removed fake `"src/auth.ts"` path to verify real discovered auth/security files (`< 10` scoped files). |
| [tests/fix/test_phase16_3_files_and_search.py](file:///d:/SORA%20AI/Sora%20AI/tests/fix/test_phase16_3_files_and_search.py) *(New)* | Python File/Search Suite | Added 4 tests covering line-range & `lineNumbers` reads, 5,000-line bounded streaming & deep slices, invalid range / secret / traversal rejections, and literal + regex + case-sensitive content search excluding `.git`, `node_modules`, `dist`, `build`, `__pycache__`, binaries, and secrets. |
| [tests/unit/phase16_3_repository_intelligence.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase16_3_repository_intelligence.test.ts) *(New)* | TS AST & Repo Intel Suite | Added 6 comprehensive tests covering TS/JS AST parsing & false-positive avoidance, Python stdlib `ast` parsing + malformed TS/Python recovery, 3-node circular dependency detection + `mtimeMs` refresh + cross-project isolation + traversal/secret protection, `inspectCodeFile()` AST behavior, `ProjectManager.generateArchitectureMap()` + `ProjectSubsystemDetector` real-repo verification, authenticated HTTP endpoints + boundary `403`, and 129 `LIVE_TOOLS` invariant. |

---

## 2. AST, Search & Repository Intelligence Evidence

1. **TypeScript Compiler API Extraction (`ProjectAstIndexer`):**
   - Verified extraction of `interface:UserProfile`, `method:getName`, `type:Role`, `enum:Status`, `class:AuthService`, `method:authenticate` (`parentName: "AuthService"`, `isAsync: true`), and `function:helperCheck`, with resolved import `"./types"` -> `"src/types.ts"`, reverse dependent `"src/types.ts"` <- `"src/service.ts"`, and AST call lookup locating `helperCheck` called inside `AuthService.authenticate`.
   - Verified comments and string literals mentioning `: any` or `eval(1)` do **not** emit false diagnostics, whereas real `SyntaxKind.AnyKeyword` declarations (including local `const x: any = ...`) and empty `catch {}` clauses emit structured AST diagnostics.
2. **Python `ast` Extraction & Recovery:**
   - Verified extraction of `class:Runner`, async `method:execute` (`parentName: "Runner"`), `__all__` exports (`compute_score`), relative import `.helper` -> `pkg/helper.py`, call reference `compute_score` with `callerName: "Runner.execute"`, and graceful per-file `parseError` + syntax diagnostics on malformed `.py` and `.ts` files without halting indexing of valid sibling files.
3. **Architecture Map & Subsystem Discovery on Active MYRAA Workspace:**
   - Verified `ProjectManager.analyzeProject()` discovers real entry points (`backend/server.ts`, `desktop_agent/main.py`, `electron/main.cjs`), real `Frontend` (`frontend/...`) and `Backend` (`backend/...`) layers, and real key components (`backend/gateway/HttpGateway.ts`, `backend/projects/ProjectAstIndexer.ts`) with zero `src/backend/*` references.
   - Verified `ProjectSubsystemDetector.discoverProject()` discovers real workspace security/persistence files existing on disk with zero hardcoded `src/auth.ts` or `src/backend/db.ts`.
4. **Live HTTP Endpoints & Desktop File Search:**
   - Verified `/api/projects/symbols`, `/api/projects/references`, and `/api/projects/dependencies` reject unauthenticated callers (`401`), resolve `ProjectAstIndexer` class/references and `ProjectManager.ts` -> `ProjectAstIndexer.ts` edges (`200`), and reject path traversal (`../../outside.ts` -> `403`).
   - Verified Python `read_file` line slicing on a 5,000-line file (`startLine=4995, endLine=4998`) and `search_files` literal/regex content search excluding `.git`, `node_modules`, `dist`, `build`, `__pycache__`, `.env`, `.env.local`, `secrets.json`, and binaries.

---

## 3. Verification & Exact Test Counts

All commands below were executed **after the final edit** and completed with exit code `0`:

| Verification Check | Command | Result | Exact Counts |
|---|---|---|---|
| **TypeScript Typecheck** | `npx tsc --noEmit` | **PASS** | Exit code `0` (0 errors) |
| **Production Build** | `npm run build` | **PASS** | Exit code `0` (`vite build` 2125 modules -> `dist/assets/*`, `esbuild backend/server.ts` -> `dist/server.cjs` 16.8 MB) |
| **Python Security & File/Search Suites** | `python -m pytest tests\fix\test_fix01_desktop_security.py tests\fix\test_fix04_filesystem_security.py tests\fix\test_phase16_2_shell_security.py tests\fix\test_phase16_3_files_and_search.py tests\python\test_desktop_agent_app_resolution.py -v` | **PASS** | **31 passed, 0 failed** (`test_fix01`: 10, `test_fix04`: 9, `test_phase16_2`: 6, `test_phase16_3`: 4, `test_desktop_agent_app_resolution`: 2) |
| **Vitest Phase 16.3, Security, Projects, Coding & Planner Suites** | `npx vitest run --fileParallelism=false tests/unit/phase16_3_repository_intelligence.test.ts tests/unit/phase16_2_security_hardening.test.ts tests/unit/projects.test.ts tests/unit/projects_dashboard.test.ts tests/unit/planner.test.ts tests/integration/phase23_autonomous_coding_engineer.test.ts tests/integration/coding_and_vscode_window_fix.test.ts tests/integration/code_modification_permission_verification.test.ts tests/integration/intent_capability_orchestrator.test.ts tests/fix/fix04_filesystem_policy.test.ts tests/fix/fix07_coding_approval_security.test.ts` | **PASS** | **11 test files passed, 236 passed, 0 failed** (`phase16_3`: 6, `phase16_2`: 15, `projects`: 21, `projects_dashboard`: 3, `planner`: 93, `phase23`: 34, `coding_and_vscode_window_fix`: 4, `code_modification_permission_verification`: 15, `intent_capability_orchestrator`: 20, `fix04_filesystem_policy`: 12, `fix07_coding_approval_security`: 13) |

---

## 4. Remaining Limitations & Notes

1. **Syntactic AST vs Full Cross-File Type Checking:** TypeScript analysis uses `ts.createSourceFile` (syntactic AST + relative/alias path resolution) rather than spinning up a full `ts.createProgram` type checker across `node_modules`, prioritizing bounded memory and sub-second indexing speed. Type-level semantic inference across generics/overloads and tsconfig `paths` aliases beyond `@/` is out of scope for Phase 16.3.
2. **Index Scale Cap:** `ProjectAstIndexer` enforces bounded defaults (`maxFiles = 600`, `maxDepth = 6`, `maxFileSizeBytes = 512 KB`, `MAX_CYCLE_COUNT = 50`) using breadth-first discovery so large repositories cannot exhaust memory.
3. **Separate Unrelated Suite Observation:** In an earlier broader Vitest run prior to final edits, [tests/unit/phase10_project_continuity.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/phase10_project_continuity.test.ts#L4479) failed 1 legacy assertion expecting `"Provided checkpoint credential is invalid or not approved"`, whereas [backend/security/SecurityPolicyEngine.ts](file:///d:/SORA%20AI/Sora%20AI/backend/security/SecurityPolicyEngine.ts#L941) (untouched in Phase 16.3) returns `"CONFIRMATION_INVALID: Provided checkpoint credential is invalid, unapproved, expired, or mismatched (status: not found)."`. Preserving Phase 16.2 security controls meant leaving `SecurityPolicyEngine.ts` unmodified.
4. **Scope Boundary Respected:** Phase 16.4 capabilities (unified-diff patch engine, atomic file patching/rollback, build/test runner integration) were intentionally **not** implemented.

---

## 5. Final Verdict

**Verdict: PASS**

Phase 16.3 delivered working, tested read-only repository intelligence: bounded line-range `readFile` & content `searchFiles` in Python, real TypeScript Compiler API + Python `ast` indexing, cross-file dependency graphs with circular dependency detection, symbol search & reference lookups, AST-backed `inspectCodeFile()`, accurate `ProjectManager.generateArchitectureMap()` and `ProjectSubsystemDetector` repo discovery, authenticated HTTP AST endpoints, and **0 errors** across TypeScript, production build, 31 Python tests, and 236 Vitest tests across 11 suites while preserving **129 unique `LIVE_TOOLS`** and all security boundaries.
