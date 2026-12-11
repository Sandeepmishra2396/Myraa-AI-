/**
 * MYRAA — Phase 23 & Phase 16.3: Autonomous Coding Engineer
 * ProjectSubsystemDetector
 *
 * Implements Phase A (Understand) using real repository evidence:
 *   - Project discovery & root determination (workspace-bounded)
 *   - Architecture detection & module discovery from actual files on disk
 *   - Authentication / API / database / UI / test subsystem discovery
 *   - Scoped file selection informed by real files and AST symbol intelligence
 */

import path from "path";
import fs from "fs";
import {
  assertWithinWorkspace,
  isPathWithinWorkspace,
} from "../security/PermissionManager.ts";
import { BINARY_EXTENSIONS } from "../projects/ProjectScanner.ts";
import {
  isIgnoredDirectoryName,
  isProtectedSecretPath,
  projectAstIndexer,
} from "../projects/ProjectAstIndexer.ts";

export interface SubsystemInfo {
  name: string;
  type: "AUTH" | "API" | "DATABASE" | "UI" | "CORE" | "CONFIG" | "TEST";
  entryFiles: string[];
  description: string;
  riskLevel: "LOW" | "MEDIUM" | "HIGH";
}

export interface DiscoveredProject {
  projectName: string;
  projectRoot: string;
  projectType: string;
  architectureLayers: string[];
  subsystems: SubsystemInfo[];
  relevantFiles: string[];
  configFiles: string[];
  testFiles: string[];
}

const KNOWN_CONFIG_FILES = [
  "package.json",
  "tsconfig.json",
  "vite.config.ts",
  "vitest.config.ts",
  "pyproject.toml",
  "requirements.txt",
  "pytest.ini",
  "Dockerfile",
];

export class ProjectSubsystemDetector {
  /**
   * Understands project architecture from actual repository evidence and selects
   * only scoped, relevant files.
   */
  public discoverProject(
    goal: string,
    targetProject?: string,
    targetFile?: string,
    workspaceRoot?: string,
  ): DiscoveredProject {
    const rawGoal = (goal || "").toLowerCase();
    const projectName = targetProject || this._inferProjectName(goal);
    const projectRoot = path.resolve(workspaceRoot || process.cwd());
    assertWithinWorkspace(projectRoot, projectRoot);

    const files = this._scanRepositoryFiles(projectRoot, 5, 600);
    const lowerToActual = new Map<string, string>();
    for (const f of files) {
      lowerToActual.set(f.toLowerCase(), f);
    }

    const pickExisting = (candidates: string[], limit = 4): string[] => {
      const picked: string[] = [];
      for (const candidate of candidates) {
        const hit = lowerToActual.get(candidate.toLowerCase());
        if (hit && !picked.includes(hit)) {
          picked.push(hit);
          if (picked.length >= limit) break;
        }
      }
      return picked;
    };

    const matchFiles = (pattern: RegExp, limit = 5): string[] => {
      const hits: string[] = [];
      for (const f of files) {
        if (pattern.test(f)) {
          hits.push(f);
          if (hits.length >= limit) break;
        }
      }
      return hits;
    };

    const projectType = this._detectProjectType(projectRoot, files);
    const configFiles = KNOWN_CONFIG_FILES.filter((c) => lowerToActual.has(c.toLowerCase()));
    const testFiles = matchFiles(/(?:^tests\/|__tests__\/|\.(?:test|spec)\.[tj]sx?$|\/test_[^/]+\.py$|^test_[^/]+\.py$)/i, 12);
    const architectureLayers = this._detectArchitectureLayers(files);

    // Determine relevant subsystem signals from goal
    const isAuth = /\b(auth|login|signin|jwt|session|token|password|credential|rbac|security|permission|qyrox)\b/i.test(rawGoal);
    const isDb = /\b(database|db|migration|query|sql|prisma|store|sqlite|memory|persistence)\b/i.test(rawGoal);
    const isApi = /\b(api|route|endpoint|gateway|http|server|websocket)\b/i.test(rawGoal);
    const isUi = /\b(ui|frontend|react|component|panel|dashboard|hud|css)\b/i.test(rawGoal);
    const isTest = /\b(test|spec|coverage|vitest|pytest|jest)\b/i.test(rawGoal);

    const subsystems: SubsystemInfo[] = [];

    if (isAuth) {
      const authFiles = [
        ...pickExisting(
          [
            "backend/security/SecurityPolicyEngine.ts",
            "backend/security/PermissionManager.ts",
            "backend/security/SecurityRiskEngine.ts",
            "backend/security/RbacManager.ts",
            "desktop_agent/security.py",
          ],
          5,
        ),
        ...matchFiles(/(?:auth|security|rbac|permission|token|session)/i, 5),
      ];
      const uniqueAuth = Array.from(new Set(authFiles)).slice(0, 5);
      if (uniqueAuth.length > 0) {
        subsystems.push({
          name: "Authentication & Security Subsystem",
          type: "AUTH",
          entryFiles: uniqueAuth,
          description: "Handles authentication, RBAC permissions, security policies, and session boundaries.",
          riskLevel: "HIGH",
        });
      }
    }

    if (isDb) {
      const dbFiles = [
        ...pickExisting(
          [
            "backend/memory/MemoryStore.ts",
            "backend/memory/MemoryManager.ts",
            "backend/projects/ProjectStore.ts",
            "prisma/schema.prisma",
          ],
          4,
        ),
        ...matchFiles(/(?:db|store|schema|migration|sqlite|postgres|memory)/i, 4),
      ];
      const uniqueDb = Array.from(new Set(dbFiles)).slice(0, 4);
      if (uniqueDb.length > 0) {
        subsystems.push({
          name: "Database & Persistence Subsystem",
          type: "DATABASE",
          entryFiles: uniqueDb,
          description: "Manages persistent state, stores, and structured data access.",
          riskLevel: "HIGH",
        });
      }
    }

    if (isApi) {
      const apiFiles = [
        ...pickExisting(
          [
            "backend/gateway/HttpGateway.ts",
            "backend/server.ts",
            "desktop_agent/main.py",
          ],
          4,
        ),
        ...matchFiles(/(?:gateway|route|controller|server)\.[tj]sx?$/i, 4),
      ];
      const uniqueApi = Array.from(new Set(apiFiles)).slice(0, 4);
      if (uniqueApi.length > 0) {
        subsystems.push({
          name: "API & Gateway Subsystem",
          type: "API",
          entryFiles: uniqueApi,
          description: "HTTP REST routes, live sockets, and backend request orchestration.",
          riskLevel: "MEDIUM",
        });
      }
    }

    if (isUi) {
      const uiFiles = [
        ...pickExisting(["frontend/App.tsx", "frontend/main.tsx"], 3),
        ...matchFiles(/^(?:frontend|src\/components)\/.*\.(?:tsx|jsx|ts)$/i, 4),
      ];
      const uniqueUi = Array.from(new Set(uiFiles)).slice(0, 4);
      if (uniqueUi.length > 0) {
        subsystems.push({
          name: "Frontend UI Subsystem",
          type: "UI",
          entryFiles: uniqueUi,
          description: "Interactive UI panels, dashboards, and state views.",
          riskLevel: "LOW",
        });
      }
    }

    if (isTest && testFiles.length > 0) {
      subsystems.push({
        name: "Test Subsystem",
        type: "TEST",
        entryFiles: testFiles.slice(0, 4),
        description: "Test execution suites and verification fixtures.",
        riskLevel: "LOW",
      });
    }

    if (subsystems.length === 0) {
      const coreFiles = [
        ...pickExisting(
          [
            "backend/server.ts",
            "server.ts",
            "frontend/App.tsx",
            "desktop_agent/main.py",
            "electron/main.cjs",
            "main.py",
            "src/index.ts",
          ],
          4,
        ),
        ...files.filter((f) => /\.(?:ts|tsx|js|jsx|py)$/i.test(f)).slice(0, 4),
      ];
      subsystems.push({
        name: "Core Application Subsystem",
        type: "CORE",
        entryFiles: Array.from(new Set(coreFiles)).slice(0, 4),
        description: "Application runtime lifecycle and entrypoint dispatchers.",
        riskLevel: "MEDIUM",
      });
    }

    // Scoped file selection: real files only (bounded < 10)
    const relevantSet = new Set<string>();
    if (targetFile) {
      const resolvedTarget = path.isAbsolute(targetFile)
        ? path.resolve(targetFile)
        : path.resolve(projectRoot, targetFile);
      if (isPathWithinWorkspace(resolvedTarget, projectRoot)) {
        const relTarget = path.relative(projectRoot, resolvedTarget).replace(/\\/g, "/");
        relevantSet.add(relTarget);
        try {
          const inspected = projectAstIndexer.inspectFile(projectRoot, relTarget);
          for (const dep of inspected.dependencies || []) {
            relevantSet.add(dep);
            if (relevantSet.size >= 6) break;
          }
        } catch {
          // Best-effort dependency enrichment
        }
      }
    }

    for (const sub of subsystems) {
      for (const f of sub.entryFiles) {
        relevantSet.add(f);
        if (relevantSet.size >= 8) break;
      }
      if (relevantSet.size >= 8) break;
    }

    const relevantFiles = Array.from(relevantSet).slice(0, 9);

    return {
      projectName,
      projectRoot,
      projectType,
      architectureLayers,
      subsystems,
      relevantFiles,
      configFiles,
      testFiles,
    };
  }

  private _scanRepositoryFiles(
    root: string,
    maxDepth: number,
    maxFiles: number,
  ): string[] {
    const files: string[] = [];
    // Breadth-first scan so root config files and all top-level layers are discovered
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 1 }];
    let head = 0;

    while (head < queue.length && files.length < maxFiles) {
      const { dir, depth } = queue[head++];
      if (depth > maxDepth || !isPathWithinWorkspace(dir, root)) continue;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (files.length >= maxFiles) break;
        const full = path.join(dir, entry.name);
        if (!isPathWithinWorkspace(full, root)) continue;

        if (entry.isDirectory()) {
          if (isIgnoredDirectoryName(entry.name) || entry.name.startsWith(".")) {
            continue;
          }
          if (depth + 1 <= maxDepth) {
            queue.push({ dir: full, depth: depth + 1 });
          }
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (BINARY_EXTENSIONS.has(ext) || isProtectedSecretPath(entry.name)) {
            continue;
          }
          files.push(path.relative(root, full).replace(/\\/g, "/"));
        }
      }
    }

    return files;
  }

  private _detectProjectType(root: string, files: string[]): string {
    const hasPkg =
      files.includes("package.json") || fs.existsSync(path.join(root, "package.json"));
    const hasTs =
      files.some((f) => /\.tsx?$/i.test(f)) || fs.existsSync(path.join(root, "tsconfig.json"));
    const hasPy = files.some((f) => /\.py$/i.test(f));

    if (hasPkg && hasTs) return "node_typescript";
    if (hasPkg) return "node_javascript";
    if (hasPy) return "python";
    if (fs.existsSync(path.join(root, "pyproject.toml"))) return "python";
    return "generic";
  }

  private _detectArchitectureLayers(files: string[]): string[] {
    const layers: string[] = [];
    if (files.some((f) => f.startsWith("frontend/") || f.startsWith("src/components/"))) {
      layers.push("Presentation / UI Layer (frontend)");
    }
    if (files.some((f) => f.startsWith("backend/gateway/") || f === "backend/server.ts" || f === "server.ts")) {
      layers.push("API & Gateway Layer (backend/gateway)");
    }
    if (files.some((f) => f.startsWith("backend/coding/") || f.startsWith("backend/projects/") || f.startsWith("backend/orchestrator/"))) {
      layers.push("Domain & Intelligence Engine (backend/coding, projects, orchestrator)");
    }
    if (files.some((f) => f.startsWith("backend/security/") || f.startsWith("backend/remote/"))) {
      layers.push("Security & Authentication Subsystem (backend/security)");
    }
    if (files.some((f) => f.startsWith("backend/memory/") || f.startsWith("data/"))) {
      layers.push("Storage & Persistence Layer (backend/memory)");
    }
    if (files.some((f) => f.startsWith("desktop_agent/"))) {
      layers.push("Desktop Automation Agent (desktop_agent)");
    }
    if (files.some((f) => f.startsWith("electron/"))) {
      layers.push("Electron Desktop Shell (electron)");
    }
    return layers.length > 0 ? layers : ["Core Application Layer"];
  }

  private _inferProjectName(rawGoal: string): string {
    // 1. Check for standalone uppercase acronyms (e.g. QYROX, SORA, MYRAA)
    const upperMatch = rawGoal.match(/\b([A-Z0-9]{3,})\b/);
    if (upperMatch && !/^(AND|THE|FOR|NOT|ALL|ANY|CAN|GET|SET)$/i.test(upperMatch[1])) {
      return upperMatch[1].toUpperCase();
    }

    // 2. Check for "<name> ka login" or "<name> project" or "project <name>"
    const match =
      rawGoal.match(/\b([a-zA-Z0-9_\-]+)\s+(?:ka\s+login|project)\b/i) ||
      rawGoal.match(/\bproject\s+([a-zA-Z0-9_\-]+)\b/i) ||
      rawGoal.match(/\b([a-zA-Z0-9_\-]+)\s+ka\b/i);

    if (match && match[1] && !/^(architecture|structure|code|codebase|app)$/i.test(match[1])) {
      return match[1].toUpperCase();
    }
    return "MYRAA";
  }
}

export const projectSubsystemDetector = new ProjectSubsystemDetector();
