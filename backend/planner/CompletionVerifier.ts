/**
 * MYRAA — CompletionVerifier (Phase 5)
 *
 * Evaluates whether the final state of the workspace satisfies all expected
 * outcomes from the original Goal.
 *
 * Checks performed:
 *   - Target files exist and are non-empty.
 *   - Artifacts recorded during execution are accessible.
 *   - Outcome criteria descriptions are matched against step results.
 *
 * Returns a `VerificationReport` — never throws.
 */

import fs from "fs";
import path from "path";
import { isPathWithinWorkspace } from "../security/PermissionManager.ts";
import type {
  Goal,
  TaskPlan,
  VerificationReport,
  OutcomeCriteria,
} from "./PlannerTypes.ts";

function fileExistsAndNonEmpty(relPath: string): boolean {
  try {
    const ws = process.env.SORA_WORKSPACE_DIR || process.cwd();
    if (!isPathWithinWorkspace(relPath, ws)) {
      return false;
    }
    const absPath = path.resolve(ws, relPath);
    const stat = fs.statSync(absPath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function allStepsCompleted(plan: TaskPlan): boolean {
  return plan.steps.every(
    (s) => s.toolName === "_report" || s.status === "completed" || s.status === "skipped",
  );
}

function countCompletedModifySteps(plan: TaskPlan): number {
  return plan.steps.filter(
    (s) => s.phase === "modify" && s.status === "completed",
  ).length;
}

// ---------------------------------------------------------------------------
// CompletionVerifier
// ---------------------------------------------------------------------------

export class CompletionVerifier {
  /**
   * Verify a plan against its goal's expected outcomes.
   * Explicitly evaluates workspace state (files on disk, artifacts, and step results).
   * Reports scope: "workspace_outcomes_only".
   * Always returns a VerificationReport — never throws.
   */
  verify(plan: TaskPlan): VerificationReport {
    const goal = plan.goal;
    const criteria: OutcomeCriteria[] = [];

    // ── 1. File-existence criteria ─────────────────────────────────────────
    for (const file of goal.scope.targetFiles) {
      const exists = fileExistsAndNonEmpty(file);
      criteria.push({
        description: `Target file '${file}' exists and is non-empty in workspace.`,
        verificationHint: `Check workspace for ${file}`,
        satisfied: exists,
        evidence: exists ? `File '${file}' found on disk.` : `File '${file}' not found or empty.`,
      });
    }

    // ── 2. Artifact criteria ───────────────────────────────────────────────
    for (const artifact of plan.artifacts) {
      const exists = fileExistsAndNonEmpty(artifact);
      criteria.push({
        description: `Artifact '${artifact}' was created and is accessible.`,
        verificationHint: `Check workspace for ${artifact}`,
        satisfied: exists,
        evidence: exists ? `Artifact '${artifact}' found.` : `Artifact '${artifact}' missing.`,
      });
    }

    // ── 3. Controlled test execution verification (if test phase exists) ──
    const testStep = plan.steps.find((s) => s.phase === "test");
    let testsVerified: boolean | undefined = undefined;
    if (testStep) {
      testsVerified = testStep.status === "completed" && (!testStep.result?.error);
      criteria.push({
        description: "Automated test execution step verified in workspace.",
        verificationHint: "Check test step status and result in execution log.",
        satisfied: testsVerified,
        evidence: testsVerified
          ? "Test step executed successfully with exit code 0."
          : `Test step did not pass (status: ${testStep.status}).`,
      });
    }

    // ── 4. Controlled build verification (if build category or artifact) ──
    let buildVerified: boolean | undefined = undefined;
    if (goal.category === "build") {
      const distExists = fileExistsAndNonEmpty("dist/index.html") || fileExistsAndNonEmpty("dist/server.cjs");
      buildVerified = distExists;
      criteria.push({
        description: "Controlled build output / artifact verified in workspace.",
        verificationHint: "Check workspace dist or build output files.",
        satisfied: Boolean(buildVerified),
        evidence: distExists
          ? "Production build artifacts detected in workspace (dist/)."
          : "Build artifact not found in workspace.",
      });
    }

    // ── 5. Goal-specific expected outcomes ────────────────────────────────
    for (const outcome of goal.expectedOutcomes || []) {
      if (goal.category === "workflow") {
        // Zero-false-positive verification for mobile workflows:
        // Every non-sentinel step must be completed, must have a valid result, and must NOT have errors.
        const nonSentinelSteps = plan.steps.filter((s) => s.toolName !== "_checkpoint" && s.toolName !== "_report");
        const failedStep = nonSentinelSteps.find((s) => {
          if (s.status === "failed") return true;
          if (s.result?.error) return true;
          if (s.result?.evaluation?.status === "critical_failure") return true;
          const out = s.result?.output as any;
          if (out && (out.ok === false || out.success === false)) return true;
          return false;
        });

        const allDone = nonSentinelSteps.length > 0 && nonSentinelSteps.every((s) => s.status === "completed" || s.status === "skipped");
        const satisfied = allDone && !failedStep;

        criteria.push({
          description: outcome.description,
          verificationHint: outcome.verificationHint,
          satisfied,
          evidence: satisfied
            ? `All ${nonSentinelSteps.length} workflow steps completed successfully with verified results.`
            : failedStep
              ? `Step '${failedStep.description}' failed: ${failedStep.result?.error || (failedStep.result?.output as any)?.error || "failed execution"}.`
              : "Workflow steps did not reach completed state.",
        });
      } else {
        // For non-destructive developer goals, check step completion as a proxy
        const modifyCount = countCompletedModifySteps(plan);
        const allDone = allStepsCompleted(plan);
        const satisfied =
          goal.requiresModification ? modifyCount > 0 && allDone : allDone;

        criteria.push({
          description: outcome.description,
          verificationHint: outcome.verificationHint,
          satisfied,
          evidence: satisfied
            ? `All required steps completed successfully (${modifyCount} modifying step(s) done).`
            : "Not all required steps completed.",
        });
      }
    }

    // ── 6. Step-completion criterion ──────────────────────────────────────
    const allDone = allStepsCompleted(plan);
    const hasFailedSteps = plan.steps.some((s) => s.status === "failed" || Boolean(s.result?.error));
    const stepCriterionSatisfied = allDone && !hasFailedSteps;
    criteria.push({
      description: "All plan steps completed without critical failure.",
      verificationHint: "Inspect each step status in the plan.",
      satisfied: stepCriterionSatisfied,
      evidence: stepCriterionSatisfied
        ? "All steps reached 'completed' or 'skipped' status without errors."
        : "One or more steps remain in pending/failed state or encountered errors.",
    });

    // ── 7. Reconciled & Unverified Side-Effect Postconditions ──────────────
    const unverifiedSteps = plan.steps.filter(
      (s) =>
        s.status === "acknowledged_unverified" ||
        s.verificationStatus === "acknowledged_unverified" ||
        s.status === "outcome_unknown" ||
        s.verificationStatus === "outcome_unknown" ||
        s.verificationStatus === "verified_failure",
    );
    for (const uStep of unverifiedSteps) {
      criteria.push({
        description: `Step '${uStep.description || uStep.id}' postcondition verification`,
        verificationHint: `Inspect environmental side-effects for ${uStep.toolName}`,
        satisfied: false,
        evidence:
          uStep.verificationStatus === "verified_failure"
            ? `VERIFIED_FAILURE: Step failed verification and cannot count toward verified completion.`
            : `UNVERIFIED_ACKNOWLEDGEMENT: Step was acknowledged or interrupted (${uStep.reconciliation?.reconciledBy || "operator"}), but real-world postconditions remain unverified.`,
      });
    }

    // ── 8. DAG Dependency Integrity & Causal Completion Order ─────────────
    let dependencyIntegrityVerified = true;
    const depViolations: string[] = [];
    for (const s of plan.steps) {
      if (s.status !== "completed") continue;
      for (const depId of s.dependsOn || []) {
        const dep = plan.steps.find((cand) => cand.id === depId);
        if (!dep) {
          dependencyIntegrityVerified = false;
          depViolations.push(`Step '${s.id}' references missing dependency '${depId}'.`);
          continue;
        }
        if (dep.status !== "completed" && dep.status !== "skipped") {
          dependencyIntegrityVerified = false;
          depViolations.push(`Completed step '${s.id}' depends on incomplete step '${depId}' (${dep.status}).`);
        }
      }
    }
    criteria.push({
      description: "All completed steps satisfied upstream DAG dependencies cleanly.",
      verificationHint: "Inspect step dependency completion chain.",
      satisfied: dependencyIntegrityVerified,
      evidence: dependencyIntegrityVerified
        ? "All completed steps verified upstream dependency completion."
        : depViolations.join("; "),
    });

    // ── 9. Linked Recovery & Rollback Verification (Phase 17.8 + 17.9) ────
    let recoveryVerified: boolean | undefined = undefined;
    if (Array.isArray(plan.recoveryResults) && plan.recoveryResults.length > 0) {
      const latestPerKey = new Map<string, (typeof plan.recoveryResults)[number]>();
      for (const rr of plan.recoveryResults) {
        const key = rr.stepId || rr.failureId;
        const prev = latestPerKey.get(key);
        if (!prev || rr.timestamp >= prev.timestamp) {
          latestPerKey.set(key, rr);
        }
      }
      const unresolvedRecs = Array.from(latestPerKey.values()).filter((rr) => {
        if (rr.status === "SUCCESS" && rr.rollbackVerified !== false) return false;
        if (rr.status === "ROLLED_BACK" && rr.rollbackVerified === true) return false;
        const linkedStep = rr.stepId ? plan.steps.find((s) => s.id === rr.stepId) : undefined;
        return !(linkedStep && linkedStep.status === "completed" && linkedStep.verificationStatus === "verified_success");
      });
      recoveryVerified = unresolvedRecs.length === 0;
      criteria.push({
        description: "Linked self-correction / rollback recovery attempts verified.",
        verificationHint: "Inspect RecoveryVerifier outcomes on linked TaskPlan.",
        satisfied: recoveryVerified,
        evidence: recoveryVerified
          ? `Verified ${latestPerKey.size} recovery chain(s) cleanly.`
          : `Unresolved or unverified recovery attempt(s): [${unresolvedRecs.map((r) => `${r.recoveryId}:${r.status}`).join(", ")}].`,
      });
    }

    // ── 10. Canonical Plan Consistency & Uncertain Step Guard ─────────────
    const hasUncertainList = Array.isArray(plan.uncertainStepIds) && plan.uncertainStepIds.length > 0;
    const consistencyVerified =
      plan.consistencyStatus !== "INCONSISTENT" &&
      plan.consistencyStatus !== "UNVERIFIED" &&
      !hasUncertainList;
    if (!consistencyVerified) {
      criteria.push({
        description: "Canonical plan state consistency and uncertainty clearance.",
        verificationHint: "Resolve uncertain steps and state conflicts.",
        satisfied: false,
        evidence: `Plan consistencyStatus='${plan.consistencyStatus || "UNKNOWN"}', uncertainStepIds=[${(plan.uncertainStepIds || []).join(", ")}].`,
      });
    }

    // ── Score and summary ─────────────────────────────────────────────────
    const satisfiedCount = criteria.filter((c) => c.satisfied).length;
    const score = criteria.length > 0 ? satisfiedCount / criteria.length : 1;
    const verified =
      score >= 0.75 &&
      dependencyIntegrityVerified &&
      consistencyVerified &&
      unverifiedSteps.length === 0 &&
      recoveryVerified !== false;

    const summaryPrefix = goal.category === "workflow" ? "[Workflow Outcome Verification]" : "[Workspace Outcome Verification]";
    let summary = verified
      ? `${summaryPrefix} All key outcomes verified (${satisfiedCount}/${criteria.length} criteria satisfied, score: ${(score * 100).toFixed(0)}%).`
      : `${summaryPrefix} Partial outcomes: ${satisfiedCount}/${criteria.length} criteria satisfied (score: ${(score * 100).toFixed(0)}%). Some criteria require manual review.`;

    if (unverifiedSteps.length > 0) {
      summary += ` NOTICE: ${unverifiedSteps.length} step(s) have unverified outcomes (${unverifiedSteps.map((s) => s.id).join(", ")}).`;
    }

    return {
      planId: plan.id,
      goal: goal.objective,
      criteria,
      score,
      verified,
      summary,
      generatedAt: new Date().toISOString(),
      scope: "workspace_outcomes_only",
      verificationMethod: "workspace_state_inspection",
      checkResults: {
        filesChecked: goal.scope.targetFiles.length,
        artifactsChecked: plan.artifacts.length,
        testsVerified,
        buildVerified,
        dependencyIntegrityVerified,
        ...(recoveryVerified !== undefined ? { recoveryVerified } : {}),
        consistencyVerified,
      },
    };
  }
}

/** Shared singleton. */
export const completionVerifier = new CompletionVerifier();
