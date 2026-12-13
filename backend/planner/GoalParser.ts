/**
 * MYRAA — GoalParser (Phase 5 + Phase 17.5 Semantic Upgrade)
 *
 * Deconstructs a natural language user utterance into a structured `Goal`:
 *   • Extracts primary + decomposed sub-objectives, constraints, priority,
 *     expected outputs, success criteria, requested EngineeringRunner checks,
 *     complexity classification ("simple" | "moderate" | "complex"), and
 *     structured DAG `subtasks` specs.
 *   • Avoids unnecessary multi-step boilerplate for simple read-only requests.
 *   • Never makes network calls inside parse() — safe, fast, and deterministic.
 *   • Never fabricates target files (no bogus "output.md" or fake paths).
 */

import crypto from "crypto";
import type {
  Goal,
  GoalCategory,
  GoalScope,
  GoalExpectedOutcome,
  GoalPriority,
  GoalComplexity,
  GoalSubtaskSpec,
} from "./PlannerTypes.ts";

export type EngineeringRunnerKind =
  | "tsc"
  | "vitest"
  | "jest"
  | "pytest"
  | "eslint"
  | "ruff"
  | "build";

// ---------------------------------------------------------------------------
// Category heuristics (keyword → category priority list)
// ---------------------------------------------------------------------------

const CATEGORY_KEYWORDS: Array<{ keywords: RegExp; category: GoalCategory }> = [
  // Mobile / voice workflow intent recognition (Phase 27)
  {
    keywords: /\b(schedule|calendar|meeting|appointment|remind|reminder|yaad dila|alarm|timer|project status|git status|project ka status|latest status|battery status|wifi status|device status|phone status|directions to)\b/i,
    category: "workflow",
  },
  { keywords: /\b(readme|documentation|doc|comment|jsdoc|wiki|changelog)\b/i, category: "documentation" },
  { keywords: /\b(bug|fix|error|crash|exception|issue|patch|resolve|theek karo)\b/i, category: "bugfix" },
  { keywords: /\b(refactor|restructure|clean|reorganize|rename|move)\b/i, category: "refactor" },
  { keywords: /\b(test|spec|unit|e2e|coverage|vitest|jest|pytest|typecheck|tsc|eslint|ruff|lint)\b/i, category: "testing" },
  { keywords: /\b(feature|add|implement|create|develop|write)\b/i, category: "feature" },
  {
    keywords: /\b(search\s+(?:the\s+|project\s+)?(?:code|codebase|project|repo|files)|analyz|inspect|read|understand|explain|describe|architecture)\b/i,
    category: "exploration",
  },
  { keywords: /\b(research|search|find|look ?up|investigate|explore|latest)\b/i, category: "research" },
  { keywords: /\b(build|compile|bundle|package|deploy|publish)\b/i, category: "build" },
];

// ---------------------------------------------------------------------------
// Destructive-action heuristics
// ---------------------------------------------------------------------------

const CODE_WRITE_KEYWORDS =
  /\b(update|write|create|modify|change|edit|add|remove|delete|refactor|fix|rename|move|implement|generate|overwrite|replace|patch|install|deploy)\b/i;

const READ_ONLY_CONSTRAINT_RE =
  /\b(read[- ]only|without modifying|do not modify|don't modify|do not edit|don't edit|no file changes|no modifications|only inspect|sirf check|sirf dekho)\b/i;

const PURE_CHECK_EXECUTION_RE =
  /\b(run|check|verify)\b.*\b(tsc|typecheck|vitest|jest|pytest|eslint|ruff|lint|tests?|build|git status)\b/i;

// ---------------------------------------------------------------------------
// Target-file & symbol extraction
// ---------------------------------------------------------------------------

const FILE_PATTERN = /([A-Za-z0-9_\-./\\]+\.(ts|tsx|js|jsx|json|md|txt|py|html|css|yaml|yml|toml|sh|bat))\b/g;

function extractTargetFiles(text: string): string[] {
  const matches = [...text.matchAll(FILE_PATTERN)]
    .map((m) => m[1].replace(/\\/g, "/"))
    .filter((f) => !f.includes(".."));
  const seen = new Set<string>();
  return matches.filter((f) => {
    if (seen.has(f)) return false;
    seen.add(f);
    return true;
  });
}

const SYMBOL_PATTERN =
  /\b([A-Z][a-zA-Z0-9]{2,}(?:Manager|Store|Service|Component|Controller|Engine|Factory|Handler|Router|Middleware|Hook|Context|Provider|Planner|Parser|Orchestrator|Coordinator|Verifier|Registry|Runner))\b/g;

function extractSymbols(text: string): string[] {
  const matches = [...text.matchAll(SYMBOL_PATTERN)].map((m) => m[1]);
  const seen = new Set<string>();
  return matches.filter((s) => {
    if (seen.has(s)) return false;
    seen.add(s);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Semantic Extraction Helpers (Phase 17.5)
// ---------------------------------------------------------------------------

function extractObjectives(text: string): string[] {
  if (!text) return [];
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/(?:^|\s)(\d+)\.\s+/g, "\n")
    .replace(/\s*;\s*/g, "\n");

  const rawSegments = normalized
    .split(/\n+|\s+(?:and then|then|after that|followed by|finally|aur phir|phir)\s+|,\s*then\s+/i)
    .flatMap((seg) => {
      if (/\b(?:and|aur)\b/i.test(seg)) {
        const parts = seg.split(/\s+(?:and|aur)\s+/i);
        if (
          parts.length > 1 &&
          parts.every(
            (p) =>
              p.trim().length >= 8 &&
              /\b(read|inspect|analyze|search|research|fix|update|modify|create|add|write|refactor|test|run|check|verify|build|lint|eslint|vitest|pytest|tsc|explain|compare)\b/i.test(
                p,
              ),
          )
        ) {
          return parts;
        }
      }
      return [seg];
    });

  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const seg of rawSegments) {
    const trimmed = seg.trim().replace(/^[,-]\s*/, "").replace(/\.$/, "").trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cleaned.push(trimmed);
    }
  }
  return cleaned.length > 0 ? cleaned : [text.trim()];
}

function extractConstraints(text: string): string[] {
  const constraints: string[] = [];
  if (READ_ONLY_CONSTRAINT_RE.test(text)) {
    constraints.push("read_only_no_modifications");
  }
  if (
    /\b(without breaking|do not break|don't break|backward compatib|preserve existing|keep .* api|existing api)\b/i.test(
      text,
    )
  ) {
    constraints.push("preserve_existing_behavior");
  }
  if (/\b(keep tests green|all tests pass|tests must pass|no regression|without regressions)\b/i.test(text)) {
    constraints.push("preserve_test_suite");
  }
  if (/\b(minimal diff|minimal change|minimal edit|strictly scoped|small focused)\b/i.test(text)) {
    constraints.push("minimal_scoped_diff");
  }
  if (/\b(no new dependencies|without adding dependencies|no external deps)\b/i.test(text)) {
    constraints.push("no_new_dependencies");
  }
  if (/\b(strict typescript|no ts errors|type[- ]safe|tsc clean)\b/i.test(text)) {
    constraints.push("require_typecheck_clean");
  }

  const scopeMatches = text.match(/\b(?:only in|within|inside)\s+([A-Za-z0-9_\-./]+)\b/gi) || [];
  for (const m of scopeMatches) {
    const target = m.replace(/^(?:only in|within|inside)\s+/i, "").trim();
    if (target && !target.includes("..")) {
      constraints.push(`scope_boundary:${target}`);
    }
  }
  return [...new Set(constraints)];
}

function extractPriority(text: string): GoalPriority {
  if (/\b(urgent|asap|p0|critical|production down|outage|emergency|blocker|immediately)\b/i.test(text)) {
    return "critical";
  }
  if (/\b(high priority|important|p1|security|vulnerability|broken|crash|failing)\b/i.test(text)) {
    return "high";
  }
  if (/\b(low priority|whenever|minor|nice to have|optional|cosmetic)\b/i.test(text)) {
    return "low";
  }
  return "normal";
}

function extractRequestedRunners(
  text: string,
  category: GoalCategory,
  requiresModification: boolean,
): EngineeringRunnerKind[] {
  const runners: EngineeringRunnerKind[] = [];
  const lower = text.toLowerCase();

  if (/\b(tsc|typecheck|type[- ]check|typescript)\b/i.test(lower)) runners.push("tsc");
  if (/\b(vitest|unit tests?|tests?|spec|coverage)\b/i.test(lower)) runners.push("vitest");
  if (/\bjest\b/i.test(lower)) runners.push("jest");
  if (/\b(pytest|python test)\b/i.test(lower)) runners.push("pytest");
  if (/\b(eslint|lint)\b/i.test(lower)) runners.push("eslint");
  if (/\bruff\b/i.test(lower)) runners.push("ruff");
  if (/\b(build|compile|bundle|vite)\b/i.test(lower) && category !== "documentation") {
    runners.push("build");
  }

  if (
    runners.length === 0 &&
    requiresModification &&
    ["bugfix", "refactor", "feature", "testing"].includes(category)
  ) {
    runners.push("tsc", "vitest");
  } else if (runners.length === 0 && category === "build") {
    runners.push("tsc", "build");
  }

  return [...new Set(runners)];
}

function extractExplicitPythonScriptPath(text: string, targetFiles: string[]): string | undefined {
  const pyFiles = targetFiles.filter((f) => f.toLowerCase().endsWith(".py"));
  if (pyFiles.length === 0) return undefined;
  if (/\b(run|execute|invoke)\b/i.test(text)) {
    return pyFiles[0];
  }
  return undefined;
}

function buildExpectedOutcomes(
  category: GoalCategory,
  targetFiles: string[],
  runners: EngineeringRunnerKind[],
): GoalExpectedOutcome[] {
  const base: GoalExpectedOutcome[] = [];

  switch (category) {
    case "documentation":
      base.push({
        description:
          targetFiles.length > 0
            ? `Documentation file(s) (${targetFiles.join(", ")}) updated cleanly.`
            : "Target documentation file is updated with current content.",
        verificationHint: "Check that the target file exists, is non-empty, and reflects the requested sections.",
      });
      break;
    case "bugfix":
      base.push(
        {
          description:
            targetFiles.length > 0
              ? `Identified bug patched cleanly in ${targetFiles.join(", ")}.`
              : "Identified bug is diagnosed from workspace evidence and patched safely.",
          verificationHint: "Inspect modified file diff and confirm the root cause is resolved.",
        },
        {
          description: `Verification checks (${runners.length > 0 ? runners.join(", ") : "tsc, vitest"}) pass with 0 errors.`,
          verificationHint: "Execute runEngineeringChecks via EngineeringRunner and require exitCode 0.",
        },
      );
      break;
    case "refactor":
      base.push(
        {
          description: "Code is restructured according to the requested changes while respecting constraints.",
          verificationHint: "Read the modified file(s) and confirm refactoring is applied cleanly.",
        },
        {
          description: "Existing typecheck and test suites continue to pass after refactoring.",
          verificationHint: "Run runEngineeringChecks and confirm verified: true.",
        },
      );
      break;
    case "feature":
      base.push(
        {
          description: "Requested feature implementation is grounded in workspace structure and written safely.",
          verificationHint: "Verify target file diff and ensure no fabricated paths or breaking changes.",
        },
        {
          description: "Feature passes typechecking and automated tests without regressions.",
          verificationHint: "Execute runEngineeringChecks and confirm 0 failures.",
        },
      );
      break;
    case "research":
      base.push({
        description: "Research findings are gathered from live sources with verifiable citations.",
        verificationHint: "Verify cited sources are returned and summary directly answers the query.",
      });
      break;
    case "exploration":
      base.push({
        description:
          targetFiles.length > 0
            ? `Inspection findings extracted from ${targetFiles.join(", ")}.`
            : "Codebase / architecture analysis is produced from real workspace files.",
        verificationHint: "Confirm inspected paths, symbols, or architecture details are present in output.",
      });
      break;
    case "build":
      base.push({
        description: "Controlled project build and typecheck complete without errors.",
        verificationHint: "Execute EngineeringRunner checks (tsc/build) and require verified: true.",
      });
      break;
    case "testing":
      base.push({
        description: "Relevant test suite checks and/or test changes complete cleanly.",
        verificationHint: "Execute runEngineeringChecks (vitest/jest/pytest) and verify 0 failures.",
      });
      break;
    case "workflow":
      base.push({
        description: "Autonomous workflow steps completed and outcomes verified.",
        verificationHint: "Check that capability execution results are non-empty and error-free.",
      });
      break;
    default:
      base.push({
        description: "The requested goal is completed accurately with verifiable output.",
        verificationHint: "Confirm the goal's primary outcome is observable.",
      });
  }

  return base;
}

function buildExpectedOutputsAndCriteria(
  objectives: string[],
  targetFiles: string[],
  constraints: string[],
  runners: EngineeringRunnerKind[],
  expectedOutcomes: GoalExpectedOutcome[],
): { expectedOutputs: string[]; successCriteria: string[] } {
  const expectedOutputs: string[] = [];
  if (targetFiles.length > 0) {
    expectedOutputs.push(`Inspected/targeted files: ${targetFiles.join(", ")}`);
  }
  for (const runner of runners) {
    expectedOutputs.push(`EngineeringRunner report (${runner})`);
  }
  if (expectedOutputs.length === 0) {
    for (const outcome of expectedOutcomes) {
      expectedOutputs.push(outcome.description);
    }
  }

  const successCriteria: string[] = expectedOutcomes.map((o) => o.verificationHint);
  for (const c of constraints) {
    if (c === "read_only_no_modifications") {
      successCriteria.push("Zero workspace files modified.");
    } else if (c === "preserve_existing_behavior") {
      successCriteria.push("Public APIs and existing caller behavior preserved.");
    } else if (c === "preserve_test_suite") {
      successCriteria.push("Existing test suite passes with 0 regressions.");
    } else if (c === "require_typecheck_clean") {
      successCriteria.push("TypeScript tsc --noEmit exits with 0.");
    }
  }
  if (objectives.length > 1) {
    successCriteria.push(`All ${objectives.length} decomposed sub-objectives satisfied.`);
  }
  return {
    expectedOutputs: [...new Set(expectedOutputs)],
    successCriteria: [...new Set(successCriteria)],
  };
}

function classifyComplexity(
  text: string,
  category: GoalCategory,
  objectives: string[],
  targetFiles: string[],
  requiresModification: boolean,
  runners: EngineeringRunnerKind[],
): GoalComplexity {
  if (!text) return "simple";
  if (category === "workflow") {
    return objectives.length > 1 ? "complex" : "moderate";
  }

  const multiStageSignals =
    objectives.length >= 2 ||
    targetFiles.length >= 2 ||
    (/\b(research|search|investigate)\b/i.test(text) && requiresModification) ||
    (requiresModification && runners.length >= 2);

  if (multiStageSignals) {
    return "complex";
  }

  const isSimpleReadOnly =
    !requiresModification &&
    objectives.length <= 1 &&
    targetFiles.length <= 1;
  if (isSimpleReadOnly) {
    return "simple";
  }

  return "moderate";
}

function buildGoalSubtasks(
  rawText: string,
  category: GoalCategory,
  objectives: string[],
  targetFiles: string[],
  requiresModification: boolean,
  complexity: GoalComplexity,
  runners: EngineeringRunnerKind[],
  explicitPythonScriptPath?: string,
): GoalSubtaskSpec[] {
  if (!rawText) return [];
  const subtasks: GoalSubtaskSpec[] = [];

  if (category === "workflow") {
    subtasks.push({
      id: "sub_workflow_1",
      title: objectives[0] || rawText,
      intent: "workflow",
      inputs: ["user_query", "device_context"],
      outputs: ["workflow_result", "verification_report"],
      requiredCapabilities: ["phone.interactApp"],
      suggestedTools: ["deviceStatus", "verifyWorkflow"],
      targetFiles: [],
      dependencies: [],
      acceptanceCriteria: ["Workflow executes within device authorization boundary and verifies output."],
      isDestructive: requiresModification,
    });
    return subtasks;
  }

  if (complexity === "simple" && !requiresModification) {
    if (/\b(git status|branch|uncommitted)\b/i.test(rawText)) {
      subtasks.push({
        id: "sub_git_1",
        title: "Check repository git status",
        intent: "inspect",
        inputs: ["workspace_root"],
        outputs: ["git_status"],
        requiredCapabilities: ["git.status"],
        suggestedTools: ["getProjectGitStatus"],
        targetFiles: [],
        dependencies: [],
        acceptanceCriteria: ["Current branch and git working tree status retrieved."],
        isDestructive: false,
      });
      return subtasks;
    }

    if (category === "research") {
      subtasks.push({
        id: "sub_research_1",
        title: `Research topic: ${objectives[0] || rawText}`,
        intent: "research",
        inputs: ["goal_query"],
        outputs: ["research_findings", "citations"],
        requiredCapabilities: ["code.research"],
        suggestedTools: ["researchWeb"],
        targetFiles: [],
        dependencies: [],
        acceptanceCriteria: ["Cited research summary returned for query."],
        isDestructive: false,
      });
      return subtasks;
    }

    if (runners.length > 0 && PURE_CHECK_EXECUTION_RE.test(rawText)) {
      subtasks.push({
        id: "sub_checks_1",
        title: `Run engineering checks (${runners.join(", ")})`,
        intent: runners.includes("build") && runners.length === 1 ? "build" : "test",
        inputs: ["workspace_root"],
        outputs: ["engineering_runner_report"],
        requiredCapabilities: ["code.runChecks"],
        suggestedTools: ["runEngineeringChecks"],
        targetFiles,
        dependencies: [],
        acceptanceCriteria: [`EngineeringRunner verifies ${runners.join(", ")} with exitCode 0.`],
        isDestructive: false,
      });
      return subtasks;
    }

    if (targetFiles.length === 1) {
      subtasks.push({
        id: "sub_read_1",
        title: `Read target file ${targetFiles[0]}`,
        intent: "inspect",
        inputs: [targetFiles[0]],
        outputs: ["file_content"],
        requiredCapabilities: ["desktop.readFile"],
        suggestedTools: ["readFile"],
        targetFiles,
        dependencies: [],
        acceptanceCriteria: [`Content of ${targetFiles[0]} retrieved safely inside workspace.`],
        isDestructive: false,
      });
      return subtasks;
    }

    subtasks.push({
      id: "sub_inspect_1",
      title: `Inspect project codebase for: ${objectives[0] || rawText}`,
      intent: "inspect",
      inputs: ["workspace_root"],
      outputs: ["inspection_findings"],
      requiredCapabilities: ["code.inspect"],
      suggestedTools: [/\b(search|find|where)\b/i.test(rawText) ? "searchProjectCode" : "analyzeProject"],
      targetFiles,
      dependencies: [],
      acceptanceCriteria: ["Relevant workspace files or architecture details observed."],
      isDestructive: false,
    });
    return subtasks;
  }

  subtasks.push({
    id: "sub_understand_1",
    title: "Understand workspace structure and available engineering runners",
    intent: "understand",
    inputs: ["workspace_root", "goal_text"],
    outputs: ["project_context"],
    requiredCapabilities: ["code.inspect"],
    suggestedTools: ["analyzeProject"],
    targetFiles: [],
    dependencies: [],
    acceptanceCriteria: ["Workspace architecture and context loaded."],
    isDestructive: false,
  });

  const inspectIds: string[] = [];
  subtasks.push({
    id: "sub_inspect_code_1",
    title: "Search workspace code for goal symbols and affected modules",
    intent: "inspect",
    inputs: ["project_context"],
    outputs: ["matching_files", "code_snippets"],
    requiredCapabilities: ["code.inspect"],
    suggestedTools: ["searchProjectCode"],
    targetFiles,
    dependencies: ["sub_understand_1"],
    acceptanceCriteria: ["Relevant symbols and candidate files located."],
    isDestructive: false,
  });
  inspectIds.push("sub_inspect_code_1");

  subtasks.push({
    id: "sub_inspect_git_1",
    title: "Inspect git branch and uncommitted status",
    intent: "inspect",
    inputs: ["project_context"],
    outputs: ["git_status"],
    requiredCapabilities: ["git.status"],
    suggestedTools: ["getProjectGitStatus"],
    targetFiles: [],
    dependencies: ["sub_understand_1"],
    acceptanceCriteria: ["Repository git status recorded."],
    isDestructive: false,
  });
  inspectIds.push("sub_inspect_git_1");

  for (let i = 0; i < Math.min(targetFiles.length, 4); i++) {
    const fileId = `sub_read_file_${i + 1}`;
    subtasks.push({
      id: fileId,
      title: `Read '${targetFiles[i]}' to ground changes`,
      intent: "inspect",
      inputs: [targetFiles[i]],
      outputs: [`content:${targetFiles[i]}`],
      requiredCapabilities: ["desktop.readFile"],
      suggestedTools: ["readFile"],
      targetFiles: [targetFiles[i]],
      dependencies: ["sub_understand_1"],
      acceptanceCriteria: [`Current content of '${targetFiles[i]}' inspected before modification.`],
      isDestructive: false,
    });
    inspectIds.push(fileId);
  }

  if (
    category === "research" ||
    /\b(research|documentation|docs|latest|best practice)\b/i.test(rawText) ||
    category === "feature" ||
    category === "bugfix"
  ) {
    subtasks.push({
      id: "sub_research_1",
      title: "Research technical references and API contracts",
      intent: "research",
      inputs: ["goal_objective"],
      outputs: ["research_citations"],
      requiredCapabilities: ["code.research"],
      suggestedTools: ["researchWeb"],
      targetFiles: [],
      dependencies: ["sub_understand_1"],
      acceptanceCriteria: ["Relevant documentation or technical guidance collected."],
      isDestructive: false,
    });
    inspectIds.push("sub_research_1");
  }

  let verifyInputs = [...inspectIds];

  if (requiresModification) {
    if (explicitPythonScriptPath) {
      subtasks.push({
        id: "sub_modify_py_1",
        title: `Run explicit Python script '${explicitPythonScriptPath}'`,
        intent: "modify",
        inputs: [explicitPythonScriptPath],
        outputs: ["script_exit_code", "script_stdout"],
        requiredCapabilities: ["desktop.runCommand"],
        suggestedTools: ["runPythonScript"],
        targetFiles: [explicitPythonScriptPath],
        dependencies: [...inspectIds],
        acceptanceCriteria: [`Script '${explicitPythonScriptPath}' exits cleanly after human approval.`],
        isDestructive: true,
      });
      verifyInputs = ["sub_modify_py_1"];
    } else if (category !== "build") {
      subtasks.push({
        id: "sub_modify_1",
        title:
          targetFiles.length > 0
            ? `Apply scoped changes to ${targetFiles.join(", ")}`
            : "Apply grounded workspace modification after inspection",
        intent: "modify",
        inputs: ["inspection_evidence", "human_checkpoint"],
        outputs: ["applied_changeset"],
        requiredCapabilities: ["desktop.modifyFile"],
        suggestedTools: ["modifyFile"],
        targetFiles,
        dependencies: [...inspectIds],
        acceptanceCriteria: ["Atomic unified-diff ChangeSet applied safely after human confirmation."],
        isDestructive: true,
      });
      verifyInputs = ["sub_modify_1"];
    }
  }

  if (runners.length > 0 && (requiresModification || category === "build" || category === "testing")) {
    const testId = category === "build" ? "sub_build_checks_1" : "sub_test_checks_1";
    subtasks.push({
      id: testId,
      title: `Run EngineeringRunner checks (${runners.join(", ")})`,
      intent: category === "build" ? "build" : "test",
      inputs: ["workspace_root"],
      outputs: ["runner_results"],
      requiredCapabilities: ["code.runChecks"],
      suggestedTools: ["runEngineeringChecks"],
      targetFiles,
      dependencies: [...verifyInputs],
      acceptanceCriteria: [`All configured runners (${runners.join(", ")}) exit cleanly and report verified.`],
      isDestructive: false,
    });
    verifyInputs = [testId];
  }

  subtasks.push({
    id: "sub_verify_1",
    title: "Verify goal outcomes against workspace state",
    intent: "verify",
    inputs: [...verifyInputs],
    outputs: ["verification_report"],
    requiredCapabilities: ["code.inspect"],
    suggestedTools: ["analyzeProject"],
    targetFiles,
    dependencies: [...verifyInputs],
    acceptanceCriteria: ["Workspace outcomes and expected criteria satisfied."],
    isDestructive: false,
  });

  subtasks.push({
    id: "sub_report_1",
    title: "Compile structured final report",
    intent: "report",
    inputs: ["sub_verify_1"],
    outputs: ["final_summary"],
    requiredCapabilities: [],
    suggestedTools: ["_report"],
    targetFiles: [],
    dependencies: ["sub_verify_1"],
    acceptanceCriteria: ["Final report summarizes executed steps and verification evidence."],
    isDestructive: false,
  });

  return subtasks;
}

// ---------------------------------------------------------------------------
// GoalParser
// ---------------------------------------------------------------------------

export class GoalParser {
  /**
   * Parse a natural language goal string into a structured `Goal`.
   * Never throws — returns a valid Goal even for ambiguous or very short input.
   */
  parse(rawInput: string): Goal {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const text = (rawInput || "").trim();

    // 1. Detect primary category
    let category: GoalCategory = "general";
    for (const { keywords, category: cat } of CATEGORY_KEYWORDS) {
      if (keywords.test(text)) {
        category = cat;
        break;
      }
    }

    // 2. Semantic extraction: objectives, constraints, priority, files, symbols
    const objectives = extractObjectives(text);
    const constraints = extractConstraints(text);
    const priority = extractPriority(text);
    const targetFiles = extractTargetFiles(text);
    const symbols = extractSymbols(text);
    const maxModifiableFiles = Math.max(5, targetFiles.length * 2 + 3);
    const scope: GoalScope = { targetFiles, symbols, maxModifiableFiles };

    // 3. Determine if goal requires modifying / destructive execution
    const hasReadOnlyConstraint = constraints.includes("read_only_no_modifications");
    const hasCodeWriteVerb = CODE_WRITE_KEYWORDS.test(text);
    const explicitPythonScriptPath = extractExplicitPythonScriptPath(text, targetFiles);
    const isExplicitScriptExec = Boolean(explicitPythonScriptPath);
    const isPureBuildVerb = category === "build" && !hasCodeWriteVerb && !isExplicitScriptExec;
    const isPureEngineeringCheck = PURE_CHECK_EXECUTION_RE.test(text) && !hasCodeWriteVerb && !isExplicitScriptExec;

    let requiresModification = false;
    if (!hasReadOnlyConstraint) {
      if (category === "workflow") {
        requiresModification = /\b(remind|reminder|yaad dila|alarm|timer|create|update|set|delete)\b/i.test(text);
      } else if (isPureEngineeringCheck) {
        requiresModification = false;
      } else if (hasCodeWriteVerb || isExplicitScriptExec || isPureBuildVerb) {
        requiresModification = true;
      }
    }

    const requestedRunners = extractRequestedRunners(text, category, requiresModification);

    // 4. Objective summary
    const objective =
      text.length <= 120
        ? text
        : text.substring(0, 117) + "…";

    // 5. Expected outcomes, outputs, criteria & complexity decomposition
    const expectedOutcomes = buildExpectedOutcomes(category, targetFiles, requestedRunners);
    const { expectedOutputs, successCriteria } = buildExpectedOutputsAndCriteria(
      objectives,
      targetFiles,
      constraints,
      requestedRunners,
      expectedOutcomes,
    );
    const complexity = classifyComplexity(
      text,
      category,
      objectives,
      targetFiles,
      requiresModification,
      requestedRunners,
    );
    const subtasks = buildGoalSubtasks(
      text,
      category,
      objectives,
      targetFiles,
      requiresModification,
      complexity,
      requestedRunners,
      explicitPythonScriptPath,
    );

    return {
      id,
      rawInput: text,
      objective,
      category,
      scope,
      expectedOutcomes,
      requiresModification,
      createdAt,
      objectives,
      constraints,
      priority,
      expectedOutputs,
      successCriteria,
      complexity,
      subtasks,
      ...(requestedRunners.length > 0 ? { requestedRunners } : {}),
      ...(explicitPythonScriptPath ? { explicitPythonScriptPath } : {}),
    };
  }
}

/** Shared singleton. */
export const goalParser = new GoalParser();
