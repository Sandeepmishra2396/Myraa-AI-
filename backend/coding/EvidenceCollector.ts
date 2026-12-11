/**
 * MYRAA — Phase 23 & Phase 16.5: Autonomous Coding Engineer
 * EvidenceCollector
 *
 * Implements Phase B (Investigate) and Phase D (Root Cause Analysis):
 *   - Grounds investigation strictly in actual disk files, AST diagnostics,
 *     and controlled runner execution outputs (compiler, test, lint, build).
 *   - Distinguishes OBSERVED_FACT vs INFERENCE vs RESEARCH_FINDING.
 *   - Never invents hardcoded code snippets; flags low-evidence issues honestly.
 */

import fs from "fs";
import path from "path";
import { isPathWithinWorkspace } from "../security/PermissionManager.ts";
import { projectAstIndexer } from "../projects/ProjectAstIndexer.ts";
import { failureClassifier } from "../recovery/FailureClassifier.ts";
import type {
  EngineeringRunResult,
  InvestigationEvidence,
  RootCauseAnalysis,
} from "./CodingEngineerTypes.ts";

export interface EvidenceCollectionInput {
  goal: string;
  targetFiles: string[];
  workspaceRoot?: string;
  runnerResults?: EngineeringRunResult[];
  mockCompilerError?: string;
  mockLogOutput?: string;
  mockTestFailure?: string;
  researchFindings?: string[];
}

export class EvidenceCollector {
  /**
   * Collects actual repository, AST, and runner execution evidence and derives
   * an evidence-backed root cause analysis without fabricated snippets.
   */
  public analyzeEvidence(input: EvidenceCollectionInput): RootCauseAnalysis {
    const evidence: InvestigationEvidence[] = [];
    const now = Date.now();
    const rawGoal = input.goal.toLowerCase();
    const root = input.workspaceRoot ? path.resolve(input.workspaceRoot) : path.resolve(process.cwd());
    const affectedFilesSet = new Set<string>(input.targetFiles);

    // ── 1. Collect Real Engineering Runner Outputs (Compiler / Test / Lint / Build) ─
    let hasCompilerFailure = false;
    let hasDependencyFailure = false;
    let hasTestFailure = false;
    let hasLintFailure = false;
    let hasTimeoutFailure = false;

    if (Array.isArray(input.runnerResults) && input.runnerResults.length > 0) {
      let evIdx = 1;
      for (const run of input.runnerResults) {
        if (!run.executed) continue;
        if (run.timedOut) hasTimeoutFailure = true;

        for (const diag of run.diagnostics.slice(0, 15)) {
          if (diag.filePath) {
            affectedFilesSet.add(diag.filePath);
          }
          if (diag.category === "dependency") hasDependencyFailure = true;
          else if (diag.category === "compiler" || diag.category === "build") hasCompilerFailure = true;
          else if (diag.category === "test") hasTestFailure = true;
          else if (diag.category === "lint") hasLintFailure = true;

          const evType: InvestigationEvidence["type"] =
            diag.category === "test"
              ? "TEST_FAILURE"
              : diag.category === "compiler" || diag.category === "build"
                ? "COMPILER_ERROR"
                : "LOG";

          const location = diag.filePath
            ? `${diag.filePath}${diag.line ? `:${diag.line}${diag.column ? `:${diag.column}` : ""}` : ""}`
            : run.runner;

          evidence.push({
            id: `ev_run_${now}_${evIdx++}`,
            type: evType,
            source: location,
            snippet: diag.stackTrace ? `${diag.message}\n${diag.stackTrace}` : diag.message,
            interpretation: `Observed from real '${run.runner}' run (${run.status}, exitCode=${run.exitCode ?? "null"}).`,
            classification: "OBSERVED_FACT",
            timestamp: now,
          });
        }

        if (run.diagnostics.length === 0 && !run.verified) {
          const classified = failureClassifier.classify({
            errorMessage: run.stderr,
            stdout: run.stdout,
            exitCode: run.exitCode ?? 1,
            operation: run.runner,
          });
          if (classified.errorType === "BUILD_ERROR") hasCompilerFailure = true;
          if (classified.errorType === "TEST_FAILURE") hasTestFailure = true;
          if (classified.errorType === "LINT_ERROR") hasLintFailure = true;
          if (classified.errorType === "DEPENDENCY_ERROR") hasDependencyFailure = true;

          evidence.push({
            id: `ev_run_raw_${now}_${evIdx++}`,
            type: run.runner === "tsc" || run.runner === "build" ? "COMPILER_ERROR" : "TEST_FAILURE",
            source: run.runner,
            snippet: (run.stderr || run.stdout || run.summary).slice(0, 500),
            interpretation: `Classified as ${classified.errorType}: ${classified.reason}`,
            classification: "OBSERVED_FACT",
            timestamp: now,
          });
        }
      }
    }

    // ── 2. Collect Explicit Telemetry Inputs (if supplied) ──────────────────
    if (input.mockCompilerError) {
      hasCompilerFailure = true;
      evidence.push({
        id: `ev_comp_${now}_1`,
        type: "COMPILER_ERROR",
        source: input.targetFiles[0] || "compiler",
        snippet: input.mockCompilerError,
        interpretation: "Compiler static analysis reported type or symbol resolution error.",
        classification: "OBSERVED_FACT",
        timestamp: now,
      });
    }

    if (input.mockLogOutput) {
      evidence.push({
        id: `ev_log_${now}_1`,
        type: "LOG",
        source: "runtime.log",
        snippet: input.mockLogOutput,
        interpretation: "Runtime logs captured exception or rejected request.",
        classification: "OBSERVED_FACT",
        timestamp: now,
      });
    }

    if (input.mockTestFailure) {
      hasTestFailure = true;
      evidence.push({
        id: `ev_test_${now}_1`,
        type: "TEST_FAILURE",
        source: "test_runner",
        snippet: input.mockTestFailure,
        interpretation: "Test assertion failed during execution of test suite.",
        classification: "OBSERVED_FACT",
        timestamp: now,
      });
    }

    // ── 3. Collect Real Repository File & AST Evidence ──────────────────────
    for (const relTarget of input.targetFiles.slice(0, 4)) {
      if (!relTarget || relTarget.endsWith("/*")) continue;
      if (!isPathWithinWorkspace(relTarget, root)) continue;
      const absTarget = path.resolve(root, relTarget);
      if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) continue;

      try {
        const inspected = projectAstIndexer.inspectFile(root, relTarget);
        const headerPreview = fs
          .readFileSync(absTarget, "utf-8")
          .split(/\r?\n/)
          .slice(0, 12)
          .join("\n")
          .slice(0, 400);

        evidence.push({
          id: `ev_src_${now}_${evidence.length + 1}`,
          type: "SOURCE_CODE",
          source: relTarget,
          snippet: headerPreview || `${relTarget} (${inspected.lineCount} lines)`,
          interpretation: `AST inspection of '${relTarget}': ${inspected.functionsAndClasses.length} symbols, ${inspected.imports.length} imports, ${inspected.diagnostics.length} static diagnostic(s).`,
          classification: "OBSERVED_FACT",
          timestamp: now,
        });

        for (const diag of inspected.diagnostics.slice(0, 3)) {
          if (diag.severity === "error" || diag.severity === "warning") {
            evidence.push({
              id: `ev_ast_${now}_${evidence.length + 1}`,
              type: diag.category === "syntax" ? "COMPILER_ERROR" : "SOURCE_CODE",
              source: `${relTarget}${diag.line ? `:${diag.line}` : ""}`,
              snippet: diag.message,
              interpretation: `AST diagnostic (${diag.category}, ${diag.severity}) observed in workspace source file.`,
              classification: "OBSERVED_FACT",
              timestamp: now,
            });
          }
        }
      } catch {
        // Skip uninspectable / binary / protected files cleanly
      }
    }

    // ── 4. Collect Research Findings (if any) ───────────────────────────────
    if (input.researchFindings && input.researchFindings.length > 0) {
      for (let i = 0; i < input.researchFindings.length; i++) {
        evidence.push({
          id: `ev_res_${now}_${i + 1}`,
          type: "RESEARCH",
          source: "TechnicalDocumentation",
          snippet: input.researchFindings[i],
          interpretation: "External documentation reference.",
          classification: "RESEARCH_FINDING",
          timestamp: now,
        });
      }
    }

    // ── 5. Synthesize Grounded Root Cause & Confidence ──────────────────────
    const affectedFiles = Array.from(affectedFilesSet);
    let problem = `Issue reported in ${affectedFiles.join(", ") || "workspace"}: '${input.goal}'`;
    let likelyRootCause = "";
    const alternativeCauses: string[] = [];
    let confidence: "HIGH" | "MEDIUM" | "LOW" = "HIGH";
    let confidenceScore = 0.9;
    let potentialRisk: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" = "MEDIUM";

    if (hasDependencyFailure || input.mockCompilerError?.includes("TS2307")) {
      likelyRootCause = "Missing module/package dependency or broken import path observed in runner diagnostics.";
      alternativeCauses.push("Missing dependency installation", "Mismatched relative/extension import path");
      confidence = "HIGH";
      confidenceScore = 0.96;
    } else if (hasTimeoutFailure) {
      likelyRootCause = "Engineering execution check timed out before completing cleanly.";
      alternativeCauses.push("Infinite loop or hanging async handle", "Resource contention during test execution");
      confidence = "HIGH";
      confidenceScore = 0.9;
    } else if (hasCompilerFailure || input.mockCompilerError?.includes("TS2304") || input.mockCompilerError?.includes("TS2322")) {
      const firstDiag = evidence.find((e) => e.type === "COMPILER_ERROR")?.snippet;
      if (input.mockCompilerError?.includes("TS2304") || /TS2304|cannot find name/i.test(firstDiag || "") || rawGoal.includes("cannot find name")) {
        likelyRootCause = firstDiag
          ? `Missing symbol declaration or missing module import observed: ${firstDiag.split("\n")[0].slice(0, 160)}`
          : "Missing symbol declaration or missing module import in target file.";
      } else {
        likelyRootCause = firstDiag
          ? `Compiler/build failure observed: ${firstDiag.split("\n")[0].slice(0, 180)}`
          : "TypeScript or build compilation error observed in target files.";
      }
      alternativeCauses.push("Missing import or type annotation", "Syntax error or interface contract drift");
      confidence = "HIGH";
      confidenceScore = 0.96;
      potentialRisk = "HIGH";
    } else if (hasTestFailure) {
      const firstFail = evidence.find((e) => e.type === "TEST_FAILURE")?.snippet;
      likelyRootCause = firstFail
        ? `Test suite failure observed: ${firstFail.split("\n")[0].slice(0, 180)}`
        : "Test assertions failed during execution.";
      alternativeCauses.push("Behavioral regression in modified function", "Outdated test assertion");
      confidence = "HIGH";
      confidenceScore = 0.94;
    } else if (hasLintFailure) {
      likelyRootCause = "Static lint checks (ESLint/Ruff) reported code rule violations.";
      alternativeCauses.push("Unused imports/variables", "Project style or safety lint rule violation");
      confidence = "HIGH";
      confidenceScore = 0.92;
      potentialRisk = "LOW";
    } else if (evidence.length === 0) {
      problem = `Unconfirmed issue for goal '${input.goal}'`;
      likelyRootCause = "Insufficient diagnostic evidence from repository or runner execution to confirm root cause.";
      alternativeCauses.push("Target file not present in workspace", "Runner checks not yet executed");
      confidence = "LOW";
      confidenceScore = 0.3;
      potentialRisk = "LOW";
    } else if (/\b(jwt|token|login|auth|qyrox|security)\b/i.test(rawGoal)) {
      likelyRootCause = `Repository security/auth code observed in ${affectedFiles.slice(0, 3).join(", ")}; run targeted checks to confirm runtime failure mode.`;
      alternativeCauses.push("Policy/token validation edge case", "Session state or permission guard mismatch");
      confidence = "MEDIUM";
      confidenceScore = 0.78;
      potentialRisk = "HIGH";
    } else {
      likelyRootCause = `Observed source structure in ${affectedFiles.slice(0, 3).join(", ")}; verification checks required to isolate runtime defect.`;
      alternativeCauses.push("Input validation discrepancy", "Unhandled error branch");
      confidence = "MEDIUM";
      confidenceScore = 0.7;
    }

    return {
      problem,
      evidence,
      likelyRootCause,
      alternativeCauses,
      confidence,
      confidenceScore,
      affectedFiles,
      potentialRisk,
      isLowConfidenceAssumption: confidence === "LOW",
    };
  }
}

export const evidenceCollector = new EvidenceCollector();
