/**
 * MYRAA — Phase 16.5: EngineeringRunner
 *
 * Controlled, zero-shell build, typecheck, test, and lint execution engine:
 *   - TypeScript: `tsc --noEmit` (via local `typescript/bin/tsc`)
 *   - Tests: `vitest`, `jest`, `pytest`
 *   - Lint: `eslint`, `ruff`
 *   - Build: Project-aware safe build (`vite`, `esbuild`, `tsc`, Python `py_compile`)
 *
 * Security & Honesty Guarantees:
 *   - `shell: false` ONLY: zero shell interpolation, chaining (`;`, `&&`, `||`, `|`, `` ` ``, `$()`),
 *     or arbitrary command execution.
 *   - All workspace roots and target paths validated via `assertWithinWorkspace`.
 *   - Enforces Emergency Stop, process cancellation (`AbortSignal`), and bounded timeouts.
 *   - Unexecuted or unavailable checks ALWAYS return `status: "UNVERIFIED", verified: false`
 *     (never fabricated PASS results).
 */

import fs from "fs";
import path from "path";
import { execFileSync, spawn, type ChildProcess } from "child_process";
import { assertWithinWorkspace, sanitizeError } from "../security/PermissionManager.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { failureClassifier } from "../recovery/FailureClassifier.ts";
import type {
  EngineeringRunResult,
  EngineeringRunnerKind,
  EngineeringTestCounts,
  StructuredDiagnostic,
} from "./CodingEngineerTypes.ts";

export interface RunnerExecutionOptions {
  targetFiles?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

const VALID_RUNNERS = new Set<string>([
  "tsc",
  "vitest",
  "jest",
  "pytest",
  "eslint",
  "ruff",
  "build",
]);

const UNSAFE_ARG_PATTERN = /[;&|`$><\r\n\0]/;
const MAX_OUTPUT_CHARS = 64_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 120_000;

const REPO_ROOT = path.resolve(process.cwd());

function clampTimeout(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(timeoutMs)));
}

function redactOutput(text: string): string {
  const sliced = text.length > MAX_OUTPUT_CHARS ? text.slice(0, MAX_OUTPUT_CHARS) + "\n...[truncated]" : text;
  return outputDataFirewall.sanitizeResult(sliced).sanitized;
}

function unverifiedResult(
  runner: EngineeringRunnerKind,
  summary: string,
  severity: StructuredDiagnostic["severity"] = "info",
): EngineeringRunResult {
  return {
    runner,
    status: "UNVERIFIED",
    executed: false,
    verified: false,
    exitCode: null,
    durationMs: 0,
    stdout: "",
    stderr: "",
    diagnostics: [
      {
        severity,
        category: runner === "tsc" ? "compiler" : runner === "eslint" || runner === "ruff" ? "lint" : runner === "build" ? "build" : "test",
        message: summary,
      },
    ],
    summary,
  };
}

function blockedResult(
  runner: EngineeringRunnerKind,
  reason: string,
): EngineeringRunResult {
  return {
    runner,
    status: "BLOCKED",
    executed: false,
    verified: false,
    exitCode: null,
    durationMs: 0,
    stdout: "",
    stderr: sanitizeError(reason),
    diagnostics: [
      {
        severity: "error",
        category: "security",
        message: sanitizeError(reason),
      },
    ],
    failureCategory: "SECURITY_BOUNDARY_PROTECTED",
    summary: sanitizeError(reason),
  };
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "");
}

export class EngineeringRunner {
  private _activeChildren = new Set<ChildProcess>();
  private _cachedPythonCmd: string | null | undefined = undefined;
  private _cachedRuffCmd: string | null | undefined = undefined;

  /**
   * Immediately terminates all active child runner processes.
   */
  public cancelActiveRuns(reason = "Cancelled by operator"): number {
    let killed = 0;
    for (const child of this._activeChildren) {
      try {
        (child as any).__myraaCancelReason = reason;
        child.kill("SIGTERM");
        killed++;
      } catch {
        // Ignore already-exited child
      }
    }
    return killed;
  }

  /**
   * Detects applicable runners for the given workspace based on real project files.
   */
  public detectProjectRunners(workspaceRoot: string): {
    available: EngineeringRunnerKind[];
    hasTypeScript: boolean;
    hasPackageJson: boolean;
    hasPython: boolean;
    hasRuff: boolean;
    hasEslint: boolean;
    hasVitest: boolean;
    hasJest: boolean;
  } {
    const root = path.resolve(workspaceRoot);
    assertWithinWorkspace(root, root);

    const hasPackageJson = fs.existsSync(path.join(root, "package.json"));
    const hasTsConfig = fs.existsSync(path.join(root, "tsconfig.json"));
    const hasTsFiles = this.findFilesByExtension(root, [".ts", ".tsx"], 10).length > 0;
    const hasPyFiles = this.findFilesByExtension(root, [".py"], 10).length > 0;
    const hasPytestConfig =
      fs.existsSync(path.join(root, "pytest.ini")) ||
      fs.existsSync(path.join(root, "pyproject.toml"));

    let pkgDeps: Record<string, string> = {};
    let hasBuildScript = false;
    if (hasPackageJson) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));
        pkgDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        hasBuildScript = Boolean(pkg.scripts?.build);
      } catch {
        // Ignore unreadable package.json
      }
    }

    const hasTypeScript = hasTsConfig || hasTsFiles || Boolean(pkgDeps.typescript);
    const hasVitest = Boolean(
      pkgDeps.vitest ||
      fs.existsSync(path.join(root, "vitest.config.ts")) ||
      fs.existsSync(path.join(root, "vitest.config.js")),
    );
    const hasJest = Boolean(
      pkgDeps.jest ||
      fs.existsSync(path.join(root, "jest.config.ts")) ||
      fs.existsSync(path.join(root, "jest.config.js")),
    );
    const hasEslint = Boolean(
      pkgDeps.eslint ||
      fs.existsSync(path.join(root, ".eslintrc.json")) ||
      fs.existsSync(path.join(root, "eslint.config.js")) ||
      fs.existsSync(path.join(root, "eslint.config.mjs")),
    );
    const hasRuff = Boolean(this.resolveRuffCommand() && (hasPyFiles || hasPytestConfig));

    const available: EngineeringRunnerKind[] = [];
    if (hasTypeScript) available.push("tsc");
    if (hasVitest) available.push("vitest");
    if (hasJest) available.push("jest");
    if (hasPytestConfig || hasPyFiles) available.push("pytest");
    if (hasEslint) available.push("eslint");
    if (hasRuff) available.push("ruff");
    if (hasBuildScript || hasTypeScript || hasPyFiles) available.push("build");

    return {
      available,
      hasTypeScript,
      hasPackageJson,
      hasPython: hasPyFiles || hasPytestConfig,
      hasRuff,
      hasEslint,
      hasVitest,
      hasJest,
    };
  }

  /**
   * Executes a single controlled engineering check (zero shell, bounded timeout).
   */
  public async runCheck(
    runner: EngineeringRunnerKind | string,
    workspaceRoot: string,
    options: RunnerExecutionOptions = {},
  ): Promise<EngineeringRunResult> {
    if (!VALID_RUNNERS.has(String(runner))) {
      return blockedResult(
        "build",
        `INVALID_RUNNER: Unsupported runner '${String(runner)}'. Allowed: ${Array.from(VALID_RUNNERS).join(", ")}.`,
      );
    }
    const kind = runner as EngineeringRunnerKind;

    if (emergencyStopCoordinator.isActive()) {
      return blockedResult(kind, "EMERGENCY_STOP_ACTIVE: Engineering check halted.");
    }

    const root = path.resolve(workspaceRoot);
    assertWithinWorkspace(root, root);

    // Validate caller-supplied targetFiles strictly inside workspaceRoot without shell metacharacters
    const safeTargets: string[] = [];
    for (const rawFile of options.targetFiles || []) {
      const clean = String(rawFile || "").trim();
      if (!clean) continue;
      if (UNSAFE_ARG_PATTERN.test(clean) || clean.startsWith("-")) {
        return blockedResult(kind, `UNSAFE_RUNNER_ARGUMENT: Rejected argument '${clean}'.`);
      }
      const abs = assertWithinWorkspace(clean, root);
      safeTargets.push(path.relative(root, abs).replace(/\\/g, "/"));
    }

    const timeoutMs = clampTimeout(options.timeoutMs);

    switch (kind) {
      case "tsc":
        return this.runTypeScriptCheck(root, safeTargets, timeoutMs, options.signal);
      case "vitest":
        return this.runVitest(root, safeTargets, timeoutMs, options.signal);
      case "jest":
        return this.runJest(root, safeTargets, timeoutMs, options.signal);
      case "pytest":
        return this.runPytest(root, safeTargets, timeoutMs, options.signal);
      case "eslint":
        return this.runEslint(root, safeTargets, timeoutMs, options.signal);
      case "ruff":
        return this.runRuff(root, safeTargets, timeoutMs, options.signal);
      case "build":
        return this.runBuild(root, timeoutMs, options.signal);
    }
  }

  /**
   * Executes multiple requested checks sequentially and returns structured per-check results.
   */
  public async runSuite(
    workspaceRoot: string,
    runners: EngineeringRunnerKind[],
    options: RunnerExecutionOptions = {},
  ): Promise<EngineeringRunResult[]> {
    const results: EngineeringRunResult[] = [];
    for (const r of runners) {
      if (emergencyStopCoordinator.isActive()) {
        results.push(blockedResult(r, "EMERGENCY_STOP_ACTIVE: Remaining checks aborted."));
        break;
      }
      if (options.signal?.aborted) {
        results.push({
          ...unverifiedResult(r, "Cancelled prior to check execution."),
          status: "CANCELLED",
          cancelled: true,
        });
        break;
      }
      const res = await this.runCheck(r, workspaceRoot, options);
      results.push(res);
    }
    return results;
  }

  // ── Individual Runner Implementations ────────────────────────────────────

  private async runTypeScriptCheck(
    root: string,
    targetFiles: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<EngineeringRunResult> {
    const tscScript = this.resolveNodePackageBin(root, "typescript/bin/tsc");
    if (!tscScript) {
      return unverifiedResult("tsc", "TypeScript compiler binary not installed; tsc check UNVERIFIED.");
    }

    const hasTsConfig = fs.existsSync(path.join(root, "tsconfig.json"));
    const args: string[] = [tscScript, "--noEmit", "--pretty", "false"];
    if (hasTsConfig && targetFiles.length === 0) {
      args.push("-p", "tsconfig.json");
    } else if (hasTsConfig && targetFiles.length > 0) {
      // TypeScript `--noEmit -p tsconfig.json` verifies full project graph
      args.push("-p", "tsconfig.json");
    } else {
      const tsFiles = targetFiles.length > 0 ? targetFiles : this.findFilesByExtension(root, [".ts", ".tsx"], 40);
      if (tsFiles.length === 0) {
        return unverifiedResult("tsc", "No tsconfig.json or .ts/.tsx files found; tsc check UNVERIFIED.");
      }
      args.push("--skipLibCheck", "--target", "ES2022", "--moduleResolution", "bundler", ...tsFiles);
    }

    const execRes = await this.spawnControlled("tsc", process.execPath, args, root, timeoutMs, signal);
    if (execRes.timedOut || execRes.cancelled || execRes.status === "BLOCKED") {
      return execRes;
    }

    const diagnostics = this.parseTscDiagnostics(`${execRes.stdout}\n${execRes.stderr}`);
    const passed = execRes.exitCode === 0;
    const failureClass = passed
      ? undefined
      : failureClassifier.classify({
          errorMessage: execRes.stderr,
          stdout: execRes.stdout,
          exitCode: execRes.exitCode ?? 1,
          operation: "tsc --noEmit",
        });

    return {
      ...execRes,
      status: passed ? "PASSED" : "FAILED",
      executed: true,
      verified: passed,
      diagnostics,
      failureCategory: failureClass?.errorType,
      summary: passed
        ? `TypeScript tsc --noEmit passed (exit code 0, ${execRes.durationMs}ms).`
        : `TypeScript tsc --noEmit failed with ${diagnostics.length || 1} error(s) (exit code ${execRes.exitCode}).`,
    };
  }

  private async runVitest(
    root: string,
    targetFiles: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<EngineeringRunResult> {
    const vitestMjs = this.resolveNodePackageBin(root, "vitest/vitest.mjs");
    if (!vitestMjs) {
      return unverifiedResult("vitest", "Vitest binary not installed; test run UNVERIFIED.");
    }

    const args = [vitestMjs, "run", "--root", root, "--no-file-parallelism", "--no-color", ...targetFiles];
    const cleanEnv = { ...process.env };
    delete cleanEnv.VITEST;
    delete cleanEnv.VITEST_POOL_ID;
    delete cleanEnv.VITEST_WORKER_ID;

    const execRes = await this.spawnControlled(
      "vitest",
      process.execPath,
      args,
      root,
      timeoutMs,
      signal,
      cleanEnv,
    );
    if (execRes.timedOut || execRes.cancelled || execRes.status === "BLOCKED") {
      return execRes;
    }

    const combined = stripAnsi(`${execRes.stdout}\n${execRes.stderr}`);
    const counts = this.parseVitestOrJestCounts(combined);
    const diagnostics = this.parseTestDiagnostics(combined, "vitest");
    const hasFailedCount = (counts.failed ?? 0) > 0 || (counts.errors ?? 0) > 0;
    const executedZero = counts.total === 0;
    const passed = execRes.exitCode === 0 && !hasFailedCount && !executedZero;

    const failureClass = passed
      ? undefined
      : failureClassifier.classify({
          errorMessage: execRes.stderr,
          stdout: execRes.stdout,
          exitCode: execRes.exitCode ?? 1,
          operation: "vitest run",
        });

    return {
      ...execRes,
      status: executedZero && execRes.exitCode === 0 ? "UNVERIFIED" : passed ? "PASSED" : "FAILED",
      executed: !executedZero,
      verified: passed,
      counts,
      diagnostics,
      failureCategory: failureClass?.errorType,
      summary: executedZero
        ? "Vitest discovered 0 tests; status UNVERIFIED."
        : passed
          ? `Vitest passed: ${counts.passed ?? "?"} passed, ${counts.failed ?? 0} failed (${execRes.durationMs}ms).`
          : `Vitest failed: ${counts.failed ?? 1} failed, ${counts.passed ?? 0} passed (exit code ${execRes.exitCode}).`,
    };
  }

  private async runJest(
    root: string,
    targetFiles: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<EngineeringRunResult> {
    const jestBin = this.resolveNodePackageBin(root, "jest/bin/jest.js");
    if (!jestBin) {
      return unverifiedResult("jest", "Jest binary not installed; jest run UNVERIFIED.");
    }

    const args = [jestBin, "--ci", "--colors=false", "--runInBand", ...targetFiles];
    const execRes = await this.spawnControlled("jest", process.execPath, args, root, timeoutMs, signal);
    if (execRes.timedOut || execRes.cancelled || execRes.status === "BLOCKED") {
      return execRes;
    }

    const combined = stripAnsi(`${execRes.stdout}\n${execRes.stderr}`);
    const counts = this.parseVitestOrJestCounts(combined);
    const diagnostics = this.parseTestDiagnostics(combined, "jest");
    const passed = execRes.exitCode === 0 && (counts.failed ?? 0) === 0;

    return {
      ...execRes,
      status: passed ? "PASSED" : "FAILED",
      executed: true,
      verified: passed,
      counts,
      diagnostics,
      failureCategory: passed
        ? undefined
        : failureClassifier.classify({
            errorMessage: execRes.stderr,
            stdout: execRes.stdout,
            exitCode: execRes.exitCode ?? 1,
            operation: "jest",
          }).errorType,
      summary: passed
        ? `Jest passed: ${counts.passed ?? "?"} passed (${execRes.durationMs}ms).`
        : `Jest failed (exit code ${execRes.exitCode}).`,
    };
  }

  private async runPytest(
    root: string,
    targetFiles: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<EngineeringRunResult> {
    const pyCmd = this.resolvePythonCommand();
    if (!pyCmd) {
      return unverifiedResult("pytest", "Python executable unavailable; pytest run UNVERIFIED.");
    }

    const args = ["-m", "pytest", "-v", "--tb=short", ...targetFiles];
    const execRes = await this.spawnControlled("pytest", pyCmd, args, root, timeoutMs, signal);
    if (execRes.timedOut || execRes.cancelled || execRes.status === "BLOCKED") {
      return execRes;
    }

    const combined = stripAnsi(`${execRes.stdout}\n${execRes.stderr}`);
    const counts = this.parsePytestCounts(combined);
    const diagnostics = this.parsePytestDiagnostics(combined);

    // Exit code 5 in pytest means "no tests collected"
    if (execRes.exitCode === 5) {
      return {
        ...execRes,
        status: "UNVERIFIED",
        executed: false,
        verified: false,
        counts,
        diagnostics,
        summary: "Pytest collected 0 tests (exit code 5); status UNVERIFIED.",
      };
    }

    const hasFailures = (counts.failed ?? 0) > 0 || (counts.errors ?? 0) > 0;
    const passed = execRes.exitCode === 0 && !hasFailures;

    return {
      ...execRes,
      status: passed ? "PASSED" : "FAILED",
      executed: true,
      verified: passed,
      counts,
      diagnostics,
      failureCategory: passed
        ? undefined
        : failureClassifier.classify({
            errorMessage: execRes.stderr,
            stdout: execRes.stdout,
            exitCode: execRes.exitCode ?? 1,
            operation: "pytest",
          }).errorType,
      summary: passed
        ? `Pytest passed: ${counts.passed ?? 0} passed (${execRes.durationMs}ms).`
        : `Pytest failed: ${counts.failed ?? 0} failed, ${counts.errors ?? 0} errors (exit code ${execRes.exitCode}).`,
    };
  }

  private async runEslint(
    root: string,
    targetFiles: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<EngineeringRunResult> {
    const eslintBin = this.resolveNodePackageBin(root, "eslint/bin/eslint.js");
    if (!eslintBin) {
      return unverifiedResult("eslint", "ESLint binary not installed in workspace; lint check UNVERIFIED.");
    }

    const targets = targetFiles.length > 0 ? targetFiles : ["."];
    const args = [eslintBin, "--format", "json", ...targets];
    const execRes = await this.spawnControlled("eslint", process.execPath, args, root, timeoutMs, signal);
    if (execRes.timedOut || execRes.cancelled || execRes.status === "BLOCKED") {
      return execRes;
    }

    const diagnostics = this.parseEslintJson(execRes.stdout, execRes.stderr);
    const errorCount = diagnostics.filter((d) => d.severity === "error").length;
    const passed = execRes.exitCode === 0 && errorCount === 0;

    return {
      ...execRes,
      status: passed ? "PASSED" : "FAILED",
      executed: true,
      verified: passed,
      diagnostics,
      failureCategory: passed ? undefined : "LINT_ERROR",
      summary: passed
        ? `ESLint passed with 0 errors (${execRes.durationMs}ms).`
        : `ESLint reported ${errorCount || diagnostics.length || 1} issue(s) (exit code ${execRes.exitCode}).`,
    };
  }

  private async runRuff(
    root: string,
    targetFiles: string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<EngineeringRunResult> {
    const ruffCmd = this.resolveRuffCommand();
    if (!ruffCmd) {
      return unverifiedResult("ruff", "Ruff linter executable not installed; lint check UNVERIFIED.");
    }

    const pyTargets =
      targetFiles.length > 0
        ? targetFiles
        : this.findFilesByExtension(root, [".py"], 100);
    if (pyTargets.length === 0) {
      return unverifiedResult("ruff", "No Python files found in workspace; ruff lint UNVERIFIED.");
    }

    const args = ["check", "--output-format", "json", ...pyTargets];
    const execRes = await this.spawnControlled("ruff", ruffCmd, args, root, timeoutMs, signal);
    if (execRes.timedOut || execRes.cancelled || execRes.status === "BLOCKED") {
      return execRes;
    }

    const diagnostics = this.parseRuffJson(execRes.stdout, execRes.stderr);
    const passed = execRes.exitCode === 0 && diagnostics.length === 0;

    return {
      ...execRes,
      status: passed ? "PASSED" : "FAILED",
      executed: true,
      verified: passed,
      diagnostics,
      failureCategory: passed ? undefined : "LINT_ERROR",
      summary: passed
        ? `Ruff lint passed across ${pyTargets.length} Python file(s) (${execRes.durationMs}ms).`
        : `Ruff reported ${diagnostics.length || 1} lint violation(s) (exit code ${execRes.exitCode}).`,
    };
  }

  private async runBuild(
    root: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<EngineeringRunResult> {
    const pkgPath = path.join(root, "package.json");
    if (fs.existsSync(pkgPath)) {
      let buildScript = "";
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
        buildScript = typeof pkg.scripts?.build === "string" ? pkg.scripts.build.trim() : "";
      } catch (err: any) {
        return {
          ...unverifiedResult("build", `Failed to parse package.json: ${err?.message || err}`, "error"),
          status: "FAILED",
          executed: true,
          failureCategory: "BUILD_ERROR",
        };
      }

      if (buildScript) {
        // Reject unsafe shell constructs strictly; only run recognized safe build substeps with shell: false
        if (/[;|`$<>\r\n\0]/.test(buildScript)) {
          return blockedResult(
            "build",
            `UNSAFE_BUILD_SCRIPT: Build script contains disallowed shell operators.`,
          );
        }
        const subCommands = buildScript.split("&&").map((s) => s.trim()).filter(Boolean);
        const startTime = Date.now();
        let combinedOut = "";
        let combinedErr = "";

        for (const cmd of subCommands) {
          const tokens = cmd.split(/\s+/);
          const exe = tokens[0];
          const cmdArgs = tokens.slice(1);
          let resolvedBin: string | null = null;
          let spawnArgs: string[] = [];

          if (exe === "tsc") {
            resolvedBin = this.resolveNodePackageBin(root, "typescript/bin/tsc");
            if (!resolvedBin) return unverifiedResult("build", "TypeScript compiler missing for build script.");
            spawnArgs = [resolvedBin, ...cmdArgs];
          } else if (exe === "vite") {
            resolvedBin = this.resolveNodePackageBin(root, "vite/bin/vite.js");
            if (!resolvedBin) return unverifiedResult("build", "Vite CLI missing for build script.");
            spawnArgs = [resolvedBin, ...cmdArgs];
          } else if (exe === "esbuild") {
            resolvedBin = this.resolveNodePackageBin(root, "esbuild/bin/esbuild");
            if (!resolvedBin) return unverifiedResult("build", "esbuild CLI missing for build script.");
            spawnArgs = [resolvedBin, ...cmdArgs];
          } else {
            return unverifiedResult(
              "build",
              `Build command '${exe}' is outside controlled runner binaries; build check UNVERIFIED.`,
            );
          }

          const stepRes = await this.spawnControlled(
            "build",
            process.execPath,
            spawnArgs,
            root,
            timeoutMs,
            signal,
          );
          combinedOut += stepRes.stdout;
          combinedErr += stepRes.stderr;

          if (!stepRes.verified) {
            const diags = [
              ...this.parseTscDiagnostics(`${stepRes.stdout}\n${stepRes.stderr}`),
              ...stepRes.diagnostics,
            ];
            return {
              ...stepRes,
              stdout: redactOutput(combinedOut),
              stderr: redactOutput(combinedErr),
              durationMs: Date.now() - startTime,
              diagnostics: diags,
              failureCategory:
                stepRes.failureCategory ||
                failureClassifier.classify({
                  errorMessage: stepRes.stderr,
                  stdout: stepRes.stdout,
                  exitCode: stepRes.exitCode ?? 1,
                  operation: `build (${cmd})`,
                }).errorType,
            };
          }
        }

        return {
          runner: "build",
          status: "PASSED",
          executed: true,
          verified: true,
          exitCode: 0,
          durationMs: Date.now() - startTime,
          stdout: redactOutput(combinedOut),
          stderr: redactOutput(combinedErr),
          diagnostics: [],
          summary: `Project build succeeded across ${subCommands.length} step(s) (exit code 0).`,
        };
      }
    }

    // Fallback: TypeScript compile check or Python syntax compilation if applicable
    if (fs.existsSync(path.join(root, "tsconfig.json"))) {
      const tscRes = await this.runTypeScriptCheck(root, [], timeoutMs, signal);
      return {
        ...tscRes,
        runner: "build",
        summary: tscRes.summary.replace("TypeScript tsc --noEmit", "Project TypeScript build"),
      };
    }

    const pyFiles = this.findFilesByExtension(root, [".py"], 50);
    if (pyFiles.length > 0) {
      const pyCmd = this.resolvePythonCommand();
      if (!pyCmd) {
        return unverifiedResult("build", "Python executable missing for py_compile build; UNVERIFIED.");
      }
      const execRes = await this.spawnControlled(
        "build",
        pyCmd,
        ["-m", "py_compile", ...pyFiles],
        root,
        timeoutMs,
        signal,
      );
      if (execRes.timedOut || execRes.cancelled || execRes.status === "BLOCKED") return execRes;
      const passed = execRes.exitCode === 0;
      return {
        ...execRes,
        status: passed ? "PASSED" : "FAILED",
        executed: true,
        verified: passed,
        diagnostics: passed ? [] : this.parsePytestDiagnostics(`${execRes.stdout}\n${execRes.stderr}`),
        failureCategory: passed ? undefined : "BUILD_ERROR",
        summary: passed
          ? `Python syntax build (py_compile) passed across ${pyFiles.length} file(s).`
          : `Python syntax build failed (exit code ${execRes.exitCode}).`,
      };
    }

    return unverifiedResult("build", "No build configuration (package.json/tsconfig/Python) detected; build UNVERIFIED.");
  }

  // ── Controlled Subprocess Execution ──────────────────────────────────────

  private spawnControlled(
    runner: EngineeringRunnerKind,
    binary: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
    envOverride?: NodeJS.ProcessEnv,
  ): Promise<EngineeringRunResult> {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let stdout = "";
      let stderr = "";

      if (signal?.aborted) {
        resolve({
          ...unverifiedResult(runner, "Cancelled before subprocess launch."),
          status: "CANCELLED",
          cancelled: true,
        });
        return;
      }

      if (emergencyStopCoordinator.isActive()) {
        resolve(blockedResult(runner, "EMERGENCY_STOP_ACTIVE: Subprocess launch blocked."));
        return;
      }

      let child: ChildProcess;
      try {
        child = spawn(binary, args, {
          cwd,
          shell: false,
          windowsHide: true,
          env: envOverride ?? process.env,
        });
      } catch (spawnErr: any) {
        resolve({
          runner,
          status: "FAILED",
          executed: false,
          verified: false,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          stdout: "",
          stderr: sanitizeError(spawnErr?.message || spawnErr),
          diagnostics: [
            {
              severity: "error",
              category: "runtime",
              message: `Failed to spawn ${runner}: ${sanitizeError(spawnErr?.message || spawnErr)}`,
            },
          ],
          failureCategory: "NOT_FOUND",
          summary: `Failed to spawn '${runner}' runner.`,
        });
        return;
      }

      this._activeChildren.add(child);

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(emergencyTimer);
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        this._activeChildren.delete(child);

        const cancelReason = (child as any).__myraaCancelReason as string | undefined;
        if (cancelReason) cancelled = true;

        const durationMs = Date.now() - startedAt;
        if (emergencyStopCoordinator.isActive()) {
          resolve({
            runner,
            status: "BLOCKED",
            executed: true,
            verified: false,
            exitCode: code,
            durationMs,
            stdout: redactOutput(stdout),
            stderr: redactOutput(stderr || "Aborted by Emergency Stop"),
            cancelled: true,
            diagnostics: [
              { severity: "error", category: "security", message: "Halted by Emergency Stop." },
            ],
            failureCategory: "SECURITY_BOUNDARY_PROTECTED",
            summary: `${runner} halted by Emergency Stop after ${durationMs}ms.`,
          });
          return;
        }

        if (timedOut) {
          resolve({
            runner,
            status: "TIMEOUT",
            executed: true,
            verified: false,
            exitCode: code,
            durationMs,
            stdout: redactOutput(stdout),
            stderr: redactOutput(stderr),
            timedOut: true,
            diagnostics: [
              {
                severity: "error",
                category: "runtime",
                message: `Runner '${runner}' timed out after ${timeoutMs}ms.`,
              },
            ],
            failureCategory: "TIMEOUT",
            summary: `Runner '${runner}' timed out after ${timeoutMs}ms.`,
          });
          return;
        }

        if (cancelled) {
          resolve({
            runner,
            status: "CANCELLED",
            executed: true,
            verified: false,
            exitCode: code,
            durationMs,
            stdout: redactOutput(stdout),
            stderr: redactOutput(stderr),
            cancelled: true,
            diagnostics: [
              {
                severity: "warning",
                category: "runtime",
                message: cancelReason || `Runner '${runner}' cancelled by signal.`,
              },
            ],
            summary: `Runner '${runner}' cancelled after ${durationMs}ms.`,
          });
          return;
        }

        resolve({
          runner,
          status: code === 0 ? "PASSED" : "FAILED",
          executed: true,
          verified: code === 0,
          exitCode: code,
          durationMs,
          stdout: redactOutput(stdout),
          stderr: redactOutput(stderr),
          diagnostics: [],
          summary: `${runner} exited with code ${code}`,
        });
      };

      const terminateChild = () => {
        try {
          child.kill("SIGTERM");
          setTimeout(() => {
            try {
              if (!settled) child.kill("SIGKILL");
            } catch {
              // Already exited
            }
          }, 400).unref?.();
        } catch {
          // Ignore kill errors
        }
      };

      const onAbort = () => {
        cancelled = true;
        terminateChild();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);

      const emergencyTimer = setInterval(() => {
        if (emergencyStopCoordinator.isActive()) {
          cancelled = true;
          terminateChild();
        }
      }, 100);

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_CHARS * 2) {
          stdout += chunk.toString("utf-8");
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_OUTPUT_CHARS * 2) {
          stderr += chunk.toString("utf-8");
        }
      });

      child.on("error", (err) => {
        stderr += `\n${err.message}`;
        finish(1);
      });

      child.on("close", (code) => {
        finish(code);
      });
    });
  }

  // ── Structured Diagnostic Parsers ────────────────────────────────────────

  public parseTscDiagnostics(output: string): StructuredDiagnostic[] {
    const clean = stripAnsi(output);
    const diags: StructuredDiagnostic[] = [];
    const reParen = /^([^\r\n(]+)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/gm;
    const reColon = /^([^\r\n:]+):(\d+):(\d+)\s*-\s*(error|warning)\s+(TS\d+):\s*(.+)$/gm;

    for (const re of [reParen, reColon]) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(clean)) !== null) {
        const code = m[5];
        const msg = m[6].trim();
        const isDep = code === "TS2307" || /cannot find module/i.test(msg);
        diags.push({
          filePath: m[1].trim().replace(/\\/g, "/"),
          line: parseInt(m[2], 10),
          column: parseInt(m[3], 10),
          code,
          severity: m[4] === "warning" ? "warning" : "error",
          category: isDep ? "dependency" : "compiler",
          message: `${code}: ${msg}`,
        });
      }
    }
    return diags;
  }

  private parseVitestOrJestCounts(output: string): EngineeringTestCounts {
    const counts: EngineeringTestCounts = {};
    // Vitest: "Tests  1 failed | 2 passed (3)" or "Tests  3 passed (3)"
    const vitestMatch = /Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(?:(\d+)\s+passed)?(?:\s*\|\s*(\d+)\s+skipped)?\s*\((\d+)\)/i.exec(output);
    if (vitestMatch) {
      counts.failed = vitestMatch[1] ? parseInt(vitestMatch[1], 10) : 0;
      counts.passed = vitestMatch[2] ? parseInt(vitestMatch[2], 10) : 0;
      counts.skipped = vitestMatch[3] ? parseInt(vitestMatch[3], 10) : 0;
      counts.total = parseInt(vitestMatch[4], 10);
      return counts;
    }
    // Jest: "Tests: 1 failed, 2 passed, 3 total"
    const jestMatch = /Tests:\s*(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+skipped,\s*)?(?:(\d+)\s+passed,\s*)?(\d+)\s+total/i.exec(output);
    if (jestMatch) {
      counts.failed = jestMatch[1] ? parseInt(jestMatch[1], 10) : 0;
      counts.skipped = jestMatch[2] ? parseInt(jestMatch[2], 10) : 0;
      counts.passed = jestMatch[3] ? parseInt(jestMatch[3], 10) : 0;
      counts.total = parseInt(jestMatch[4], 10);
    }
    return counts;
  }

  private parseTestDiagnostics(output: string, runnerName: string): StructuredDiagnostic[] {
    const diags: StructuredDiagnostic[] = [];
    const lines = output.split(/\r?\n/);
    const traceRe = /(?:❯|at\s+.*?\(?)\s*([^\s():]+\.[tj]sx?):(\d+):(\d+)/;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^(?:FAIL|×)\s+/.test(line.trim())) {
        const snippet = lines.slice(i, Math.min(lines.length, i + 8)).join("\n");
        const loc = traceRe.exec(snippet);
        diags.push({
          filePath: loc ? loc[1].replace(/\\/g, "/") : undefined,
          line: loc ? parseInt(loc[2], 10) : undefined,
          column: loc ? parseInt(loc[3], 10) : undefined,
          severity: "error",
          category: /cannot find module|err_module_not_found/i.test(snippet) ? "dependency" : "test",
          message: line.trim(),
          stackTrace: snippet.slice(0, 600),
        });
      }
    }

    if (diags.length === 0 && /cannot find module|err_module_not_found/i.test(output)) {
      diags.push({
        severity: "error",
        category: "dependency",
        message: `${runnerName}: Missing dependency/module during test execution.`,
        stackTrace: output.slice(0, 600),
      });
    }
    return diags;
  }

  private parsePytestCounts(output: string): EngineeringTestCounts {
    const passed = /(\d+)\s+passed/i.exec(output);
    const failed = /(\d+)\s+failed/i.exec(output);
    const skipped = /(\d+)\s+skipped/i.exec(output);
    const errors = /(\d+)\s+errors?/i.exec(output);
    const p = passed ? parseInt(passed[1], 10) : 0;
    const f = failed ? parseInt(failed[1], 10) : 0;
    const s = skipped ? parseInt(skipped[1], 10) : 0;
    const e = errors ? parseInt(errors[1], 10) : 0;
    return { passed: p, failed: f, skipped: s, errors: e, total: p + f + s + e };
  }

  private parsePytestDiagnostics(output: string): StructuredDiagnostic[] {
    const diags: StructuredDiagnostic[] = [];
    const failRe = /^FAILED\s+([^\s:]+)::([^\s]+)(?:\s*-\s*(.+))?$/gm;
    const lineRe = /^([^\s:]+\.py):(\d+):\s*(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = failRe.exec(output)) !== null) {
      diags.push({
        filePath: m[1].replace(/\\/g, "/"),
        severity: "error",
        category: /ModuleNotFoundError|ImportError/i.test(m[3] || "") ? "dependency" : "test",
        message: `${m[2]} failed${m[3] ? `: ${m[3]}` : ""}`,
      });
    }
    while ((m = lineRe.exec(output)) !== null) {
      const msg = m[3].trim();
      diags.push({
        filePath: m[1].replace(/\\/g, "/"),
        line: parseInt(m[2], 10),
        severity: "error",
        category: /SyntaxError/i.test(msg) ? "compiler" : /ModuleNotFoundError|ImportError/i.test(msg) ? "dependency" : "test",
        message: msg,
      });
    }
    return diags;
  }

  private parseEslintJson(stdout: string, stderr: string): StructuredDiagnostic[] {
    try {
      const parsed = JSON.parse(stdout || "[]") as Array<{
        filePath: string;
        messages: Array<{ line?: number; column?: number; severity: number; ruleId?: string; message: string }>;
      }>;
      const out: StructuredDiagnostic[] = [];
      for (const fileEntry of parsed) {
        for (const msg of fileEntry.messages || []) {
          out.push({
            filePath: fileEntry.filePath.replace(/\\/g, "/"),
            line: msg.line,
            column: msg.column,
            code: msg.ruleId || undefined,
            severity: msg.severity >= 2 ? "error" : "warning",
            category: "lint",
            message: msg.message,
          });
        }
      }
      return out;
    } catch {
      if (stderr.trim()) {
        return [{ severity: "error", category: "lint", message: stderr.trim().slice(0, 400) }];
      }
      return [];
    }
  }

  private parseRuffJson(stdout: string, stderr: string): StructuredDiagnostic[] {
    try {
      const items = JSON.parse(stdout || "[]") as Array<{
        code?: string;
        message?: string;
        filename?: string;
        location?: { row?: number; column?: number };
      }>;
      return items.map((item) => ({
        filePath: item.filename ? item.filename.replace(/\\/g, "/") : undefined,
        line: item.location?.row,
        column: item.location?.column,
        code: item.code,
        severity: "error" as const,
        category: "lint" as const,
        message: `${item.code || "RUFF"}: ${item.message || "Lint violation"}`,
      }));
    } catch {
      if (stderr.trim()) {
        return [{ severity: "error", category: "lint", message: stderr.trim().slice(0, 400) }];
      }
      return [];
    }
  }

  // ── Binary & Workspace Helpers ───────────────────────────────────────────

  private resolveNodePackageBin(workspaceRoot: string, relBinPath: string): string | null {
    const local = path.join(workspaceRoot, "node_modules", relBinPath);
    if (fs.existsSync(local)) return local;
    const repo = path.join(REPO_ROOT, "node_modules", relBinPath);
    if (fs.existsSync(repo)) return repo;
    return null;
  }

  private resolvePythonCommand(): string | null {
    if (this._cachedPythonCmd !== undefined) return this._cachedPythonCmd;
    const candidates = [process.env.SORA_PYTHON, process.env.PYTHON, "python", "python3"].filter(
      (v): v is string => Boolean(v && v.trim()),
    );
    for (const cmd of candidates) {
      try {
        execFileSync(cmd, ["--version"], {
          encoding: "utf-8",
          timeout: 3000,
          stdio: "pipe",
          windowsHide: true,
        });
        this._cachedPythonCmd = cmd;
        return cmd;
      } catch {
        // Try next
      }
    }
    this._cachedPythonCmd = null;
    return null;
  }

  private resolveRuffCommand(): string | null {
    if (this._cachedRuffCmd !== undefined) return this._cachedRuffCmd;
    for (const cmd of ["ruff"]) {
      try {
        execFileSync(cmd, ["--version"], {
          encoding: "utf-8",
          timeout: 3000,
          stdio: "pipe",
          windowsHide: true,
        });
        this._cachedRuffCmd = cmd;
        return cmd;
      } catch {
        // Missing
      }
    }
    this._cachedRuffCmd = null;
    return null;
  }

  private findFilesByExtension(root: string, exts: string[], limit: number): string[] {
    const extSet = new Set(exts.map((e) => e.toLowerCase()));
    const ignored = new Set(["node_modules", ".git", "dist", "build", "__pycache__", ".venv", "venv"]);
    const results: string[] = [];
    const queue: string[] = [root];

    while (queue.length > 0 && results.length < limit) {
      const dir = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (results.length >= limit) break;
        if (entry.isDirectory()) {
          if (!ignored.has(entry.name) && !entry.name.startsWith(".")) {
            queue.push(path.join(dir, entry.name));
          }
        } else if (entry.isFile()) {
          if (extSet.has(path.extname(entry.name).toLowerCase())) {
            results.push(path.relative(root, path.join(dir, entry.name)).replace(/\\/g, "/"));
          }
        }
      }
    }
    return results;
  }
}

export const engineeringRunner = new EngineeringRunner();
