# Phase 14.6 — Safe Document Ingestion to Learning Proposals Report

**Date:** 2026-12-10  
**Scope:** Prompt-Based Knowledge Learning — Phase 14.6 (Safe Markdown/TXT/PDF/Code/URL Document Ingestion -> Section Chunking -> Atomic Candidate Extraction -> Provenance Preservation -> Governed Proposals)  
**Overall Phase 14.6 Verdict:** **PASS**  
**Verification Scope:** Offline execution (`GEMINI_API_KEY=""`, `SORA_API_KEY=""`, isolated temp `MYRAA_DATA_DIR` / `APPDATA`). Live external Gemini API calls were not run in this phase. Phase 14.7 (UI/Android cross-surface integration & final acceptance) was not started.

---

## 1. Architecture & Reuse Summary

Building on Phase 14.1–14.5 architecture without adding any new database, vector store, or parallel approval gate:

1. **Reuse of Existing Ingestion, Parsing & Extraction Components:**
   - Reused `KnowledgeManager` (`backend/knowledge/KnowledgeManager.ts`), `DocumentUnderstanding` (`backend/multimodal/DocumentUnderstanding.ts`), `DocumentExtractor` (`backend/research/browser/DocumentExtractor.ts`), `ContentExtractor` (`extractFromMarkdown`, `extractFromCode`, `extractFromHtml`, `hashContent`), `PdfExtractor` (`extractText` with `MAX_DECOMPRESSED_BYTES = 5MB`), and `Chunker` (`chunkDocument`).
   - Created `backend/knowledge/DocumentLearningBridge.ts` bridging document parsing into `backend/brain/PromptKnowledgeExtractor.ts` -> `MemoryQualityValidator.validateExtractedCandidate()` -> `MemoryDeduplicator.findSimilarSemantic()` -> `GoverningMemoryGate.requestWrite()` (`status: "pending_approval"`).
   - Also wired `KnowledgeManager.ingestFileToLearningProposals()` and `KnowledgeManager.ingestUrlToLearningProposals()` cleanly onto `documentLearningBridge`.
2. **Supported Formats & Section/Page Extraction:**
   - **Markdown (`.md`, `.markdown`, `.mdx`):** Parsed via `ContentExtractor.extractFromMarkdown` and structured into heading/section slices via `DocumentExtractor.extract()`.
   - **Plain Text (`.txt`):** Normalized and chunked into sections via `Chunker.chunkDocument()`.
   - **PDF (`.pdf`):** Validated via `%PDF-` magic header check and parsed via `PdfExtractor.extractText(..., MAX_DECOMPRESSED_BYTES)` + `DocumentUnderstanding`, tracking `pageNumber` and `Page N` section titles.
   - **Code (`.ts`, `.tsx`, `.js`, `.jsx`, `.py`, `.go`, `.rs`, `.java`, `.c`, `.cpp`, `.json`, `.yaml`, `.yml`, `.sql`):** Extracted via `ContentExtractor.extractFromCode` + comment/docblock/config extraction and chunked via `Chunker.chunkDocument()`.
   - **Inline Content & Public URLs (`ingestContentToProposals()`, `ingestUrlToProposals()`):** Supports pasted Markdown/TXT/code content and SSRF-checked HTTP/HTTPS URLs (`research_source`).
3. **Pre-Extraction Security Gates (Fail-Closed):**
   - **Workspace Boundary & Path Traversal:** Replaced weak prefix string match in `DocumentUnderstanding.validatePath()` with `isPathWithinWorkspace()` (`path.relative` + `fs.realpathSync` symlink protection) and added NUL-byte / empty path rejection in both `KnowledgeManager` and `DocumentLearningBridge` (`PATH_TRAVERSAL_BLOCKED` / `INVALID_PATH`).
   - **File-Size & Format / Magic-Byte Guards:** Enforces `MAX_FILE_BYTES` (10MB), `MAX_PDF_BYTES` / `MAX_DOC_BYTES` (25MB), `MAX_DECOMPRESSED_BYTES` (5MB); blocks executable/archive extensions (`BLOCKED_BINARY_EXTS`), binary `MZ`/`ELF`/`PK` headers, NUL bytes inside text files (`MALICIOUS_DOCUMENT_BLOCKED`), and fake PDFs lacking `%PDF-` (`INVALID_DOCUMENT_FORMAT`).
   - **SSRF Protection:** Enforces `isSsrfSafeUrl()` and `safeSsrfFetch()` before fetching any external URL (`SSRF_BLOCKED` on `127.0.0.1`, `localhost`, metadata IPs `169.254.169.254`, `file://`, private ranges).
   - **Pre-Extraction DLP & Prompt-Injection Screening:** `_screenWholeDocumentSecurity()` inspects raw document text via `isDlpClean()`, `outputDataFirewall.sanitizeResult()`, Gemini API key pattern matching, `contentSanitizer.scanForPromptInjection()`, and `EMBEDDED_DELIMITER_RE` BEFORE section extraction (`DLP_SECRET_REJECTED` / `PROMPT_INJECTION_BLOCKED`).
4. **Provenance Preservation & Zero Pre-Approval Persistence:**
   - Extended `PromptExtractionRequest` with `DocumentSourceMetadata` (`documentName`, `documentPathOrUrl`, `sourceType: "project_document" | "research_source"`, `fileType`, `documentContentHash`, `sectionTitle`, `sectionIndex`, `pageNumber`).
   - Every candidate preserves `sourceProvenance.reference` (`doc:<path>#section=<heading>#page=<N>` / `url:...`), `sourceProvenance.contentHash`, `sourceProvenance.epistemicOrigin`, and `structuredAttributes.documentProvenance`, alongside validated `ownerId` and `projectId`.
   - Unapproved document ingestion NEVER writes directly to `MemoryStore` (`memories.json`), `MemoryVectorIndex`, `VectorStore`, or `KnowledgeGraphStore`. Post-approval persistence uses `GoverningMemoryGate.approveWrite()` -> `ApprovedMemoryPersistenceAdapter` (with durable queue restart recovery verified).
   - Optional `temporaryOnly: true` routes validated candidates strictly to RAM-only `SessionContextManager.addTemporaryLearning()` without touching `GoverningMemoryGate` or persistent storage.

---

## 2. Files Created and Extended

### Created
- `backend/knowledge/DocumentLearningBridge.ts` — Safe file/content/URL document ingestion bridge (`ingestFileToProposals`, `ingestContentToProposals`, `ingestUrlToProposals`) with path/magic-byte/size/SSRF/DLP/injection checks, section/page/code chunking, provenance attachment, temporary RAM-only option, and `PromptKnowledgeExtractor` -> `GoverningMemoryGate` routing (`MAX_PROPOSALS_PER_DOCUMENT = 20`).
- `tests/unit/phase14_6_document_learning_bridge.test.ts` — 5 unit tests covering Markdown section provenance & post-restart approval persistence (`ApprovalQueueStore`), TXT/PDF (with `pageNumber`)/Code ingestion with zero pre-approval store/VectorStore/KG writes, DLP/prompt-injection/delimiter-spoofing/binary/size/path-traversal/SSRF rejection, temporary RAM-only document learning, read-only/Lockdown/Emergency Stop fail-closed guards, and `129 LIVE_TOOLS`.
- `tests/integration/phase14_6_document_ingestion_integration.test.ts` — 2 HTTP integration tests covering `POST /api/knowledge/learn/file`, `POST /api/knowledge/learn/document` (persistent + `temporaryOnly: true`), `POST /api/knowledge/learn/url` SSRF block (`403`), project isolation (`403`/`404`), `401`/`403` RBAC/spoofing/traversal, `422` DLP/injection, `423` Lockdown, `503` Emergency Stop, and canonical persistence after `approveMemoryProposalWorkflow()`.
- `docs/reports/phase14/phase14_6_safe_document_ingestion.md` — This report.

### Extended
- `backend/multimodal/DocumentUnderstanding.ts` — Hardened `validatePath()` using `isPathWithinWorkspace()` (`path.relative` + `fs.realpathSync` symlink protection).
- `backend/knowledge/KnowledgeManager.ts` — Added null-byte path rejection in `assertAllowedPath()` and added `ingestFileToLearningProposals()` / `ingestUrlToLearningProposals()`.
- `backend/knowledge/index.ts` — Exported `DocumentLearningBridge` / `documentLearningBridge` and `knowledgeManager`.
- `backend/brain/PromptKnowledgeExtractor.ts` — Added `DocumentSourceMetadata`, `PromptExtractionRequest.documentSource`, `PromptExtractionRequest.maxCandidates`, document provenance preservation on `sourceProvenance` & `structuredAttributes.documentProvenance`, and honest `project_observed` / `externally_verified` epistemic origins.
- `backend/gateway/HttpGateway.ts` — Added governed routes `POST /api/knowledge/learn/file`, `POST /api/knowledge/learn/document`, and `POST /api/knowledge/learn/url` (`202 pending_approval`, `200 temporary_stored`, `403` spoofing/SSRF/traversal/project/RBAC, `413` oversized, `422` DLP/injection/binary, `423` Lockdown, `503` Emergency Stop).

---

## 3. Verification Commands & Observed Results

Executed sequentially in an isolated temporary directory (`MYRAA_DATA_DIR`, `APPDATA` set to fresh `$env:TEMP` directory, `GEMINI_API_KEY=""`, `SORA_API_KEY=""`, `--fileParallelism=false`):

```powershell
npx tsc --noEmit
npx vitest run tests/unit/phase14_6_document_learning_bridge.test.ts tests/integration/phase14_6_document_ingestion_integration.test.ts tests/unit/phase14_5_knowledge_versioning_rollback.test.ts tests/integration/phase14_5_versioning_rollback_integration.test.ts tests/unit/phase14_4_governance_proposal_editing.test.ts tests/integration/phase14_4_approval_editing_ui_integration.test.ts tests/unit/phase14_2_learning_intent_scope.test.ts tests/integration/phase14_2_brain_learning_scope_integration.test.ts tests/unit/phase14_3_prompt_knowledge_extractor.test.ts tests/integration/phase14_3_multi_candidate_learning_integration.test.ts tests/unit/knowledge.test.ts tests/integration/multimodal.test.ts tests/unit/companion_core_phase1.test.ts tests/unit/stage10_1_10_2_security_remediation.test.ts tests/unit/memory.test.ts tests/integration/phase12_3_memory_architecture_write_routing.test.ts tests/integration/phase12_6_memory_approval_workflow_ui.test.ts tests/integration/phase12_7_durable_memory_approval_queue.test.ts tests/integration/phase13_1_structured_knowledge_schema.test.ts tests/integration/phase13_2_memory_quality_lifecycle_engine.test.ts tests/integration/phase13_3_lifecycle_durability_freshness_closure.test.ts tests/integration/phase13_4_lifecycle_audit_attribution_crash_recovery.test.ts tests/integration/phase13_7_memory_consolidation_conflict_completion.test.ts tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts tests/integration/phase13_10_governance_metadata_sensitive_merge_closure.test.ts tests/integration/phase13_11_brain_integration_e2e_acceptance.test.ts tests/integration/prompt_injection_and_data_protection.test.ts tests/integration/comprehensive_security_suite.test.ts --fileParallelism=false
```

### Observed Summary
- **TypeScript (`npx tsc --noEmit`):** Exit code `0` (zero errors).
- **Vitest Run:** `Test Files  28 passed (28)` | `Tests  417 passed (417)` | Duration `39.52s` (zero failures, zero skipped assertions).
- **`LIVE_TOOLS` Invariant:** `129` unique declarations verified.

| Test File | Passed / Total |
|---|---|
| `tests/unit/phase14_6_document_learning_bridge.test.ts` | 5 / 5 |
| `tests/integration/phase14_6_document_ingestion_integration.test.ts` | 2 / 2 |
| `tests/unit/phase14_5_knowledge_versioning_rollback.test.ts` | 7 / 7 |
| `tests/integration/phase14_5_versioning_rollback_integration.test.ts` | 4 / 4 |
| `tests/unit/phase14_4_governance_proposal_editing.test.ts` | 10 / 10 |
| `tests/integration/phase14_4_approval_editing_ui_integration.test.ts` | 4 / 4 |
| `tests/unit/phase14_2_learning_intent_scope.test.ts` | 15 / 15 |
| `tests/integration/phase14_2_brain_learning_scope_integration.test.ts` | 3 / 3 |
| `tests/unit/phase14_3_prompt_knowledge_extractor.test.ts` | 5 / 5 |
| `tests/integration/phase14_3_multi_candidate_learning_integration.test.ts` | 3 / 3 |
| `tests/unit/knowledge.test.ts` | 26 / 26 |
| `tests/integration/multimodal.test.ts` | 36 / 36 |
| `tests/unit/companion_core_phase1.test.ts` | 42 / 42 |
| `tests/unit/stage10_1_10_2_security_remediation.test.ts` | 19 / 19 |
| `tests/unit/memory.test.ts` | 65 / 65 |
| `tests/integration/phase12_3_memory_architecture_write_routing.test.ts` | 8 / 8 |
| `tests/integration/phase12_6_memory_approval_workflow_ui.test.ts` | 10 / 10 |
| `tests/integration/phase12_7_durable_memory_approval_queue.test.ts` | 5 / 5 |
| `tests/integration/phase13_1_structured_knowledge_schema.test.ts` | 8 / 8 |
| `tests/integration/phase13_2_memory_quality_lifecycle_engine.test.ts` | 37 / 37 |
| `tests/integration/phase13_3_lifecycle_durability_freshness_closure.test.ts` | 11 / 11 |
| `tests/integration/phase13_4_lifecycle_audit_attribution_crash_recovery.test.ts` | 7 / 7 |
| `tests/integration/phase13_7_memory_consolidation_conflict_completion.test.ts` | 5 / 5 |
| `tests/integration/phase13_9_knowledge_graph_sync_integrity_closure.test.ts` | 5 / 5 |
| `tests/integration/phase13_10_governance_metadata_sensitive_merge_closure.test.ts` | 4 / 4 |
| `tests/integration/phase13_11_brain_integration_e2e_acceptance.test.ts` | 5 / 5 |
| `tests/integration/prompt_injection_and_data_protection.test.ts` | 26 / 26 |
| `tests/integration/comprehensive_security_suite.test.ts` | 40 / 40 |

---

## 4. Next Phase Note

- **Phase 14.7:** Approval dashboard batch/document review wiring, Android synchronization alignment, and end-to-end retrieval acceptance benchmarks remain reserved for Phase 14.7.
