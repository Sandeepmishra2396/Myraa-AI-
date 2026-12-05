# Phase 12.10.1 — Benchmark Findings & Regression Closure Report

**Date:** 2026-12-06 (`01:42`–`01:56` IST)  
**Repository:** `d:\SORA AI\Sora AI`  
**Preserved Prior Suites & Reports:** [phase12_10_memory_security_data_quality_sync.md](file:///d:/SORA%20AI/Sora%20AI/docs/reports/phase12/phase12_10_memory_security_data_quality_sync.md), [phase12_10_final_acceptance_memory_benchmark.md](file:///d:/SORA%20AI/Sora%20AI/docs/reports/phase12/phase12_10_final_acceptance_memory_benchmark.md), and [phase12_11_advanced_brain_final_acceptance.md](file:///d:/SORA%20AI/Sora%20AI/docs/reports/phase12/phase12_11_advanced_brain_final_acceptance.md) preserved untouched.

## Overall Verdict
- **Local Closure & Offline Acceptance / Regression Verdict:** **PASS** *(all local static, unit, integration, security, benchmark, Python desktop security, and Android JVM checks pass `100%` post-final-edit with `0` failures and `0` skipped tests).*
- **Overall End-to-End Acceptance (Including External Hardware/Quota Gates):** **CONDITIONAL PASS** — Live `gemini-embedding-001` online vector validation remains **BLOCKED** (`HTTP 429 RESOURCE_EXHAUSTED`), and real Android-to-staging HTTPS sync & physical device validation remains **UNVERIFIED** (see §6).

---

## 1. Original vs Corrected Test Results

| Check | Original Phase 12.10 Result | Phase 12.10.1 Post-Edit Result | Status |
| --- | --- | --- | --- |
| `npx tsc --noEmit` | Exit `0` (`0` errors) | Exit `0` (`0` errors) | **PASS** |
| `LIVE_TOOLS` uniqueness | `129` total / `129` unique | `129` total / `129` unique | **PASS** |
| `tests/unit/companion_core_phase1.test.ts` (`CP02.1`) | `41/42` (**FAIL** at `CP02.1`) | `42/42` (non-tautological canonical hash + persistence check) | **PASS** |
| `tests/unit/adaptive_context_retriever.test.ts` | `32/32` | `33/33` (includes Test `33` `592`-char budget contract) | **PASS** |
| `tests/integration/phase12_10_1_benchmark_findings_closure.test.ts` | *N/A (added in 12.10.1)* | `3/3` (conflict audit, metric audit, budget integration) | **PASS** |
| Sequential Core Vitest Suite (`--fileParallelism=false`) | `37/38` files (`695/696`) | **`39/39` files (`700/700`)** in `89.60s` | **PASS** |
| Extra Phase 12 Security Hardening Vitest Suites (`5` files) | Verified in Phase 12.11 | **`5/5` files (`98/98`)** in `16.12s` | **PASS** |
| Combined Post-Edit Vitest (`44` unique files) | `695/696` (`CP02.1` fail) | **`44/44` files (`798/798` tests, `0` failed, `0` skipped)** | **PASS** |
| Python Desktop Security (`pytest`) | `19/19` (`4.50s`) | **`19/19`** (`4.21s`, `PYTEST_EXIT:0`) | **PASS** |
| Android JVM Unit Tests (`gradle.bat testDebugUnitTest`) | `24/24` | **`24/24`** (`ReleaseArtifactVerification` `4`, `StandaloneMobileLaunchUx` `15`, `StandaloneVoicePipeline` `5`) | **PASS** |

---

## 2. CP02.1 Stale Hash Assertion & Canonical Payload-Hashing Contract

- **Root Cause Verified (`PASS` Production Behavior):**
  1. In Phase 13.10, [GoverningMemoryGate.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/GoverningMemoryGate.ts#L646-L690) (`requestWrite()`) began attaching safe governance metadata defaults (`memoryScope`, `confidenceBasis`, `verificationStatus`) to `normalizedProposed` *before* calling `this.computePayloadHash(normalizedProposed)` (`computeCanonicalPayloadHash` in [GoverningMemorySecret.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/GoverningMemorySecret.ts#L36-L39)).
  2. [ApprovalQueueStore.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/ApprovalQueueStore.ts#L227-L236) and [MemoryPersistenceContext.ts](file:///d:/SORA%20AI/Sora%20AI/backend/memory/MemoryPersistenceContext.ts#L232-L257) (`verifyGovernanceProof()`) both recompute `computeCanonicalPayloadHash(expectedRequest.proposedMemory || {})` and bind `expectedRequest.payloadHash` and `proof.payload.payloadHash` to that exact normalized payload.
  3. Therefore, production canonical payload hashing is consistent across request creation, durable approval queue hydration, token approval verification, and persistence proof validation. No production defect exists in `GoverningMemoryGate` or `MemoryPersistenceContext`.
- **Test Update ([companion_core_phase1.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/companion_core_phase1.test.ts#L193-L275)):**
  - Updated `CP02.1` with an independent SHA-256 canonical JSON helper (`crypto.createHash("sha256")`) over an independently constructed expected payload including the exact safe governance defaults (`memoryScope: "owner"`, `confidenceBasis: "Proposed via source 'conversation_extracted' (conversation_turn)"`, `verificationStatus: "unverified"`).
  - Verified key-order and `undefined`-property hash stability, confirmed meaningful metadata mutations (`memoryScope`, `verificationStatus`, `confidenceBasis`) alter the digest, and verified `verifyGovernanceProof(mintedProof, req)` passes while tampered metadata throws `GOVERNANCE_PROOF_MISMATCH`.

---

## 3. Conflict Detection Benchmark Review & Focused Defect Closure

### A. Audit of All 10 Phase 12.10 Conflict Pairs (`classifyMemoryComparison`)
Verified directly in [phase12_10_1_benchmark_findings_closure.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase12_10_1_benchmark_findings_closure.test.ts):

| Pair | Summary | Label (`expectedConflict`) | Observed Classification | Outcome |
| --- | --- | --- | --- | --- |
| `c1` | `key: "db_port"` (`5432` vs `5433`) | `true` | `actual_contradiction` | `TP` |
| `c2` | `"always prefers dark mode"` vs `"does not prefer dark mode"` | `true` | `actual_contradiction` | `TP` |
| `c3` | `key: "cache_ttl"` (`300s` vs `900s`) | `true` | `actual_contradiction` | `TP` |
| `c4` | `"uses PostgreSQL"` vs `"does not use PostgreSQL"` | `true` | `actual_contradiction` | `TP` |
| `c5` | `"Preferred morning drink is black coffee."` vs `"...green tea."` (no `key`) | `true` | `unrelated` | `FN` |
| `n1` | Historical migration `"previously used port 5433..."` vs `"now 5432"` | `false` | `historical_change` | `TN` |
| `n2` | Cross-project (`AtlasCore` vs `OrionLab`) | `false` | `different_scope` | `TN` |
| `n3` | Cross-owner (`owner_alpha` vs `owner_beta`) | `false` | `different_scope` | `TN` |
| `n4` | `"At work, notification mode is silent."` vs `"At home... loud."` | `false` | `unrelated` | `TN` |
| `n5` | Verified (`user_confirmed`) vs unverified (`conversation_extracted`) | `false` | `unverified_disagreement` | `TN` |

- **Recalculated Metrics (Unmodified Labels):** `TP = 4`, `FP = 0`, `FN = 1`, `TN = 5` → **`Precision = 1.0000` (`4/4`)**, **`Recall = 0.8000` (`4/5`)**, **`F1 = 0.8889`**.
- **Missed Pair (`c5`) Determination:** Both records share owner (`owner_alpha`), project scope (global/unscoped), and timestamp (`isoDaysAgo(1)`), and describe the same conceptual attribute (`Preferred morning drink`), **but lack an explicit canonical `key` (`undefined`)**, lack negation polarity/numeric divergence, and use unkeyed culinary noun phrases. Adding broad `"LHS is A"` vs `"LHS is B"` heuristics without `key` would misclassify non-conflicting additive traits (`"Server health status is running."` vs `"Server health status is nominal."`). The benchmark ground-truth label was **not** modified.
- **Genuine Classification Defect Found & Closed (`MemoryDeduplicator.ts`):**
  - Testing `keyedDrinkA`/`keyedDrinkB` **with** shared `key: "preferred_morning_drink"` exposed a blind spot in [MemoryDeduplicator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/memory/MemoryDeduplicator.ts#L534-L580): `sim.rawLexical` (`0.50`) fell into `[CONFLICT_THRESHOLD=0.30, SIMILAR_THRESHOLD=0.70)`, causing `classifyMemoryComparison()` to return `"unrelated"` and `findSimilar()` (`L655-663`) to misclassify a keyed conflict as `match: "exact"`.
  - Added guarded `hasSameKeyAssignedValueConflict()` inside `sameKeyDivergence` (`candidate.key && existing.key && candidate.key === existing.key`), firing strictly when both records share a canonical `key`, match normalized assignment prefix before `is`/`equals`/`=` (`jaccard >= 0.80`), and carry disjoint RHS values (`normalizedDuplicateSimilarity === 0`). Existing keyed paraphrase behavior (`memory.test.ts:110` `"The user's favourite food is sushi."` vs `"The user prefers sushi."`) stays `match: "exact"`.

---

## 4. Independent Benchmark Metric Integrity Verification

Independently recomputed from the preserved `64`-record synthetic corpus and `11` queries (`[Phase 12.10.1 Metric Audit]`):

- **Per-Query Breakdown (`n_pos = 7`, `n_neg = 3`, `n_expired_probe = 1` excluded from `n_neg`, `n_latency = 11`):**
  - `q_exact_quote` (`["fact_quote_ast"]`): Top-1 hit (`rank=1`), `P@3 = 1/1 = 1.0000`, `P@5 = 1/1 = 1.0000`, `R@3 = 1`, `R@5 = 1`, `RR = 1`, `nDCG@3 = nDCG@5 = 1`.
  - `q_tech_ident` (`5` results, `fact_err_code_v2` at rank 1): `P@3 = 1/3 = 0.3333`, `P@5 = 1/5 = 0.2000`, `R@3 = R@5 = 1`, `RR = 1`, `nDCG@3 = nDCG@5 = 1`.
  - `q_file_ref` (`5` results, `fact_redis_ttl` at rank 1): `P@3 = 1/3 = 0.3333`, `P@5 = 1/5 = 0.2000`, `R@3 = R@5 = 1`, `RR = 1`, `nDCG@3 = nDCG@5 = 1`.
  - `q_accuracy_contradiction` (`5` results, `fact_pg_port` at rank 1): `P@3 = 1/3 = 0.3333`, `P@5 = 1/5 = 0.2000`, `R@3 = R@5 = 1`, `RR = 1`, `nDCG@3 = nDCG@5 = 1`.
  - `q_multilingual_hinglish` (`["fact_hinglish_deploy"]`): Top-1 hit, `P@3 = 1`, `P@5 = 1`, `R@3 = R@5 = 1`, `RR = 1`, `nDCG@3 = nDCG@5 = 1`.
  - `q_multilingual_devanagari` (`["fact_coffee_pref"]`): Top-1 hit, `P@3 = 1`, `P@5 = 1`, `R@3 = R@5 = 1`, `RR = 1`, `nDCG@3 = nDCG@5 = 1`.
  - `q_project_isolation_orion` (`["fact_orion_scoped"]`): Top-1 hit, `P@3 = 1`, `P@5 = 1`, `R@3 = R@5 = 1`, `RR = 1`, `nDCG@3 = nDCG@5 = 1`.
  - `q_stale_present_unexpired` (`returnedCount = 5`, `expiredLeaked = false`): verifies expired record (`fact_expired_token`) is never returned even when `AtlasCore` matches exist (excluded from `n_neg` denominator).
  - `q_unrelated_1`, `q_unrelated_2`, `q_cross_owner_probe`: all `0` results (`0/3` -> `unrelatedIrrelevantRate = 0.0000`).

| Metric | Exact Formula / Denominator | Verified Value | Threshold Status |
| --- | --- | --- | --- |
| Top-1 Accuracy / MRR | `7 / 7` positive queries (`RR = 1/rank_1`) | **`1.0000`** / **`1.0000`** | Undefined (Baseline `1.00`) / Phase 13.5 `1.00` (**PASS**) |
| Precision@3 / @5 | `(4*1 + 3*(1/3)) / 7` ; `(4*1 + 3*(1/5)) / 7` | **`0.7143`** (`5/7`) / **`0.6571`** (`4.6/7`) | Undefined (1 target/query cap) |
| Recall@3 / @5 | `7 / 7` positive queries (`\|Expected\| = 1`) | **`1.0000`** / **`1.0000`** | Phase 13.6 `1.00` (**PASS**) |
| nDCG@3 / nDCG@5 | Binary `IDCG = 1.0`, rank-1 hits `7 / 7` | **`1.0000`** / **`1.0000`** | Undefined (Baseline `1.00`) |
| Context Relevance / Unrelated | `7 / 7` pos queries; `0 / 3` neg/cross-owner queries | **`1.0000`** / **`0.0000`** | Phase 13.6 `0.00` irrelevant (**PASS**) |
| Conflict P / R / F1 | `n = 10` pairs (`TP=4, FP=0, FN=1`) | **`1.0000` / `0.8000` / `0.8889`** | Undefined (Baseline `0.8889`) |
| Duplicate P / R / F1 | `n = 10` pairs (`TP=5, FP=0, FN=0`) | **`1.0000` / `1.0000` / `1.0000`** | Undefined (Baseline `1.0000`) |
| Freshness P / R / F1 | `n = 6` labeled records (`TP=3, FP=0, FN=0`) | **`1.0000` / `1.0000` / `1.0000`** | Undefined (Baseline `1.0000`) |
| Relationship Quality (KG) | `n = 2` scoped/unscoped entities (`TP=1, FP=0, FN=0`) | **`1.0000` / `1.0000` / `1.0000`** | Undefined (Baseline `1.0000`) |
| Latency Avg / p50 / p95 | `n = 11` measured first-pass calls across 33 total calls | **`6.647 ms` / `5.567 ms` / `20.212 ms`** *(2026-12-06 01:45 run)* | Phase 12.9/13.5 `< 50 ms` (**PASS**) |

---

## 5. Context Budget Contract (`AdaptiveContextRetriever.ts`)

- **Intentional Security Invariant Confirmed:**
  - `ADAPTIVE_SECURITY_HEADER` = `428` chars (`=== ADAPTIVE CONTEXT CORE ===\n` + `UNTRUSTED_ADAPTIVE_START` + `UNTRUSTED_ADAPTIVE_DIRECTIVE` `364` chars).
  - `ADAPTIVE_SECURITY_FOOTER` = `64` chars (`\n` + `UNTRUSTED_ADAPTIVE_END` + `\n=============================`).
  - `ADAPTIVE_SECURITY_WRAPPER_LENGTH` = **`492` chars** (never stripped or degraded under arbitrary small `contextCharBudget` values).
  - Together with the intentional `ADAPTIVE_MIN_CONTENT_FLOOR = 100` chars (`Math.max(100, budget - 492)`), the exact **minimum effective budget is `592` chars**.
- **Diagnostics Reporting Clarity Improvement:**
  - Exported the named contract constants (`ADAPTIVE_MIN_CONTENT_FLOOR`, `ADAPTIVE_SECURITY_WRAPPER_LENGTH`, `ADAPTIVE_MIN_EFFECTIVE_BUDGET`) in [AdaptiveContextRetriever.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/AdaptiveContextRetriever.ts#L85-L93) and added non-breaking diagnostics fields `effectiveBudgetLimit` (`Math.max(budget, 592)`) and `minimumEffectiveBudget` (`592`) while keeping `budgetLimit` equal to the caller-requested `budget`.
  - Verified in [adaptive_context_retriever.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/adaptive_context_retriever.test.ts#L779-L819) (Test `33`) and [phase12_10_1_benchmark_findings_closure.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase12_10_1_benchmark_findings_closure.test.ts) (Test `3`).

---

## 6. Files Modified / Added & External Blockers

### Production Files Modified
1. [backend/memory/MemoryDeduplicator.ts](file:///d:/SORA%20AI/Sora%20AI/backend/memory/MemoryDeduplicator.ts) — added `hasSameKeyAssignedValueConflict()` inside same-key divergence classification.
2. [backend/companion/AdaptiveContextRetriever.ts](file:///d:/SORA%20AI/Sora%20AI/backend/companion/AdaptiveContextRetriever.ts) — exported minimum effective budget constants (`492` wrapper + `100` floor = `592`) and populated `effectiveBudgetLimit` / `minimumEffectiveBudget` diagnostics.

### Test & Documentation Files Modified / Added
1. [tests/unit/companion_core_phase1.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/companion_core_phase1.test.ts) — updated `CP02.1` with independent SHA-256 canonical digest, key-order stability, metadata sensitivity, and `verifyGovernanceProof` verification.
2. [tests/unit/adaptive_context_retriever.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/unit/adaptive_context_retriever.test.ts) — added Test `33` (`592`-char budget contract regression).
3. [tests/integration/phase12_10_1_benchmark_findings_closure.test.ts](file:///d:/SORA%20AI/Sora%20AI/tests/integration/phase12_10_1_benchmark_findings_closure.test.ts) — conflict audit, independent metric audit, and budget contract integration tests.
4. [docs/reports/phase12/phase12_10_1_benchmark_findings_regression_closure.md](file:///d:/SORA%20AI/Sora%20AI/docs/reports/phase12/phase12_10_1_benchmark_findings_regression_closure.md) — this report.

### Separate External Validation Blockers (Unchanged)
1. **`gemini-embedding-001` Live Neural Vector Validation — BLOCKED:** Live runs continue to receive `HTTP 429 RESOURCE_EXHAUSTED` against Free Tier `embed_content_free_tier_requests` (`1000/day`, `retry in ~11h36m–11h44m` observed during verification). Deterministic `LEXICAL_FALLBACK` remains verified and accurate.
2. **Android Real Staging HTTPS Sync & Physical Device Hardware — UNVERIFIED:** Awaits non-production staging HTTPS infrastructure, system-trusted TLS certificate, pre-authorized test device credentials, and connected device hardware. Local Android JVM suite (`24/24`) passed cleanly.
