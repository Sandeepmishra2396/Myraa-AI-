# Phase 15.1 — Autonomous Knowledge Research Architecture Audit

**Audit Date:** 2026-12-11  
**Audit Mode:** STRICTLY READ-ONLY — NO CODE IMPLEMENTATION OR MODIFICATION  
**Deliverable Path:** `docs/reports/phase15/phase15_1_autonomous_research_architecture_audit.md`  
**Final Verdict:** **PARTIAL**

---

## 1. Executive Summary

MYRAA already possesses an extensive, multi-layered foundation for web search, SSRF-guarded URL fetching, HTML/Markdown/PDF parsing, epistemic claim verification, contradiction detection, duplicate/syndication clustering, DLP/prompt-injection defense, a 4-tier cryptographically governed memory persistence pipeline, Knowledge Graph bridges, and 129 unique `LIVE_TOOLS` declarations.

**No new database, new approval gate, new vector store, or new Knowledge Graph is required.** The canonical pipeline (`GoverningMemoryGate` → `ApprovedMemoryPersistenceAdapter` → `MemoryStore` (`data/memories.json`) → `MemoryVectorIndex` → `KnowledgeGraphCoordinator` → `AdaptiveContextRetriever`) already supports `knowledgeType: "research_knowledge"`, `epistemicOrigin: "externally_verified"`, `sourceProvenance`, `MemoryQualityValidator` provenance checks, and `RESEARCH_CLAIM` graph mapping.

However, **direct source-code inspection reveals that MYRAA's research, browser, document-ingestion, and memory subsystems are fragmented across three disconnected stacks** with significant security, integration, and verification gaps that make the system **PARTIAL** (not yet safe or end-to-end ready for autonomous research-to-memory learning):

1. **Broken Search-to-Source Pipeline (`backend/research/` vs `backend/knowledge/`):** `WebSearchEngine.search()` (`backend/knowledge/WebSearchEngine.ts`) parses DuckDuckGo HTML results and unwraps real destination URLs, whereas `MultiSourceSearchEngine` (`backend/research/MultiSourceSearchEngine.ts`) fetches `https://html.duckduckgo.com/html/?q=` directly as a raw source via `SourceFetcher` without unwrapping or following result links.
2. **Legacy Unprotected Knowledge Paths (`KnowledgeManager` & `ToolOrchestrator`):** `KnowledgeManager.ingestFile()`, `ingestUrl()`, and `readUrl()` (`backend/knowledge/KnowledgeManager.ts`) bypass `GoverningMemoryGate`, `ContentSanitizer`, and DLP screening, writing directly to `VectorStore` (`knowledge_vectors.json`), while Phase 14.6 `DocumentLearningBridge` implements the secure governed path. Similarly, `ToolOrchestrator._handleResearchTool()` (`backend/tools/ToolOrchestrator.ts`) applies `OutputDataFirewall` DLP redaction via `guardedSession`, but does not apply `ContentSanitizer` to returned research objects.
3. **Bypassed Approval & In-Memory Isolation in `KnowledgeProposalPipeline`:** `KnowledgeProposalPipeline` + `ProposalIntegrationGate` (`backend/research/browser/`) operate in RAM only, use string-based `approver` checks without `oneTimeToken`/`GovernanceProof`, and write directly to `KnowledgeNodeStore` rather than `GoverningMemoryGate` + `MemoryStore`.
4. **Unauthenticated Research & Browser REST Endpoints:** All `/api/research/*` and `/api/browser-intelligence/*` routes (`backend/gateway/HttpGateway.ts:9960-10872`) enforce `requireLocalhost` only — missing `requireAuthenticatedClient`, `assertWriteRoleAllowed`, and `assertSystemNotHalted` (Emergency Stop / Lockdown checks). `/api/web-proxy` (`HttpGateway.ts:5294`) lacks both `requireLocalhost` and `requireAuthenticatedClient`.
5. **Domain Spoofing & Browser Extraction Gaps:** `SourceFetcher._classifySource()` and `BrowserContextResearcher._classifyFromUrl()` use `hostname.includes(...)` substring checks instead of exact/suffix checks. `BrowserActionExecutor` decouples Playwright (`desktopBrowser*`) from `sourceFetcher.fetch()`, and `desktop_agent/tools_browser.py` has no DOM extraction tool while allowing `javascript:`, `data:`, and `blob:` schemes in `is_restricted_destination()`.
6. **Missing Autonomous Research-to-Memory Bridge:** There is currently no verified adapter converting `SynthesizedResearchResult` / corroborated `ResearchClaim[]` (from `AdvancedResearchCoordinator`) into governed `EnhancedMemory` proposals (`knowledgeType: "research_knowledge"`) routed through `GoverningMemoryGate` with human approval and anti-poisoning quarantine.

---

## 2. Existing vs Partial vs Missing Feature Matrix

| Capability | Status | Codebase Evidence | Key Gap / Notes |
|---|---|---|---|
| **SSRF-Safe HTTP Fetching & DNS Rebinding Guard** | **EXISTING** | `backend/security/NetworkSecurityManager.ts`, `backend/security/PermissionManager.ts` (`isSsrfSafeUrl`, `safeSsrfFetch`), `desktop_agent/egress_proxy.py` (`DnsPinningProxy`) | `NetworkSecurityManager` checks IPv4/IPv6/CGNAT/metadata/obfuscated IPs, DNS A/AAAA, hop-by-hop redirects, 10MB cap, 30 req/min rate limit. `egress_proxy.py` pins sockets for Playwright. |
| **Live Web Search & Link Unwrapping** | **EXISTING** | `backend/knowledge/WebSearchEngine.ts` (`search`, `parseDuckDuckGoHtml`, `unwrapDuckDuckGoUrl`) | Parses DuckDuckGo HTML, unwraps `uddg=`, validates each URL via `isSsrfSafeUrl`, sets `publishedDate: "unknown/unverified"`. |
| **Multi-Source Research Orchestration** | **PARTIAL** | `backend/research/AdvancedResearchCoordinator.ts`, `MultiSourceSearchEngine.ts`, `ResearchQueryPlanner.ts` | `MultiSourceSearchEngine._generateUrls()` does not use `WebSearchEngine.search()`; fetches raw DuckDuckGo SERP HTML directly and relies on 6 hardcoded `SEARCH_ENDPOINTS`. `_sessions` and `citationManager` are global singletons (concurrency race). |
| **Official Documentation Retrieval** | **EXISTING** | `backend/knowledge/DocumentationRetriever.ts` (`OFFICIAL_DOC_HUBS`, `retrieveDocs`, `fetchDocUrl`) | 11 doc hubs (`react.dev`, `nextjs.org`, `nodejs.org`, `typescriptlang.org`, `docs.python.org`, `vite.dev`, `expressjs.com`, `tailwindcss.com`, `fastapi.tiangolo.com`, `developer.mozilla.org`, `vuejs.org`) with strict `hostname === d \|\| hostname.endsWith("." + d)` verification. |
| **URL Content & Structured Document Parsing** | **EXISTING** | `backend/research/browser/DocumentExtractor.ts`, `backend/knowledge/ContentExtractor.ts`, `PdfExtractor.ts`, `Chunker.ts` | HTML/Markdown/PDF/code extraction, section splitting, tables, code blocks, semver version detection, SHA-256 `contentHash`. `SourceFetcher.fetch()` rejects non-text/JSON (skips PDF). |
| **Browser Automation & Egress Isolation** | **PARTIAL** | `backend/research/browser/BrowserIntelligenceCoordinator.ts`, `BrowserActionExecutor.ts`, `BrowserQueryPlanner.ts`, `BrowserDomExtractor.ts`, `BrowserTabManager.ts`, `desktop_agent/tools_browser.py` | `BrowserQueryPlanner` enforces fail-closed `allowedOrigins`. However, `BrowserActionExecutor` drives Playwright (`desktopBrowser*`) blindly while fetching DOM separately via `sourceFetcher.fetch()`; `tools_browser.py` lacks a DOM/content read tool and permits `javascript:`/`data:`/`blob:`. |
| **Source Credibility & Syndication Detection** | **PARTIAL** | `backend/research/SourceReliabilityEngine.ts`, `DuplicateSourceDetector.ts` | Strong 6-factor scoring + 3-gram shingle deduplication. **Bug:** `SourceFetcher._classifySource()` and `BrowserContextResearcher._classifyFromUrl()` use `hostname.includes(...)` (spoofable). |
| **Claim Extraction, Cross-Check & Contradiction Detection** | **PARTIAL** | `backend/research/ResearchClaimExtractor.ts`, `CrossCheckEngine.ts`, `ContradictionDetector.ts`, `EpistemicVerifier.ts`, `EvidenceNormalizer.ts` | `EpistemicVerifier` enforces anti-echo-chamber rules and grounding checks. However, `ResearchClaimExtractor` uses simple regex sentence cues, sets `evidence === sanitizedClaim`, and drops `source.reliability.publishedAt`. `ContradictionDetector` relies only on positive/negative keyword polarity + Jaccard overlap (`>= 0.30`). |
| **Citations & Non-Fabrication Discipline** | **PARTIAL** | `backend/research/CitationManager.ts`, `backend/knowledge/CitationEngine.ts`, `backend/projects/ContextManager.ts:142` | Two separate citation engines exist. `CitationManager` is a mutable global singleton cleared on every `ResearchSynthesisEngine.synthesize()` call. |
| **Prompt-Injection & DLP Controls** | **PARTIAL** | `backend/security/ContentSanitizer.ts`, `OutputDataFirewall.ts`, `ToolExecutionFirewall.ts`, `backend/research/ResearchSecurityGate.ts`, `backend/knowledge/DocumentLearningBridge.ts` | `DocumentLearningBridge` & `GoverningMemoryGate` enforce fail-closed DLP + injection blocks. Gaps: `KnowledgeManager.ingestFile/ingestUrl/readUrl` skip `ContentSanitizer` & DLP; `ToolExecutionFirewall` only scans string results (not objects); `ToolOrchestrator._handleResearchTool` omits `ContentSanitizer`. |
| **Autonomous Research-to-Memory Bridge** | **MISSING** | `backend/memory/MemoryTypes.ts` (`research_knowledge`, `externally_verified`), `backend/brain/PromptKnowledgeExtractor.ts`, `backend/companion/GoverningMemoryGate.ts` | Schema and retrieval buckets exist (`AdaptiveContextRetriever.ts:881-936`), and `DocumentLearningBridge` handles single files/URLs, but there is **no bridge** turning multi-source verified `SynthesizedResearchResult` / `ResearchClaim[]` into governed `EnhancedMemory` proposals. |
| **Unified Governed Proposal Queue (Research → Memory/KG)** | **PARTIAL** | `backend/companion/GoverningMemoryGate.ts` + `ApprovalQueueStore.ts` (canonical) vs `backend/research/browser/KnowledgeProposalPipeline.ts` + `ProposalIntegrationGate.ts` (isolated) | `KnowledgeProposalPipeline` is RAM-only, lacks `oneTimeToken`/`GovernanceProof`, and writes directly to `KnowledgeNodeStore` bypassing `GoverningMemoryGate` and `MemoryStore`. |
| **Multi-Agent Researcher (`ResearcherAgent`)** | **MISSING** (Stub) | `backend/multiagent/agents/ResearcherAgent.ts` | Returns hardcoded canned strings for `auth`, `build`, `weather`, and a generic fallback; not connected to `KnowledgeManager` or `AdvancedResearchCoordinator`. |
| **Autonomous Background Research Loop / Refresh** | **MISSING** | `backend/companion/TaskScheduler.ts`, `KnowledgeManager.checkFreshness()` | `checkFreshness()` only reports age/status (`fresh`/`recent`/`stale`). No scheduled/triggered re-verification or contradiction-driven refresh proposal flow exists. |
| **Research UI → Memory Approval Integration** | **PARTIAL** | `frontend/components/ResearchWorkspace.tsx`, `frontend/components/memory/KnowledgeLearningPanel.tsx`, `MemoryApprovalDashboard.tsx` | `ResearchWorkspace` calls `/api/research/*` (with hardcoded initial demo state & silent fake fallback on error) and saves bookmarks only to `localStorage` (`myraa_saved_research`). No "Propose to Memory" action to `GoverningMemoryGate`. |
| **129 `LIVE_TOOLS` & Security Pipeline Preservation** | **EXISTING** | `backend/ai/GeminiSessionFactory.ts:817-3272`, `backend/tools/ToolOrchestrator.ts` | Verified **129 declarations, 129 unique** (including 6 `RESEARCH_TOOLS`). Must remain unchanged in count/names. |

---

## 3. Detailed Subsystem Findings & Reusable Modules (Source-Code Evidence)

### 3.1 Browser, Research, Web Search & URL-Fetching Modules

| File Path | Role & Symbols | Reusability | Observed Behavior & Gaps |
|---|---|---|---|
| `backend/knowledge/WebSearchEngine.ts` | `WebSearchEngine.search()`, `parseDuckDuckGoHtml()`, `unwrapDuckDuckGoUrl()` | **Reuse AS-IS** | Fetches `html.duckduckgo.com/html/?q=` via `safeSsrfFetch`, parses `result__a` / `result__url` / `result__snippet`, unwraps `uddg=`, validates every result URL with `isSsrfSafeUrl`, sets `publishedDate: "unknown/unverified"`, caps at `MAX_SEARCH_RESULTS` (10). |
| `backend/knowledge/DocumentationRetriever.ts` | `OFFICIAL_DOC_HUBS`, `findHub()`, `retrieveDocs()`, `fetchDocUrl()` | **Reuse AS-IS** | Constrains `site:` search to 11 official doc domains, verifies exact/subdomain match (`hostname === d \|\| hostname.endsWith("." + d)`), fetches via `safeSsrfFetch` with `FETCH_TIMEOUT_MS`. |
| `backend/research/AdvancedResearchCoordinator.ts` | `query()`, `epistemicQuery()`, `compare()`, `fromBrowserContext()` | **Reuse w/ Fixes** | Orchestrates QueryPlan → Search → Normalize → ClaimExtract → CrossCheck → Contradiction → EpistemicVerify → Synthesis. **Gaps:** In-memory `_sessions` Map (unbounded/non-persistent); `epistemicQuery` bounded refinement (`refinePlan`) calls `multiSourceSearchEngine.search`; `compare()` ignores `req.specificFiles` and runs `this.query` on a text prompt containing `sanitizedUrl` rather than fetching `documentationUrl` directly. |
| `backend/research/MultiSourceSearchEngine.ts` | `MultiSourceSearchEngine.search()`, `_generateUrls()` | **Needs Refactor** | `_generateUrls()` prioritizes 6 static `SEARCH_ENDPOINTS` (`ai.google.dev`, `developers.google.com`, `developer.mozilla.org`, `typescriptlang.org`, `react.dev`, `vitejs.dev`) and then feeds `https://html.duckduckgo.com/html/?q=...` directly to `sourceFetcher.fetch()`. It **never unwraps SERP links** via `WebSearchEngine.search()`. |
| `backend/research/SourceFetcher.ts` | `SourceFetcher.fetch()`, `_extractPublishedDate()`, `_extractCanonicalUrl()`, `_classifySource()` | **Needs Security Fix** | Enforces `researchSecurityGate.validateUrl()`, `safeSsrfFetch`, 10s timeout, 500KB cap, text/json filter (no PDF), metadata date/canonical extraction, `researchSecurityGate.sanitizeWebContent()`. **Critical Bug (lines 207-269):** `_classifySource()` uses `h.includes("ai.google.dev")`, `h.includes("github.com")`, etc. (domain spoofing via `ai.google.dev.attacker.com`). |
| `backend/research/ResearchQueryPlanner.ts` | `plan()`, `decompose()`, `refinePlan()` | **Reuse w/ Extension** | Local deterministic planning across 5 regex `QUERY_TEMPLATES` and bounded `refinePlan()` (`maxIterations = 3`). Hardcodes `searchDomains` (`ai.google.dev`, `developers.google.com`, `github.com`, `stackoverflow.com`, `developer.mozilla.org`). |
| `backend/research/BrowserContextResearcher.ts` | `processPageContext()`, `_classifyFromUrl()` | **Needs Security Fix** | Validates URL via `researchSecurityGate`, sanitizes page content, extracts claims. Same `h.includes(...)` domain classification bug at lines 121-132. |
| `backend/research/ProjectResearchBridge.ts` | `buildContext()`, `findFiles()`, `readFile()` | **Reuse AS-IS** | Enforces `isPathWithinWorkspace()`, skips `node_modules`/`.git`/`dist`, caps at 20 files and 50KB/file. |
| `backend/research/DocumentationComparator.ts` | `compare()`, `formatReport()` | **Reuse (Limited)** | Matches authoritative claims (`sourceAuthority >= 0.80`, `confidence >= 0.60`) against local code files by simple lowercase token overlap (`matchRatio > 0.5`). |
| `backend/research/browser/BrowserIntelligenceCoordinator.ts` | `executeTask()`, `compareDocuments()`, `extractDocument()`, `_handoffToResearchPipeline()` | **Reuse w/ Fixes** | Enforces `emergencyStopCoordinator` and `securityPolicyEngine.getMode() === "LOCKDOWN"`, supports pause/resume/cancel/progress. **Gap (lines 628-632):** `_handoffToResearchPipeline()` calls `advancedResearchCoordinator.epistemicQuery({ question: goal })` independently instead of feeding `result.extractedPages` directly into the epistemic synthesis. |
| `backend/research/browser/BrowserQueryPlanner.ts` | `normalizeOrigin()`, `isHostnameAllowedByOrigin()`, `isTargetAllowedByOrigins()`, `plan()` | **Reuse AS-IS** | Strong fail-closed origin allowlist validation preventing deceptive suffix attacks (`example.com.evil.org`) and running `researchSecurityGate.validateUrl()` on all candidate URLs. |
| `backend/research/browser/BrowserActionExecutor.ts` | `executeStep()`, `_handleNavigate()`, `_handleSearch()`, `_validateOriginAndSsrf()` | **Partial / Fix Gap** | `_validateOriginAndSsrf()` properly enforces `isTargetAllowedByOrigins()` + `researchSecurityGate.validateUrl()`. **Gaps:** `_handleNavigate()` invokes `callDesktopAgent("desktopBrowserOpen")` AND separately calls `sourceFetcher.fetch()` (Playwright DOM is never read back); `_handleSearch()` hardcodes `https://www.google.com/search?q=...`. |
| `backend/research/browser/BrowserDomExtractor.ts` | `BrowserDomExtractor.extract()` | **Reuse AS-IS** | Runs `contentSanitizer.scanForPromptInjection`, extracts headings, HTML tables, links, visible text, and simplified interactive a11y tree. |
| `backend/research/browser/BrowserTabManager.ts` | `createTab()`, `switchTab()`, `closeTab()`, `goBack()`, `goForward()` | **Reuse AS-IS** | Bounded 10-tab history state manager (`MAX_OPEN_TABS = 10`). |
| `backend/study/StudyResearchEngine.ts` | `researchStudyTopic()`, `discoverStudyVideos()` | **Reuse AS-IS** | Uses `knowledgeManager.researchWeb()`, scans titles/snippets via `contentSanitizer.scanForPromptInjection()`, fences output in `<<<UNTRUSTED_STUDY_RESEARCH>>>`. |
| `backend/multiagent/agents/ResearcherAgent.ts` | `research()` | **Stub (Replace/Wire)** | Hardcoded keyword responses (`auth`, `build`, `weather`); never performs real search or retrieval. |
| `desktop_agent/tools_browser.py` & `egress_proxy.py` | Playwright Chromium + `DnsPinningProxy` | **Reuse Proxy / Fix Tool** | `egress_proxy.py` provides true socket-level IP pinning and AF_UNSPEC DNS validation for Chromium. **Gaps in `tools_browser.py`:** `is_restricted_destination()` (line 80) returns `False` (safe) for `javascript:`, `data:`, `blob:` schemes; no DOM extraction tool is registered (`desktopBrowserGetContent` absent). |
| `desktop_agent/tools_search.py` | `searchWeb`, `searchYouTube`, `searchGoogle`, `searchGitHub` | **Reuse AS-IS** | Launches URLs in user's default browser via `tools_websites.open_url`. |
| `frontend/components/ResearchWorkspace.tsx` | Aurora Research UI | **Reuse w/ Hardening** | Calls `/api/research/epistemic-query`, `/api/research/query`, `/api/research/claims`, `/api/research/session`, `/api/research/reset`. **Gaps:** Initializes React state with hardcoded demo data (lines 88-232); falls back silently to fake "Evidence verified" status on network/auth failure (lines 412-426); omits auth headers; saves bookmarks only in `localStorage` (`myraa_saved_research`) with no proposal-to-memory flow. |

---

### 3.2 `KnowledgeManager`, `DocumentExtractor`, and `KnowledgeProposalPipeline`

#### A. `KnowledgeManager` (`backend/knowledge/KnowledgeManager.ts`) & `DocumentLearningBridge` (`backend/knowledge/DocumentLearningBridge.ts`)
- **Dual-Path Divergence:**
  - **Legacy Phase 4 methods (`ingestFile`, `ingestUrl`, `readUrl`):**
    - `ingestFile()` (lines 277-372) and `ingestUrl()` (lines 377-418) extract text via `PdfExtractor` / `ContentExtractor`, chunk via `Chunker`, embed via `EmbeddingEngine`, and call `this.store.upsertDocument()` (`VectorStore` → `data/knowledge_vectors.json`).
    - **Security & Governance Gap:** These methods **do NOT call `GoverningMemoryGate`**, **do NOT scan for prompt injection (`ContentSanitizer`)**, and **do NOT perform DLP secret rejection (`isDlpClean` / `OutputDataFirewall`)**. Furthermore, `assertAllowedPath()` (lines 604-633) permits `Desktop`, `Documents`, `Downloads`, and `Pictures` in addition to `workspaceRoot`.
    - `readUrl()` (lines 215-268) validates SSRF via `isSsrfSafeUrl` + `safeSsrfFetch`, extracts PDF/HTML, and returns raw extracted text without `ContentSanitizer` or DLP screening.
  - **Phase 14.6 Governed Bridge (`DocumentLearningBridge`):**
    - Exposed via `KnowledgeManager.ingestFileToLearningProposals()` (lines 550-570), `ingestUrlToLearningProposals()` (lines 575-594), and `HttpGateway` routes `POST /api/knowledge/learn/{file,document,url}` (lines 2143-2201).
    - Enforces: authenticated actor & role check (`READ_ONLY_ROLES`), `emergencyStopCoordinator.isActive()`, `securityPolicyEngine.getMode() === "LOCKDOWN"`, `isPathWithinWorkspace()` (no outside-workspace user folders), blocked binary extensions + magic-byte checks (`MZ`, `ELF`, `PK`, `%PDF-`, NUL bytes), fail-closed DLP (`isDlpClean` + `OutputDataFirewall` + Gemini key regex), fail-closed prompt-injection & delimiter-spoofing check (`ContentSanitizer` + `EMBEDDED_DELIMITER_RE`), SSRF guard (`isSsrfSafeUrl` + `safeSsrfFetch`), section chunking, and routes strictly into `PromptKnowledgeExtractor` → `MemoryQualityValidator` → `GoverningMemoryGate` (or RAM-only `SessionContextManager` when `temporaryOnly: true`).
    - **Gap for Autonomous Research:** `DocumentLearningBridge` was built for explicit user-triggered single-document ingestion (`sourceChannel: "document_ingestion"`), using `PromptKnowledgeExtractor`'s clause-level extraction (`TRIGGER_PREFIX_STRIP_RE` / `SUBSTANTIVE_CLAUSE_VERB_RE` or LLM), NOT multi-source research synthesis (`CrossCheckEngine` + `ContradictionDetector` + `EpistemicVerifier` + `DuplicateSourceDetector`).

#### B. `DocumentExtractor` (`backend/research/browser/DocumentExtractor.ts`)
- **Capabilities:** Reusable **AS-IS**. Enforces `MAX_EXTRACT_BYTES` (25MB) and `MAX_TEXT_LENGTH` (100k chars), runs `contentSanitizer.scanForPromptInjection()` upfront, auto-detects HTML vs Markdown vs plain text, extracts hierarchical headings (`h1..h3` / `#..###`), `DocumentSection[]`, `ExtractedCodeBlock[]` (up to 60), `ExtractedTableData[]` (up to 25), and detects version metadata (`meta`, title, URL path, header snippet).
- **Already Reused By:** `DocumentLearningBridge._buildSectionChunks()` (line 345) for Markdown and URL documents, and `BrowserIntelligenceCoordinator.extractDocument()` / `compareDocuments()`.

#### C. `KnowledgeProposalPipeline` (`backend/research/browser/KnowledgeProposalPipeline.ts`) & Stage 5 Siblings
- **Architecture:** Implements a 10-stage lifecycle (`DISCOVER` → `EXTRACT` → `VERIFY` → `PROPOSE` → `CRITIC REVIEW` → `SECURITY REVIEW` → `EVALUATE` → `APPROVE` → `INTEGRATE` → `REGRESSION VERIFY`) across:
  - `KnowledgeProposalPipeline.ts`
  - `ProposalCriticReviewer.ts` (rejects `HYPOTHESIS`, flags `<0.65` `INFERENCE`, flags unresolved contradictions, checks syndicated copies and missing provenance/excerpts, audits skill triggers/timeouts)
  - `ProposalSecurityReviewer.ts` (scans `FORBIDDEN_OVERRIDE_KEYS`, `PROMPT_INJECTION_PATTERNS`, `DESTRUCTIVE_COMMAND_PATTERNS`, `SSRF_TARGET_PATTERNS`, non-sandboxed/root skills)
  - `ProposalEvaluator.ts` (computes `regressionRisk` and `evalScore`)
  - `ProposalIntegrationGate.ts` (in-memory `_proposals` Map and `_integratedSkills` Map)
- **Critical Gaps Preventing Direct Reuse as Approval Gate:**
  1. **RAM-Only State:** `ProposalIntegrationGate._proposals` is an in-memory `Map` — proposals vanish on server restart (unlike `GoverningMemoryGate` + `ApprovalQueueStore` encrypted persistence `memory_approval_queue.enc`).
  2. **Weak Approval Boundary:** `ProposalIntegrationGate.approveProposal()` (lines 115-170) only checks string substrings on `options.approver` (`ai`, `assistant`, `myraa`, `self`, `agent`, `system`). It has **NO `oneTimeToken`**, **NO SHA-256 `payloadHash` binding**, **NO `GovernanceProof` HMAC**, **NO step-up authentication**, and **NO `MemoryApprovalDashboard` UI**.
  3. **Bypasses Canonical Memory Store:** `integrateProposal()` writes directly to `KnowledgeNodeStore.addNode()` (which itself is in-memory until `KnowledgeGraphStore.persist()` is called — and `ProposalIntegrationGate` never calls `persist()`) or `_integratedSkills`, completely bypassing `GoverningMemoryGate` → `ApprovedMemoryPersistenceAdapter` → `MemoryStore` (`data/memories.json`).
  4. **Duplicate Review Logic:** `ProposalCriticReviewer` / `ProposalSecurityReviewer` are valuable deterministic pre-screens that can be **reused as pre-proposal filters**, while final human approval and persistence **must** flow through `GoverningMemoryGate`.

---

### 3.3 Source Credibility, Citation, Fact Verification & Epistemic Capabilities

- **`SourceReliabilityEngine` (`backend/research/SourceReliabilityEngine.ts`):**
  - Composite score: `sourceAuthority * 0.35 + recency * 0.20 + specificity * 0.15 + (directEvidence ? 0.15 : 0) + corroboration * 0.10 + (versionMatch ? 0.05 : 0)`, penalized by `(0.5 + 0.5 * independence)` if `isDuplicateOrSyndicated` or `independence < 0.6`.
  - **Gap:** `SourceFetcher.fetch()` does not pass `projectVersion`, `sourceVersion`, `queryKeywords`, or `content` to `sourceReliabilityEngine.score()` (lines 107-113), so `versionMatch` is always `false` and `relevance` defaults to `0.85` during initial fetch!
- **`DuplicateSourceDetector` (`backend/research/DuplicateSourceDetector.ts`):**
  - Reusable **AS-IS**. Compares canonical URLs, normalized URLs, non-generic titles, and 3-word shingle Jaccard similarity (with `stripWebBoilerplate`) to collapse syndicated copies into one cluster and drop duplicate `independence` to `0.20`.
- **`CrossCheckEngine` (`backend/research/CrossCheckEngine.ts`):**
  - Compares claims across distinct `sourceId`s and distinct domains (skipping identical canonical URLs and `isDuplicateOrSyndicated` sources), increments corroboration for Jaccard `tokenSimilarity >= 0.50`, boosts `confidence` up to `+0.15`, and deduplicates at `>= 0.75`.
  - **Limitation:** Pure lexical Jaccard similarity misses semantic paraphrases and numeric/entity mismatches.
- **`ContradictionDetector` (`backend/research/ContradictionDetector.ts`):**
  - Compares cross-source claim pairs with `jaccardSimilarity >= 0.30` and opposite polarity (`isPositiveClaim` vs `isNegativeClaim`), resolving via `VERSION_DEPENDENT` → `SOURCE_AUTHORITY_RESOLVED` (`authDiff > 0.25`) → `RECENCY_RESOLVED` (`recencyDiff > 0.20`) → `UNRESOLVED`.
  - **Limitation:** Mutates `claim.contradicts` in-place; relies strictly on English negation regexes (misses numeric contradictions like "timeout is 10s" vs "timeout is 30s" or non-negated semantic conflicts).
- **`EpistemicVerifier` (`backend/research/EpistemicVerifier.ts`):**
  - Classifies `FACT` / `INFERENCE` / `HYPOTHESIS` / `VERIFIED_CONCLUSION`.
  - Enforces strong invariants: `FORUM` / `UNKNOWN` sources and hedged language default to `HYPOTHESIS`; unresolved `HIGH`/`CRITICAL` contradictions block `VERIFIED_CONCLUSION`; `_isEvidenceGrounded()` verifies overlap between `claim.claim` and `claim.evidence`; Rule A requires official doc/API/GitHub + `composite >= 0.80` + `FACT`, while Rule B requires `supportingDomains.size >= 2` + `composite >= 0.70` + `isIndependentDomain`.
- **`ResearchClaimExtractor` (`backend/research/ResearchClaimExtractor.ts`) & `EvidenceNormalizer` (`backend/research/EvidenceNormalizer.ts`):**
  - **Gaps:**
    1. `EvidenceNormalizer.extractRelevantPortion()` cuts a single 3,000-character window (`maxLength = 3000`) out of a 50KB source, potentially discarding claims in other sections.
    2. `ResearchClaimExtractor` filters sentences only by `CLAIM_SIGNAL_PATTERNS` (`should`, `must`, `support`, `deprecated`, etc.) — missing declarative factual/architectural statements without those trigger words.
    3. `ResearchClaimExtractor` sets `evidence: sanitizedClaim` (line 88, making `claim === evidence`, so `_isEvidenceGrounded` always passes vacuously) and hardcodes `publishedAt: undefined` (line 96), discarding `source.reliability.publishedAt` already extracted by `SourceFetcher`.
- **`CitationManager` (`backend/research/CitationManager.ts`) vs `CitationEngine` (`backend/knowledge/CitationEngine.ts`):**
  - `CitationManager` is a global singleton whose map is wiped (`citationManager.reset()`) inside `ResearchSynthesisEngine.synthesize()` (line 47), creating a race condition under concurrent research requests and making `GET /api/research/citations` return only the last session's citations.

---

### 3.4 SSRF, DLP, Prompt-Injection, Authentication & Security Controls

#### Reusable Security Controls
- **`NetworkSecurityManager` (`backend/security/NetworkSecurityManager.ts`) & `PermissionManager` (`backend/security/PermissionManager.ts`):** Centralized SSRF engine blocking loopback, RFC1918, link-local (`169.254.*`, `fe80::/10`), cloud metadata (`169.254.169.254`, `metadata.google.internal`), CGNAT (`100.64.0.0/10`), ULA IPv6 (`fc00::/7`), obfuscated dword/hex/octal IPs, intranet suffixes, and 19 dangerous DB/admin ports (`BLOCKED_PORTS`). Validates multi-address DNS (`all: true`), hop-by-hop redirects (`maxRedirects = 5`), 10s timeouts, 10MB body limit, and 30 req/min/domain rate limiting.
- **`desktop_agent/egress_proxy.py`:** Loopback forward proxy with `AF_UNSPEC` multi-record DNS checks and outbound socket IP pinning (zero DNS rebinding window for Chromium).
- **`ContentSanitizer` (`backend/security/ContentSanitizer.ts`):** Detects/defangs 5 injection categories (`OVERRIDE`, `EXTRACTION`, `BYPASS`, `TOOL_INJECTION`, `EXFILTRATION`) and provides tamper-resistant delimiters (`<<<UNTRUSTED_WEB_DATA>>>`, `<<<UNTRUSTED_DOCUMENT_DATA>>>`, etc.).
- **`OutputDataFirewall` (`backend/security/OutputDataFirewall.ts`):** Deep recursive DLP redaction for `SecretManager` secrets, Gemini keys (`AIza...`), MYRAA/Sora tokens, Bearer/JWTs, OpenAI/GitHub/AWS keys, PEM private keys, `password=`/`token=` strings, and URL credentials.
- **`SecurityPolicyEngine` (`backend/security/SecurityPolicyEngine.ts`) & `SecurityRiskEngine` (`backend/security/SecurityRiskEngine.ts`):** Deterministic 4-tier tool risk classification (`researchWeb`, `readUrl`, `ingestKnowledge`, `desktopBrowser*`, `saveCustomMemory` are `MEDIUM_RISK_TOOLS`), `LOCKDOWN` allowlist, single-use confirmation tokens.

#### Verified Security Gaps in Current Codebase

| ID | Severity | Location | Finding & Impact |
|---|---|---|---|
| **SEC-RES-01** | **CRITICAL** | `backend/gateway/HttpGateway.ts:9960-10872` | **Missing Auth, Role & Halt Guards on `/api/research/*` and `/api/browser-intelligence/*`:** All routes use `requireLocalhost` ONLY. None invoke `requireAuthenticatedClient`, `assertWriteRoleAllowed`, or `assertSystemNotHalted` (Emergency Stop / Lockdown). Any local process or localhost SSR/CSRF caller can trigger expensive research queries, drive browser automation, or call `/api/browser-intelligence/proposals/:id/{approve,integrate,rollback}` without authentication or step-up verification. |
| **SEC-RES-02** | **HIGH** | `backend/gateway/HttpGateway.ts:5294-5460` | **`/api/web-proxy` Unauthenticated & Unbounded HTML Injection:** `/api/web-proxy` has neither `requireLocalhost` nor `requireAuthenticatedClient`, embeds raw `targetUrl` into `<base href="${targetUrl}" />` (line 5436) without HTML attribute escaping, and strips `Set-Cookie` but still relays arbitrary remote HTML. |
| **SEC-RES-03** | **HIGH** | `backend/knowledge/KnowledgeManager.ts:215-418`, `backend/tools/ToolOrchestrator.ts:1865-1965`, `backend/security/ToolExecutionFirewall.ts:125-132` | **Unsanitized External Content Entering VectorStore & Live LLM Context:** `KnowledgeManager.ingestFile()`, `ingestUrl()`, and `readUrl()` skip `ContentSanitizer` and DLP checks (`isDlpClean` / `OutputDataFirewall`), allowing poisoned web/document text into `knowledge_vectors.json` and `StepExecutor`. `ToolOrchestrator._handleResearchTool()` only runs `OutputDataFirewall` (via `guardedSession`) and never runs `ContentSanitizer` on `researchWeb`/`fetchOfficialDocs`/`readUrl`/`queryKnowledgeBase` responses. `ToolExecutionFirewall` only runs `scanForPromptInjection` when `typeof sanitized === "string"`, missing object/array tool outputs. |
| **SEC-RES-04** | **HIGH** | `backend/research/browser/ProposalIntegrationGate.ts:115-319`, `backend/knowledge/KnowledgeGraphResearchBridge.ts:45-160` | **Governance Bypass & Non-Durable Proposal Queue:** `ProposalIntegrationGate` relies on string-matching `options.approver` without `oneTimeToken` / `GovernanceProof` / `ApprovalQueueStore`, and `KnowledgeGraphResearchBridge.ingestResearchClaim()` writes directly to `KnowledgeNodeStore` without `GoverningMemoryGate` approval or `EmergencyStopCoordinator` check. |
| **SEC-RES-05** | **MEDIUM** | `backend/research/SourceFetcher.ts:207-269`, `backend/research/BrowserContextResearcher.ts:117-137` | **Domain Spoofing in Source Credibility Classification:** `_classifySource` and `_classifyFromUrl` use `hostname.includes("ai.google.dev")`, `h.includes("github.com")`, etc. A domain like `ai.google.dev.attacker.example` receives `OFFICIAL_DOCUMENTATION` authority (`0.95`). Should reuse `isHostnameAllowedByOrigin` (`BrowserQueryPlanner.ts:47`). |
| **SEC-RES-06** | **MEDIUM** | `desktop_agent/tools_browser.py:80, 215-219` | **Unsafe Browser Schemes Allowed:** `is_restricted_destination()` exempts `javascript:`, `data:`, `blob:`, and `about:` schemes, and `_normalize_url()` preserves `javascript:`/`data:`. |
| **SEC-RES-07** | **LOW** | `backend/security/NetworkSecurityManager.ts` (`fetchGuarded`) | **Node Fetch DNS TOCTOU:** `isSsrfSafeUrl()` resolves DNS via `dns.promises.lookup`, then `fetch()` resolves DNS independently (unlike `egress_proxy.py`, which pins the TCP socket to the validated literal IP). |

---

### 3.5 Memory, Knowledge Graph, Brain Retrieval & `LIVE_TOOLS` Architecture

1. **Canonical 4-Tier Governed Memory Pipeline (Reusable AS-IS):**
   - **Tier 1:** `SessionContextManager` (`backend/companion/SessionContextManager.ts`) — RAM-only session turns + `addTemporaryLearning()` TTL notes.
   - **Tier 2:** `GoverningMemoryGate` (`backend/companion/GoverningMemoryGate.ts`) + `ApprovalQueueStore` (`backend/companion/ApprovalQueueStore.ts`) — `always_ask` default, `oneTimeToken` + SHA-256 `payloadHash`, sensitive-category step-up auth (`identity`, `credentials`, `behavior`, `command_pattern`), AI self-approval rejection, Emergency Stop / Lockdown fail-closed checks, AES-256-GCM encrypted queue (`memory_approval_queue.enc`), `GovernanceProof` HMAC minting, and Phase 14.4 `_prepareOperatorEdit()` field allowlist.
   - **Tier 3:** `ApprovedMemoryPersistenceAdapter` (`backend/memory/ApprovedMemoryPersistenceAdapter.ts`) + `MemoryPersistenceContext` — verifies `GovernanceProof`, enforces single-use & in-flight proof locks, serializes commits via `_commitQueue`, creates Phase 14.5 `MemoryVersionSnapshot`s (`MemoryVersioning.ts`), updates `MemoryVectorIndex`, triggers `KnowledgeGraphCoordinator`, and calls `invalidateInstructionsCache()`.
   - **Tier 4:** `MemoryStore` (`backend/memory/MemoryStore.ts`) — AES-256-GCM encrypted `data/memories.json`.

2. **Schema & Retrieval Readiness for Research Knowledge:**
   - `MemoryTypes.ts` (`backend/memory/MemoryTypes.ts:79-250`) already defines:
     - `KnowledgeCategory`: includes `"research_knowledge"` (line 87), mapped to canonical category `"fact"` in `PromptKnowledgeExtractor.mapKnowledgeTypeToCanonicalCategory()` (line 197).
     - `EpistemicOrigin`: includes `"externally_verified"` (line 181).
     - `MemorySourceProvenance`: `{ sourceType, reference, evidence, extractedAt, epistemicOrigin, contentHash }`.
     - `MemoryVerificationStatus`: `"unverified" | "user_confirmed" | "tool_verified" | "test_verified" | "contradicted"`.
   - `MemoryQualityValidator.ts` (`backend/memory/MemoryQualityValidator.ts:54-66`) already allows `KNOWN_PROVENANCE_SOURCE_TYPES` `"research_source"` and `"external_verified"`, and blocks DLP secrets & prompt injection across `text`, `key`, `summary`, `confidenceBasis`, `tags`, and `structuredAttributes`.
   - `AdaptiveContextRetriever.ts` (`backend/companion/AdaptiveContextRetriever.ts:881-936`) already routes `research_knowledge` memories into a dedicated `=== RELEVANT RESEARCH KNOWLEDGE ===` prompt bucket, wrapped inside two-pass DLP/injection-hardened `<<<UNTRUSTED_ADAPTIVE_CONTEXT>>>` fencing.
   - `KnowledgeGraphMemoryBridge.ts` (`backend/knowledge/KnowledgeGraphMemoryBridge.ts:125`) already maps `m.knowledgeType === "research_knowledge"` to `RESEARCH_CLAIM` KG nodes upon approved memory commit!

3. **`LIVE_TOOLS` Verification (`backend/ai/GeminiSessionFactory.ts`):**
   - Verified lines 817–3272 contain **129 function declarations (129 unique)**, including:
     - `RESEARCH_TOOLS` (6): `researchWeb`, `fetchOfficialDocs`, `readUrl`, `ingestKnowledge`, `queryKnowledgeBase`, `checkFreshness`
     - Study/Doc tools: `extractDocumentContent`, `loadStudyDocument`, `researchStudyTopic`
     - Memory tool: `saveCustomMemory`
     - Browser tools: 7 holographic (`browserOpen`, `browserSearch`, `browserClick`, `browserMediaControl`, `browserScroll`, `browserType`, `browserGoBack`, `browserTabAction` — 8 browser/media declarations) + 11 desktop Playwright (`desktopBrowser*`) + 4 OS search (`searchWeb`, `searchYouTube`, `searchGoogle`, `searchGitHub`).
   - All Phase 15.2+ work can operate behind existing `LIVE_TOOLS`, `ToolOrchestrator`, `StepExecutor`, and authenticated REST APIs without adding any new `LIVE_TOOLS` entry.

---

## 4. Secure Research-to-Memory Data Flow (Target Integration Architecture)

To preserve MYRAA's 4-tier security model with **no new database, no new approval gate, and no new Knowledge Graph**, autonomous research must flow strictly as follows:

```mermaid
flowchart TD
    Trigger["User Prompt / Explicit Research Request / Scheduled Freshness Check"] --> AuthGate["Auth, Role, Rate-Limit, Emergency Stop & Lockdown Gate"]
    AuthGate --> Planner["ResearchQueryPlanner + BrowserQueryPlanner (AllowedOrigins)"]
    Planner --> Search["WebSearchEngine (DuckDuckGo Unwrap) + DocumentationRetriever + Playwright/SourceFetcher"]
    Search --> NetSec["NetworkSecurityManager (SSRF + DNS Rebinding) + DnsPinningProxy"]
    NetSec --> Sanitize["ContentSanitizer (UNTRUSTED_WEB_DATA) + OutputDataFirewall (DLP) + DocumentExtractor"]
    Sanitize --> Verify["SourceReliabilityEngine + DuplicateSourceDetector + CrossCheckEngine + ContradictionDetector + EpistemicVerifier"]
    Verify -->|"UNTRUSTED / UNVERIFIED / CONTRADICTED"| Quarantine["Quarantined in Session Research Report (NEVER proposed to persistent memory)"]
    Verify -->|"VERIFIED_CONCLUSION or CORROBORATED FACT (No unresolved HIGH/CRITICAL contradiction)"| Bridge["New ResearchMemoryBridge (Deterministic Candidate Builder)"]
    Bridge -->|"knowledgeType='research_knowledge', epistemicOrigin='externally_verified', sourceProvenance + contentHash"| Quality["MemoryQualityValidator + MemoryDeduplicator (Semantic & Conflict Check)"]
    Quality -->|"Temporary session scope?"| TempRAM["SessionContextManager (RAM-only TTL)"]
    Quality -->|"Persistent candidate"| Gate["GoverningMemoryGate (Tier 2: always_ask + ApprovalQueueStore)"]
    Gate -->|"Human Approval in MemoryApprovalDashboard (oneTimeToken + payloadHash)"| Adapter["ApprovedMemoryPersistenceAdapter (Tier 3: GovernanceProof + AsyncLocalStorage)"]
    Adapter --> Store["MemoryStore (Tier 4: data/memories.json) + MemoryVectorIndex + KnowledgeGraphCoordinator (RESEARCH_CLAIM)"]
    Store --> Retriever["AdaptiveContextRetriever (=== RELEVANT RESEARCH KNOWLEDGE ===)"]
```

### Mandatory Anti-Poisoning & Security Rules for Research-to-Memory
1. **Never Auto-Persist:** Zero web/browser/research claim may enter `MemoryStore`, `MemoryVectorIndex`, or `KnowledgeGraphStore` without explicit human operator approval via `GoverningMemoryGate`.
2. **Epistemic Eligibility Floor:** Only claims with `verificationStatus === "VERIFIED_CONCLUSION"` or `"CORROBORATED"` (with `confidence >= 0.70`, zero unresolved `HIGH`/`CRITICAL` contradictions, and `injectionDetected === false`) may generate persistent memory proposals. `HYPOTHESIS` and `UNKNOWN`/`FORUM` single-source claims stay ephemeral in the research report.
3. **Strict Epistemic Metadata:** Proposals must carry `knowledgeType: "research_knowledge"`, `category: "fact"`, `source: "imported"`, `verificationStatus: "tool_verified"` (never `"user_confirmed"`), `sourceProvenance.epistemicOrigin: "externally_verified"`, `sourceProvenance.sourceType: "research_source"`, `sourceProvenance.reference: <canonical/source URL>`, `sourceProvenance.contentHash`, and `MemoryScope` (`owner` or validated `project`).
4. **Two-Pass Sanitization Before Proposal:** Raw web/document text must pass `ContentSanitizer.scanForPromptInjection()`, `EMBEDDED_DELIMITER_RE` check, `isDlpClean()`, and `OutputDataFirewall.sanitizeResult()` **before** claim extraction and again inside `GoverningMemoryGate`.
5. **Deprecation of Unchecked Direct Paths:** `KnowledgeManager.ingestUrl()` / `ingestFile()` and `KnowledgeProposalPipeline.integrateProposal()` must not silently write unapproved external web facts into persistent memory or KG.

---

## 5. Recommended Implementation Phases (15.2 Onward)

### Phase 15.2 — Research Security, Auth & Search/Fetcher Hardening
**Scope:** Close all P0/P1 security and search-correctness gaps in existing research modules without changing `LIVE_TOOLS` count (129).
- Add `requireAuthenticatedClient`, `assertWriteRoleAllowed`, and `assertSystemNotHalted` to `/api/research/*` and `/api/browser-intelligence/*` routes (`backend/gateway/HttpGateway.ts`), plus `requireLocalhost` + `requireAuthenticatedClient` + HTML attribute escaping on `/api/web-proxy`.
- Fix domain-spoofing vulnerability in `SourceFetcher._classifySource()` and `BrowserContextResearcher._classifyFromUrl()` by reusing exact/dot-suffix host matching (`isHostnameAllowedByOrigin`).
- Fix `MultiSourceSearchEngine` to invoke `WebSearchEngine.search()` to unwrap actual result URLs (instead of scraping raw DuckDuckGo HTML pages) and support `DocumentationRetriever` hubs.
- Enforce `ContentSanitizer` + `OutputDataFirewall` inside `KnowledgeManager.readUrl()` / `ingestFile()` / `ingestUrl()`, `ToolOrchestrator._handleResearchTool()`, and recursively on object/array results in `ToolExecutionFirewall`.
- Block `javascript:`, `data:`, `blob:` in `desktop_agent/tools_browser.py` (`is_restricted_destination` & `_normalize_url`).
- Replace global mutable `CitationManager` resets with per-session scoped citation registries inside `AdvancedResearchCoordinator` / `ResearchSynthesisEngine`.

### Phase 15.3 — Browser DOM Extraction, Claim Extraction & Verification Accuracy
**Scope:** Connect real browser extraction to epistemic verification and fix extraction fidelity gaps.
- Add a read-only `desktop_agent` Playwright DOM/visible-text extraction helper (used internally by `BrowserActionExecutor` without adding new `LIVE_TOOLS` entries) so authenticated/JS-rendered pages match what Chromium actually sees, validated through `BrowserDomExtractor` and `ResearchSecurityGate`.
- Wire `BrowserIntelligenceCoordinator._handoffToResearchPipeline()` to pass `result.extractedPages` directly into `AdvancedResearchCoordinator` synthesis rather than re-running an ungrounded `epistemicQuery` from scratch.
- Fix `ResearchClaimExtractor` to preserve `source.reliability.publishedAt`, separate `claim` summary from verbatim `evidence` quote, extract multi-window sections via `DocumentExtractor` (instead of truncating to a single 3KB window in `EvidenceNormalizer`), and pass `projectVersion` / `queryKeywords` to `SourceReliabilityEngine.score()`.
- Wire `ResearcherAgent` (`backend/multiagent/agents/ResearcherAgent.ts`) to `AdvancedResearchCoordinator` / `KnowledgeManager` (replacing hardcoded static strings while preserving read-only `AgentResult` contract).

### Phase 15.4 — Governed Research-to-Memory Bridge (`ResearchMemoryBridge`)
**Scope:** Connect verified research outputs safely to the canonical 4-tier memory pipeline (reusing `GoverningMemoryGate` + `ApprovedMemoryPersistenceAdapter` + `MemoryStore`).
- Create `ResearchMemoryBridge` (`backend/research/ResearchMemoryBridge.ts`) that transforms `SynthesizedResearchResult` / eligible `ResearchClaim[]` (and optional `BrowserPageContext`) into atomic `EnhancedMemory` candidates with `knowledgeType: "research_knowledge"`, `epistemicOrigin: "externally_verified"`, `sourceProvenance` (URL, `publishedAt`, `fetchedAt`, `contentHash`, `reliability`), and project/owner scope.
- Enforce anti-poisoning rules: reject `HYPOTHESIS`, `CONTRADICTED`, `INSUFFICIENT_EVIDENCE`, and `injectionDetected` sources; map existing contradictions via `MemoryDeduplicator.findSimilarSemantic()`.
- Route candidates through `MemoryQualityValidator` → `GoverningMemoryGate.requestWrite()` (`status: "pending_approval"`). Never bypass `GoverningMemoryGate`.
- Redirect or bridge `KnowledgeProposalPipeline` (`KNOWLEDGE` proposals) and `KnowledgeManager.ingestUrl` (when learning mode is requested) onto `GoverningMemoryGate`, deprecating unapproved direct KG/VectorStore mutations for untrusted web content.
- Add authenticated endpoint `POST /api/research/propose-memory` (with spoofed-trust rejection matching `/api/brain/learn` & `/api/knowledge/learn/*`).

### Phase 15.5 — Knowledge Graph, Contradiction Lifecycle & Brain Retrieval Integration
**Scope:** Complete end-to-end persistence, freshness re-verification, and scoped retrieval.
- Ensure approved `research_knowledge` commits via `ApprovedMemoryPersistenceAdapter` sync cleanly to `KnowledgeGraphMemoryBridge` (`RESEARCH_CLAIM` + `SOURCE` nodes + `SUPPORTED_BY` / `CONTRADICTS` edges) and persist via `KnowledgeGraphStore`, eliminating unapproved `KnowledgeGraphResearchBridge` direct writes.
- Connect `KnowledgeManager.checkFreshness()` + `MemoryFreshnessEngine` so stale `research_knowledge` memories (`> 30` days or contradicted) surface re-verification candidates (read-only background check via `TaskScheduler` proposing `UPDATE` / `MARK_CONTRADICTED` through `GoverningMemoryGate` — never silent overwrite).
- Verify `AdaptiveContextRetriever` ranks and injects approved `research_knowledge` in `=== RELEVANT RESEARCH KNOWLEDGE ===` with strict owner/project isolation and version/freshness indicators.

### Phase 15.6 — ResearchWorkspace UI & End-to-End Acceptance
**Scope:** Unify UI research, approvals, and verification.
- Remove hardcoded demo state and silent fake-success fallback in `frontend/components/ResearchWorkspace.tsx`; pass authenticated headers (`getAuthHeaders`) and render real error/rate-limit/blocked states.
- Replace local-only `localStorage` claim persistence with a **"Propose to Governed Memory"** workflow calling `POST /api/research/propose-memory` (HTTP `202` pending approval) and linking directly to `MemoryApprovalDashboard` (`KnowledgeLearningPanel` pattern).
- Run full unit, integration, security/penetration, and live browser acceptance suites (verifying 129 unique `LIVE_TOOLS` preserved).

---

## 6. Tests & Acceptance Criteria by Phase

| Phase | Required Automated Tests | Acceptance Criteria |
|---|---|---|
| **15.2** | • Unit tests for `HttpGateway` auth/RBAC/EmergencyStop on `/api/research/*`, `/api/browser-intelligence/*`, `/api/web-proxy`<br>• Unit tests for `_classifySource` domain-spoofing rejection (`ai.google.dev.evil.com` → `UNKNOWN`)<br>• Unit tests for `MultiSourceSearchEngine` using mocked `WebSearchEngine` unwrapped URLs<br>• Unit tests for `ToolExecutionFirewall` recursive object prompt-injection scan & `KnowledgeManager.readUrl` sanitization<br>• Pytest for `tools_browser.py` blocking `javascript:`, `data:`, `blob:` | • 0 unauthenticated `/api/research/*` or `/api/browser-intelligence/*` endpoints.<br>• Spoofed official subdomains never receive official authority score.<br>• `MultiSourceSearchEngine` fetches unwrapped destination URLs rather than raw DuckDuckGo SERP HTML.<br>• Concurrent `advancedResearchCoordinator.query()` calls isolate citations per `sessionId`.<br>• `LIVE_TOOLS` count remains **129 unique**. |
| **15.3** | • Integration tests for `BrowserActionExecutor` Playwright DOM capture → `BrowserDomExtractor` → `BrowserIntelligenceCoordinator._handoffToResearchPipeline`<br>• Unit tests for `ResearchClaimExtractor` preserving `publishedAt`, distinct `evidence` excerpt, and multi-section extraction<br>• Unit tests for `ResearcherAgent` delegating to real research coordinator | • Extracted browser pages appear directly in synthesized claims/citations.<br>• `ResearchClaim.publishedAt` matches source metadata when present; `evidence` is not identical dummy copy when context differs.<br>• `ResearcherAgent` returns real sourced findings rather than hardcoded strings. |
| **15.4** | • Unit & security tests for `ResearchMemoryBridge`: rejects `HYPOTHESIS` / `CONTRADICTED` / `injectionDetected` / DLP-dirty claims<br>• Governance tests: verifies HTTP `202` `pending_approval`, zero writes to `memories.json` before operator approval + `oneTimeToken`<br>• Semantic dedup/conflict test when research contradicts existing canonical memory<br>• Spoofed-trust field rejection test on `POST /api/research/propose-memory` | • Zero unapproved external claims enter `MemoryStore`, `MemoryVectorIndex`, or `KnowledgeGraphStore`.<br>• Approved research memories persist with `knowledgeType: "research_knowledge"`, `epistemicOrigin: "externally_verified"`, `verificationStatus: "tool_verified"`, and valid `sourceProvenance`. |
| **15.5** | • Integration test: approved `research_knowledge` commit triggers `KnowledgeGraphMemoryBridge` (`RESEARCH_CLAIM` + `SOURCE`) and `AdaptiveContextRetriever` retrieval under strict `projectId`/`ownerId` isolation<br>• Freshness test: stale research memory triggers read-only re-check and proposes `UPDATE` through `GoverningMemoryGate` without silent overwrite | • Approved research knowledge is retrievable in `=== RELEVANT RESEARCH KNOWLEDGE ===` only within authorized scope.<br>• Cross-project / cross-owner leakage = 0.<br>• Background freshness checks never auto-mutate canonical memory. |
| **15.6** | • Frontend Vitest + Playwright browser acceptance tests for `ResearchWorkspace.tsx` + `MemoryApprovalDashboard.tsx`<br>• Regression test verifying `LIVE_TOOLS` = 129 unique and `npm test` / `pytest` full suite pass | • No mock/demo claims shown as live research results on load or error.<br>• End-to-end flow: Query → Verified Claims → Propose to Memory (202) → Operator Approve → Persisted & Retrieved in Brain. |

---

## 7. Final Readiness Verdict

**Verdict: PARTIAL**

**Justification:** MYRAA already contains a strong majority of the underlying security primitives (`NetworkSecurityManager`, `DnsPinningProxy`, `ContentSanitizer`, `OutputDataFirewall`), epistemic verification engines (`SourceReliabilityEngine`, `DuplicateSourceDetector`, `CrossCheckEngine`, `ContradictionDetector`, `EpistemicVerifier`), document extractors (`DocumentExtractor`, `DocumentLearningBridge`), and canonical 4-tier memory governance (`GoverningMemoryGate` → `ApprovedMemoryPersistenceAdapter` → `MemoryStore` → `AdaptiveContextRetriever` → `KnowledgeGraphCoordinator`). However, because of unauthenticated `/api/research/*` and `/api/browser-intelligence/*` routes, `MultiSourceSearchEngine` not unwrapping search links, domain-spoofing in source classification, bypassed sanitization in legacy `KnowledgeManager` / `ToolOrchestrator._handleResearchTool`, RAM-only `KnowledgeProposalPipeline` bypassing `GoverningMemoryGate`, and the missing `ResearchMemoryBridge` connecting verified research claims to governed `research_knowledge` proposals, the codebase is **not ready** for autonomous research-to-memory execution without completing Phases 15.2–15.6.
