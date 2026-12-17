/**
 * MYRAA — ProjectManager
 *
 * Core coordinator for Project Intelligence:
 *   - Active workspace detection and switching
 *   - Full project analysis (scanner + detector + git + architecture mapping)
 *   - Architecture map generation
 *   - In-workspace code & symbol search
 *   - Task and session tracking ("last time hum kaha tak aaye the?")
 *   - Generation of the bounded Project Context Card for system prompt injection
 */

import path from "path";
import {
  assertWithinWorkspace,
  isPathWithinWorkspace,
  isPathAuthorizedByGrant,
  explainPathSafetyDenialDetailed,
  sanitizeError,
} from "../security/PermissionManager.ts";
import { ProjectScanner } from "./ProjectScanner.ts";
import { ProjectDetector } from "./ProjectDetector.ts";
import { ProjectGit } from "./ProjectGit.ts";
import { ProjectSearch, type SearchOptions } from "./ProjectSearch.ts";
import { ProjectStore, projectStore } from "./ProjectStore.ts";
import {
  projectAstIndexer,
  type ReferenceLookupResult,
  type SymbolSearchOptions,
} from "./ProjectAstIndexer.ts";
import {
  contentSanitizer,
  UNTRUSTED_DOC_START,
  UNTRUSTED_DOC_END,
  UNTRUSTED_CONTENT_DIRECTIVE,
} from "../security/ContentSanitizer.ts";

const EMBEDDED_DELIMITER_REGEX = /<<<\s*\/?\s*UNTRUSTED[^>]*>>>|<<<\/[^>]*>>>/gi;

function sanitizeCardField(raw: string | undefined | null, source: string, maxLen?: number): string {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = raw
    .replace(EMBEDDED_DELIMITER_REGEX, "[DELIMITER_REDACTED]")
    .replace(/[\r\n]+/g, " ")
    .trim();
  const scan = contentSanitizer.scanForPromptInjection(cleaned, { source });
  let safe = scan.sanitizedText.replace(EMBEDDED_DELIMITER_REGEX, "[DELIMITER_REDACTED]").trim();
  if (maxLen !== undefined && safe.length > maxLen) {
    safe = safe.substring(0, maxLen);
  }
  return safe;
}
import type {
  ProjectContext,
  ArchitectureMap,
  ProjectTask,
  AstSymbolInfo,
  DependencyGraphResult,
  WorkspaceCodeIndex,
  TaskStatus,
  LastSessionContext,
  CodeSearchResult,
  ProjectGitInfo,
} from "./ProjectTypes.ts";

export class ProjectManager {
  private store: ProjectStore;
  private readonly baseWorkspace: string;
  private currentWorkspace: string;

  constructor(store: ProjectStore = projectStore, initialWorkspace?: string) {
    this.store = store;
    this.baseWorkspace = path.resolve(
      initialWorkspace || process.env.SORA_WORKSPACE_DIR || process.cwd(),
    );
    this.currentWorkspace = this.baseWorkspace;
  }

  /**
   * Returns the current active workspace root.
   */
  getActiveWorkspace(): string {
    return this.currentWorkspace;
  }

  /**
   * Ensures targetPath is either within the base workspace or covered by an explicit read grant.
   */
  private _assertWorkspaceOrGranted(targetPath: string): string {
    const resolved = path.resolve(this.baseWorkspace, targetPath);
    if (isPathWithinWorkspace(resolved, this.baseWorkspace)) {
      return resolved;
    }
    if (isPathAuthorizedByGrant(resolved, { access: "read" })) {
      return resolved;
    }
    const detail = explainPathSafetyDenialDetailed(resolved, {
      allowDriveRoot: false,
      workspaceRoot: this.baseWorkspace,
      checkSafeRoots: true,
    });
    if (detail?.code === "LOCATION_NOT_AUTHORIZED") {
      throw new Error(
        `LOCATION_NOT_AUTHORIZED: Location '${sanitizeError(resolved)}' is not yet authorized. Access grant required (outside active workspace boundary).`,
      );
    }
    assertWithinWorkspace(resolved, this.baseWorkspace);
    return resolved;
  }

  /**
   * Sets the active workspace root after validating workspace containment or explicit grant.
   */
  setActiveWorkspace(workspacePath: string): string {
    const resolved = this._assertWorkspaceOrGranted(workspacePath);
    this.currentWorkspace = resolved;
    return resolved;
  }

  /**
   * Performs an end-to-end analysis of the workspace and updates the store.
   */
  async analyzeProject(workspacePath?: string): Promise<ProjectContext> {
    const root = workspacePath
      ? this._assertWorkspaceOrGranted(workspacePath)
      : this._assertWorkspaceOrGranted(this.currentWorkspace);
    this.currentWorkspace = root;

    // 1. Scan filesystem tree
    const scanned = await ProjectScanner.scan(root, { maxDepth: 5, maxFiles: 600 });

    // 2. Detect project type & manifest
    const detected = await ProjectDetector.detect(root, scanned.files);

    // 3. Inspect git
    const git = await ProjectGit.getInfo(root);

    // 4. Generate Architecture Map
    const architectureMap = this.generateArchitectureMap(scanned.files, detected.frameworks);

    // 4b. Refresh bounded AST index for the active workspace (non-blocking if exotic project)
    try {
      projectAstIndexer.buildOrRefreshIndex(root, { refresh: true, maxFiles: 600 });
    } catch {
      // Non-fatal fallback for non-code workspaces
    }

    // 5. Generate human-readable summary
    const projectName = detected.manifest?.name || path.basename(root);
    const summary = this.generateSummary(projectName, detected, scanned, git, architectureMap);

    // 6. Check for existing context to preserve tasks & last session
    const existing = await this.store.getProject(root);
    const projectId = existing?.id || Math.random().toString(36).substring(2, 11);

    const projectContext: ProjectContext = {
      id: projectId,
      name: projectName,
      rootPath: root,
      type: detected.type,
      primaryLanguage: detected.primaryLanguage,
      frameworks: detected.frameworks,
      summary,
      manifest: detected.manifest,
      architectureMap,
      git,
      tasks: existing?.tasks || [],
      lastSession: existing?.lastSession,
      lastAnalyzedAt: new Date().toISOString(),
    };

    await this.store.saveProject(projectContext);
    await this.store.setActiveProject(projectId);

    return projectContext;
  }

  /**
   * Searches code across project files.
   */
  async searchCode(query: string, options: SearchOptions = {}): Promise<CodeSearchResult[]> {
    return ProjectSearch.search(this.currentWorkspace, query, options);
  }

  /**
   * Returns (or refreshes) the AST code index for the active workspace.
   */
  getCodeIndex(options: { refresh?: boolean; workspacePath?: string } = {}): WorkspaceCodeIndex {
    const root = options.workspacePath
      ? this._assertWorkspaceOrGranted(options.workspacePath)
      : this._assertWorkspaceOrGranted(this.currentWorkspace);
    return projectAstIndexer.buildOrRefreshIndex(root, { refresh: options.refresh });
  }

  /**
   * Searches indexed AST symbols across the active workspace.
   */
  searchSymbols(options: SymbolSearchOptions = {}): AstSymbolInfo[] {
    this._assertWorkspaceOrGranted(this.currentWorkspace);
    return projectAstIndexer.searchSymbols(this.currentWorkspace, options);
  }

  /**
   * Finds declarations and AST references for a symbol in the active workspace.
   */
  findSymbolReferences(
    symbolName: string,
    options: { filePattern?: string; limit?: number; refresh?: boolean } = {},
  ): ReferenceLookupResult {
    this._assertWorkspaceOrGranted(this.currentWorkspace);
    return projectAstIndexer.findReferences(this.currentWorkspace, symbolName, options);
  }

  /**
   * Returns file-to-file dependency graph and detected circular dependencies.
   */
  getDependencyGraph(
    options: { filePath?: string; refresh?: boolean } = {},
  ): DependencyGraphResult & {
    focusedFile?: string;
    focusedDependencies?: string[];
    focusedDependents?: string[];
  } {
    this._assertWorkspaceOrGranted(this.currentWorkspace);
    return projectAstIndexer.getDependencyGraph(this.currentWorkspace, options);
  }

  /**
   * Returns Git status for the active workspace.
   */
  async getGitStatus(): Promise<ProjectGitInfo> {
    return ProjectGit.getInfo(this.currentWorkspace);
  }

  /**
   * Retrieves tasks for the active project.
   */
  async getTasks(): Promise<ProjectTask[]> {
    const project = await this.store.getActiveProject();
    return project?.tasks || [];
  }

  /**
   * Adds a new task to the active project.
   */
  async addTask(title: string, description?: string, status: TaskStatus = "todo"): Promise<ProjectTask> {
    let project = await this.store.getActiveProject();
    if (!project) {
      project = await this.analyzeProject();
    }

    const now = new Date().toISOString();
    const newTask: ProjectTask = {
      id: Math.random().toString(36).substring(2, 10),
      title,
      description,
      status,
      createdAt: now,
      updatedAt: now,
    };

    project.tasks.push(newTask);
    await this.store.saveProject(project);
    return newTask;
  }

  /**
   * Updates an existing project task.
   */
  async updateTask(
    taskId: string,
    patch: { title?: string; description?: string; status?: TaskStatus },
  ): Promise<ProjectTask | undefined> {
    const project = await this.store.getActiveProject();
    if (!project) return undefined;

    const task = project.tasks.find((t) => t.id === taskId);
    if (!task) return undefined;

    if (patch.title !== undefined) task.title = patch.title;
    if (patch.description !== undefined) task.description = patch.description;
    if (patch.status !== undefined) task.status = patch.status;
    task.updatedAt = new Date().toISOString();

    await this.store.saveProject(project);
    return task;
  }

  /**
   * Deletes an existing task from the active project.
   */
  async deleteTask(taskId: string): Promise<boolean> {
    const project = await this.store.getActiveProject();
    if (!project) return false;

    const initialLen = project.tasks.length;
    project.tasks = project.tasks.filter((t) => t.id !== taskId);
    if (project.tasks.length === initialLen) return false;

    await this.store.saveProject(project);
    return true;
  }

  /**
   * Updates the last session resume context ("last time hum kaha tak aaye the?").
   */
  async updateLastSession(
    summary: string,
    nextSteps?: string,
    activeTaskId?: string,
  ): Promise<LastSessionContext> {
    let project = await this.store.getActiveProject();
    if (!project) {
      project = await this.analyzeProject();
    }

    const lastSession: LastSessionContext = {
      timestamp: new Date().toISOString(),
      summary,
      nextSteps,
      activeTaskId,
    };

    project.lastSession = lastSession;
    await this.store.saveProject(project);
    return lastSession;
  }

  /**
   * Retrieves the last session resume information.
   */
  async getLastSession(): Promise<LastSessionContext | undefined> {
    const project = await this.store.getActiveProject();
    return project?.lastSession;
  }

  /**
   * Builds an ArchitectureMap from scanned files and detected frameworks.
   */
  private generateArchitectureMap(
    files: string[],
    frameworks: string[],
  ): ArchitectureMap {
    const normFiles = files.map((f) => f.replace(/\\/g, "/"));
    const lowerToActual = new Map<string, string>();
    for (const f of normFiles) {
      lowerToActual.set(f.toLowerCase(), f);
    }
    const entryPoints: string[] = [];

    // Detect actual MYRAA / repo entry points (and legacy src/ layouts)
    const potentialEntries = [
      "backend/server.ts",
      "server.ts",
      "server.js",
      "frontend/main.tsx",
      "frontend/index.tsx",
      "frontend/App.tsx",
      "src/main.tsx",
      "src/index.tsx",
      "src/main.ts",
      "src/app.tsx",
      "index.html",
      "desktop_agent/main.py",
      "main.py",
      "app.py",
      "electron/main.cjs",
      "electron/main.ts",
      "src/index.js",
    ];

    for (const entry of potentialEntries) {
      const actual = lowerToActual.get(entry.toLowerCase());
      if (actual) {
        entryPoints.push(actual);
      }
    }

    // Classify architecture layers from actual scanned files
    const layers: ArchitectureMap["layers"] = [];

    const frontendPaths = normFiles.filter(
      (f) =>
        f.startsWith("frontend/") ||
        f.startsWith("src/components/") ||
        f.startsWith("src/views/") ||
        f.startsWith("src/pages/") ||
        f.startsWith("src/App."),
    );
    if (frontendPaths.length > 0 || frameworks.includes("React") || frameworks.includes("Vue")) {
      layers.push({
        name: "Frontend UI & Interaction",
        description: "Interactive visual interfaces, dashboards, HUDs, and React components.",
        paths: frontendPaths.slice(0, 8),
      });
    }

    const gatewayPaths = normFiles.filter(
      (f) =>
        f.startsWith("backend/gateway/") ||
        f.startsWith("backend/conversation/") ||
        f.startsWith("backend/ai/") ||
        f.startsWith("backend/tools/") ||
        f === "backend/server.ts" ||
        f.startsWith("src/backend/gateway/") ||
        f.startsWith("src/backend/conversation/") ||
        f.startsWith("src/backend/ai/") ||
        f.startsWith("server."),
    );
    if (gatewayPaths.length > 0) {
      layers.push({
        name: "Backend Gateway & Core Engine",
        description: "Express HTTP gateway, live WebSocket channels, AI session orchestration, and tool routing.",
        paths: gatewayPaths.slice(0, 8),
      });
    }

    const securityPaths = normFiles.filter(
      (f) =>
        f.startsWith("backend/security/") ||
        f.startsWith("backend/remote/") ||
        f.startsWith("src/backend/security/"),
    );
    if (securityPaths.length > 0) {
      layers.push({
        name: "Security, RBAC & Execution Control",
        description: "Authentication, RBAC, policy/risk engines, Emergency Stop, and DLP/SSRF guards.",
        paths: securityPaths.slice(0, 8),
      });
    }

    const intelPaths = normFiles.filter(
      (f) =>
        f.startsWith("backend/projects/") ||
        f.startsWith("backend/memory/") ||
        f.startsWith("backend/coding/") ||
        f.startsWith("backend/planner/") ||
        f.startsWith("backend/orchestrator/") ||
        f.startsWith("src/backend/memory/") ||
        f.startsWith("src/backend/projects/"),
    );
    if (intelPaths.length > 0) {
      layers.push({
        name: "Cognitive Memory & Repository Intelligence",
        description: "AST indexing, coding analysis, structured memory store, and planning workflows.",
        paths: intelPaths.slice(0, 8),
      });
    }

    const desktopAgentPaths = normFiles.filter(
      (f) => f.startsWith("desktop_agent/") || f.startsWith("platform/"),
    );
    if (desktopAgentPaths.length > 0) {
      layers.push({
        name: "Desktop Control Agent",
        description: "FastAPI / Python automation engine for OS, terminal, and file inspection.",
        paths: desktopAgentPaths.slice(0, 8),
      });
    }

    const electronPaths = normFiles.filter((f) => f.startsWith("electron/"));
    if (electronPaths.length > 0) {
      layers.push({
        name: "Electron Desktop Shell",
        description: "Desktop window lifecycle, preload bridges, and local host packaging.",
        paths: electronPaths.slice(0, 8),
      });
    }

    const testPaths = normFiles.filter((f) => f.startsWith("tests/"));
    if (testPaths.length > 0) {
      layers.push({
        name: "Verification & Test Suites",
        description: "Unit, integration, and Python security regression test suites.",
        paths: testPaths.slice(0, 8),
      });
    }

    // Key components checked against actual repository files
    const keyComponents: ArchitectureMap["keyComponents"] = [];
    const componentCandidates: Array<{ candidates: string[]; name: string; purpose: string }> = [
      {
        candidates: ["backend/server.ts", "server.ts"],
        name: "Server Entry",
        purpose: "Application bootstrapping and server lifecycle",
      },
      {
        candidates: ["backend/gateway/HttpGateway.ts", "src/backend/gateway/HttpGateway.ts"],
        name: "HttpGateway",
        purpose: "Authenticated REST API endpoints and dashboard streaming",
      },
      {
        candidates: ["backend/tools/ToolOrchestrator.ts", "src/backend/tools/ToolOrchestrator.ts"],
        name: "ToolOrchestrator",
        purpose: "Dispatches tool calls to in-process handlers or desktop agent",
      },
      {
        candidates: ["backend/projects/ProjectManager.ts", "src/backend/projects/ProjectManager.ts"],
        name: "ProjectManager",
        purpose: "Workspace analysis, architecture mapping, and AST/code search coordination",
      },
      {
        candidates: ["backend/projects/ProjectAstIndexer.ts"],
        name: "ProjectAstIndexer",
        purpose: "TypeScript & Python AST indexing, symbol search, references, and dependency graphs",
      },
      {
        candidates: ["backend/memory/MemoryManager.ts", "src/backend/memory/MemoryManager.ts"],
        name: "MemoryManager",
        purpose: "Structured persistent memory and context ranking",
      },
      {
        candidates: ["backend/security/SecurityPolicyEngine.ts"],
        name: "SecurityPolicyEngine",
        purpose: "Risk gating, confirmation tokens, and execution-boundary enforcement",
      },
      {
        candidates: ["frontend/App.tsx", "src/App.tsx"],
        name: "Frontend App",
        purpose: "Primary React client interface and HUD panels",
      },
      {
        candidates: ["desktop_agent/main.py"],
        name: "Desktop Agent",
        purpose: "Python FastAPI automation server for local OS, terminal, and file tools",
      },
      {
        candidates: ["electron/main.cjs", "electron/main.ts"],
        name: "Electron Main",
        purpose: "Desktop shell host and IPC preload management",
      },
    ];

    for (const item of componentCandidates) {
      for (const candidate of item.candidates) {
        const actual = lowerToActual.get(candidate.toLowerCase());
        if (actual) {
          keyComponents.push({ name: item.name, path: actual, purpose: item.purpose });
          break;
        }
      }
    }

    return {
      layers,
      entryPoints,
      keyComponents,
    };
  }

  /**
   * Generates a concise human-readable summary of the project.
   */
  private generateSummary(
    name: string,
    detected: { type: string; primaryLanguage: string; frameworks: string[]; manifest?: any },
    scanned: { totalFiles: number; totalDirectories: number },
    git: ProjectGitInfo,
    arch: ArchitectureMap,
  ): string {
    const fwList = detected.frameworks.length > 0 ? detected.frameworks.join(", ") : "None detected";
    const branchInfo = git.isGitRepo && git.branch ? `on branch '${git.branch}'` : "";

    return (
      `Project **${name}** is a **${detected.type}** application (${detected.primaryLanguage}) ${branchInfo}.\n` +
      `Frameworks/Tools: ${fwList}.\n` +
      `Scale: ${scanned.totalFiles} files across ${scanned.totalDirectories} directories.\n` +
      `Key Layers: ${arch.layers.map((l) => l.name).join("; ") || "Standard layout"}.\n` +
      `Entry Points: ${arch.entryPoints.join(", ") || "None found"}.`
    );
  }

  /**
   * Formats a bounded Project Context Card for injection into the system prompt.
   * Strictly respects charBudget (default 1200 characters).
   */
  async getProjectContextCard(charBudget = 1200): Promise<string> {
    let project = await this.store.getActiveProject();
    if (!project) {
      // Lazy analyze on first request
      try {
        project = await this.analyzeProject();
      } catch {
        return "";
      }
    }

    const safeId = sanitizeCardField(project.id, "projectCard_id", 100);
    const rawProjectName = project.name || path.basename(project.rootPath || "");
    const projectName = /^sora(\s*ai)?$/i.test(rawProjectName.trim()) ? "Myraa AI" : rawProjectName;
    const safeName = sanitizeCardField(projectName, "projectCard_name", 120);
    const safeBranch = project.git?.branch
      ? sanitizeCardField(project.git.branch, "projectCard_gitBranch", 80)
      : "";
    const gitBranch = safeBranch ? ` | Branch: ${safeBranch}` : "";
    const uncommitted = project.git?.uncommittedChanges
      ? ` (${project.git.uncommittedChanges} uncommitted changes)`
      : "";
    const safeLang = sanitizeCardField(project.primaryLanguage, "projectCard_language", 60);
    const safeFrameworks =
      project.frameworks.length > 0
        ? project.frameworks.map((f) => sanitizeCardField(f, "projectCard_framework", 40)).join(", ")
        : "none";

    const fullHeader =
      `\n\n=== MYRAA ACTIVE PROJECT INTELLIGENCE ===\n` +
      `${UNTRUSTED_DOC_START}\n` +
      `[PROJECT_CONTEXT: ${safeId}]\n` +
      `${UNTRUSTED_CONTENT_DIRECTIVE}\n`;
    const fullFooter = `\n${UNTRUSTED_DOC_END}\n========================================\n`;

    let content =
      `Project: ${safeName} (${project.type})${gitBranch}${uncommitted}\n` +
      `Primary Tech: ${safeLang} | Frameworks: ${safeFrameworks}\n`;

    // Add Architecture highlights
    if (project.architectureMap && project.architectureMap.layers.length > 0) {
      content += `Architecture Layers:\n`;
      for (const layer of project.architectureMap.layers) {
        const lName = sanitizeCardField(layer.name, "projectCard_layerName", 80);
        const lDesc = sanitizeCardField(layer.description, "projectCard_layerDesc", 140);
        content += `  * ${lName}: ${lDesc}\n`;
      }
    }

    // Add Active Tasks
    const inProgressTasks = project.tasks.filter((t) => t.status === "in_progress" || t.status === "todo");
    if (inProgressTasks.length > 0) {
      content += `Current Focus Tasks:\n`;
      for (const t of inProgressTasks.slice(0, 3)) {
        const safeTitle = sanitizeCardField(t.title, "projectCard_taskTitle", 120);
        content += `  - [${t.status.toUpperCase()}] ${safeTitle}\n`;
      }
    }

    // Add Last Session notes
    if (project.lastSession) {
      const safeSummary = sanitizeCardField(project.lastSession.summary, "projectCard_lastSession", 160);
      content += `Last Session Context: ${safeSummary}\n`;
      if (project.lastSession.nextSteps) {
        const safeNext = sanitizeCardField(project.lastSession.nextSteps, "projectCard_nextSteps", 160);
        content += `Next Steps: ${safeNext}\n`;
      }
    }

    const fullCard = `${fullHeader}${content}${fullFooter}`;
    if (fullCard.length <= charBudget) {
      return fullCard;
    }

    if (charBudget < fullHeader.length + fullFooter.length + 10) {
      const compactHeader = `\n\n=== MYRAA ACTIVE PROJECT INTELLIGENCE ===\n${UNTRUSTED_DOC_START}\n`;
      const compactFooter = `\n${UNTRUSTED_DOC_END}\n`;
      const avail = charBudget - compactHeader.length - compactFooter.length;
      const suffix = "\n[...]";
      const cutLen = Math.max(0, avail - suffix.length);
      return `${compactHeader}${content.substring(0, cutLen)}${suffix}${compactFooter}`;
    }

    const avail = charBudget - fullHeader.length - fullFooter.length;
    const suffix = "\n[...]";
    const cutLen = Math.max(0, avail - suffix.length);
    return `${fullHeader}${content.substring(0, cutLen)}${suffix}${fullFooter}`;
  }
}

export const projectManager = new ProjectManager();
