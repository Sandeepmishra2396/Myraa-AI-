import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import {
  ProjectAstIndexer,
  projectAstIndexer,
} from "../../backend/projects/ProjectAstIndexer.ts";
import { ProjectManager } from "../../backend/projects/ProjectManager.ts";
import { ProjectStore } from "../../backend/projects/ProjectStore.ts";
import { ProjectSubsystemDetector } from "../../backend/coding/ProjectSubsystemDetector.ts";
import { IntentCapabilityOrchestrator } from "../../backend/orchestrator/IntentCapabilityOrchestrator.ts";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { LIVE_TOOLS } from "../../backend/ai/GeminiSessionFactory.ts";

describe("Phase 16.3 — Real Repository Intelligence & AST Indexing", () => {
  const createdDirs: string[] = [];

  function makeTempWorkspace(prefix = "myraa_p16_3_"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    createdDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    projectAstIndexer.clearAll();
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors on Windows handles
      }
    }
  });

  it("extracts TS/JS classes, interfaces, types, enums, functions, methods, imports, exports, and AST references", () => {
    const root = makeTempWorkspace();
    fs.mkdirSync(path.join(root, "src"), { recursive: true });

    fs.writeFileSync(
      path.join(root, "src", "types.ts"),
      `export interface UserProfile {
  id: string;
  getName(): string;
}
export type Role = "admin" | "guest";
export enum Status {
  Active = "active",
}
`,
      "utf-8",
    );

    fs.writeFileSync(
      path.join(root, "src", "service.ts"),
      `import { UserProfile, Status } from "./types";

// Comment mentioning ': any' and 'eval()' must NOT trigger false AST positives!
export class AuthService {
  async authenticate(profile: UserProfile): Promise<boolean> {
    return Status.Active === "active" && helperCheck(profile.id);
  }
}

export function helperCheck(id: string): boolean {
  const msg = "string literal with eval(1) and : any";
  return id.length > 0 && msg.length > 0;
}
`,
      "utf-8",
    );

    const indexer = new ProjectAstIndexer();
    const index = indexer.buildOrRefreshIndex(root);
    expect(index.fileCount).toBe(2);

    const typesEntry = index.files["src/types.ts"];
    expect(typesEntry.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining([
        "interface:UserProfile",
        "method:getName",
        "type:Role",
        "enum:Status",
      ]),
    );

    const svcEntry = index.files["src/service.ts"];
    expect(svcEntry.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining(["class:AuthService", "method:authenticate", "function:helperCheck"]),
    );
    const authMethod = svcEntry.symbols.find((s) => s.name === "authenticate");
    expect(authMethod?.parentName).toBe("AuthService");
    expect(authMethod?.isAsync).toBe(true);

    expect(svcEntry.exports.map((e) => e.name)).toEqual(
      expect.arrayContaining(["AuthService", "helperCheck"]),
    );
    expect(svcEntry.imports[0].specifier).toBe("./types");
    expect(svcEntry.imports[0].resolvedPath).toBe("src/types.ts");
    // No false-positive `: any` or `eval()` diagnostics from comments/strings!
    expect(svcEntry.diagnostics.length).toBe(0);

    // Dependency graph & reverse dependents
    expect(index.dependencyGraph.dependencies["src/service.ts"]).toContain("src/types.ts");
    expect(index.dependencyGraph.dependents["src/types.ts"]).toContain("src/service.ts");
    expect(index.dependencyGraph.circularDependencies).toEqual([]);

    // Symbol search & reference lookup
    const hits = indexer.searchSymbols(root, { query: "authenticate" });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0].parentName).toBe("AuthService");

    const refs = indexer.findReferences(root, "helperCheck");
    expect(refs.declarations.length).toBe(1);
    expect(refs.references.some((r) => r.kind === "call" && r.callerName === "AuthService.authenticate")).toBe(true);
  });

  it("parses Python files via stdlib ast, resolves Python imports, and recovers gracefully from malformed syntax", () => {
    const root = makeTempWorkspace();
    fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "pkg", "__init__.py"), "", "utf-8");
    fs.writeFileSync(
      path.join(root, "pkg", "helper.py"),
      `__all__ = ["compute_score"]

def compute_score(val: int) -> int:
    return val * 2
`,
      "utf-8",
    );
    fs.writeFileSync(
      path.join(root, "pkg", "engine.py"),
      `from .helper import compute_score

class Runner:
    async def execute(self, n: int) -> int:
        return compute_score(n)
`,
      "utf-8",
    );
    fs.writeFileSync(
      path.join(root, "pkg", "broken.py"),
      `def broken_fn(:\n    pass\n`,
      "utf-8",
    );
    // Malformed TypeScript file should also record parseError without breaking valid files
    fs.writeFileSync(
      path.join(root, "broken.ts"),
      `export function incomplete( { return ;`,
      "utf-8",
    );

    const indexer = new ProjectAstIndexer();
    const index = indexer.buildOrRefreshIndex(root);
    expect(index.fileCount).toBe(5);

    const pyEngine = index.files["pkg/engine.py"];
    expect(pyEngine.language).toBe("python");
    expect(pyEngine.symbols.map((s) => `${s.kind}:${s.name}`)).toEqual(
      expect.arrayContaining(["class:Runner", "method:execute"]),
    );
    const execSym = pyEngine.symbols.find((s) => s.name === "execute");
    expect(execSym?.parentName).toBe("Runner");
    expect(execSym?.isAsync).toBe(true);
    expect(pyEngine.imports[0].resolvedPath).toBe("pkg/helper.py");
    expect(index.dependencyGraph.dependencies["pkg/engine.py"]).toContain("pkg/helper.py");

    const refs = indexer.findReferences(root, "compute_score");
    expect(refs.declarations.some((d) => d.filePath === "pkg/helper.py")).toBe(true);
    expect(
      refs.references.some(
        (r) => r.kind === "call" && r.filePath === "pkg/engine.py" && r.callerName === "Runner.execute",
      ),
    ).toBe(true);

    // Malformed Python and TypeScript files produce syntax diagnostics instead of crashing
    const brokenPy = index.files["pkg/broken.py"];
    expect(brokenPy.parseError).toBeDefined();
    expect(brokenPy.diagnostics.some((d) => d.category === "syntax" && d.severity === "error")).toBe(true);

    const brokenTs = index.files["broken.ts"];
    expect(brokenTs.parseError).toBeDefined();
    expect(brokenTs.diagnostics.some((d) => d.category === "syntax" && d.severity === "error")).toBe(true);
  });

  it("detects circular dependencies, supports index refresh, and maintains strict project isolation", () => {
    const repoA = makeTempWorkspace("myraa_repoA_");
    const repoB = makeTempWorkspace("myraa_repoB_");

    fs.writeFileSync(path.join(repoA, "a.ts"), `import { bFn } from "./b";\nexport function aFn() { return bFn(); }\n`);
    fs.writeFileSync(path.join(repoA, "b.ts"), `import { cFn } from "./c";\nexport function bFn() { return cFn(); }\n`);
    fs.writeFileSync(path.join(repoA, "c.ts"), `import { aFn } from "./a";\nexport function cFn() { return 1; }\n`);
    // Ignored dir & secret files inside repoA must never enter index
    fs.mkdirSync(path.join(repoA, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(repoA, "node_modules", "dep.ts"), `export const leaked = true;\n`);
    fs.writeFileSync(path.join(repoA, ".env"), `API_SECRET=123\n`);

    fs.writeFileSync(path.join(repoB, "onlyB.ts"), `export class RepoBOnly {}\n`);

    const indexer = new ProjectAstIndexer();
    const indexA = indexer.buildOrRefreshIndex(repoA);
    const indexB = indexer.buildOrRefreshIndex(repoB);

    expect(indexA.fileCount).toBe(3);
    expect(Object.keys(indexA.files)).not.toContain("node_modules/dep.ts");
    expect(indexA.dependencyGraph.circularDependencies.length).toBeGreaterThanOrEqual(1);
    const cycle = indexA.dependencyGraph.circularDependencies[0];
    expect(cycle).toEqual(["a.ts", "b.ts", "c.ts", "a.ts"]);

    // Project isolation: symbol search in B must NOT leak symbols from A and vice versa
    expect(indexer.searchSymbols(repoB, { query: "aFn" })).toHaveLength(0);
    expect(indexer.searchSymbols(repoA, { query: "RepoBOnly" })).toHaveLength(0);

    // Refresh picks up new/updated files and dropped deleted files
    fs.writeFileSync(path.join(repoB, "added.ts"), `export function addedHelper() { return 42; }\n`);
    const refreshedB = indexer.buildOrRefreshIndex(repoB, { refresh: true });
    expect(refreshedB.fileCount).toBe(2);
    expect(indexer.searchSymbols(repoB, { query: "addedHelper" })).toHaveLength(1);

    // Workspace traversal protection
    expect(() => indexer.inspectFile(repoA, "../../etc/passwd")).toThrow(/outside active workspace boundary/i);
    const envInspect = indexer.inspectFile(repoA, ".env");
    expect(envInspect.diagnostics.some((d) => d.category === "security")).toBe(true);
    expect(envInspect.symbols?.length || 0).toBe(0);
  });

  it("replaces regex-only inspectCodeFile() in IntentCapabilityOrchestrator with real AST analysis", () => {
    const root = makeTempWorkspace();
    fs.writeFileSync(
      path.join(root, "module.ts"),
      `import path from "path";
export interface Config { port: number; }
export function startServer(cfg: Config) {
  const x: any = cfg;
  try { return x.port; } catch {}
}
`,
      "utf-8",
    );

    const orchestrator = new IntentCapabilityOrchestrator();
    const report = orchestrator.inspectCodeFile("module.ts", root);

    expect(report.exists).toBe(true);
    expect(report.language).toBe("ts");
    expect(report.imports).toContain("path");
    expect(report.functionsAndClasses).toEqual(expect.arrayContaining(["Config", "startServer"]));
    expect(report.exports).toEqual(expect.arrayContaining(["Config", "startServer"]));
    expect(report.diagnostics.some((d) => d.category === "type")).toBe(true);
    expect(report.diagnostics.some((d) => d.category === "maintainability")).toBe(true);
    expect(() => orchestrator.inspectCodeFile("../escape.ts", root)).toThrow(/outside active workspace boundary/i);
  });

  it("updates ProjectManager.generateArchitectureMap() and ProjectSubsystemDetector to reflect real repo layout", async () => {
    const realRoot = path.resolve(process.cwd());
    const tmpStoreDir = makeTempWorkspace("myraa_store_");
    const store = new ProjectStore(path.join(tmpStoreDir, "projects.json"));
    const pm = new ProjectManager(store, realRoot);

    const ctx = await pm.analyzeProject();
    const arch = ctx.architectureMap!;
    expect(arch.entryPoints).toEqual(
      expect.arrayContaining(["backend/server.ts", "desktop_agent/main.py", "electron/main.cjs"]),
    );
    expect(arch.layers.some((l) => l.name.includes("Frontend") && l.paths.some((p) => p.startsWith("frontend/")))).toBe(true);
    expect(arch.layers.some((l) => l.name.includes("Backend") && l.paths.some((p) => p.startsWith("backend/")))).toBe(true);
    expect(arch.keyComponents.some((c) => c.path === "backend/gateway/HttpGateway.ts")).toBe(true);
    expect(arch.keyComponents.some((c) => c.path === "backend/projects/ProjectAstIndexer.ts")).toBe(true);
    expect(arch.keyComponents.every((c) => !c.path.startsWith("src/backend/"))).toBe(true);

    // Real subsystem discovery without fake hardcoded src/auth.ts or src/backend/db.ts
    const detector = new ProjectSubsystemDetector();
    const authDiscovered = detector.discoverProject("Check security and login session issue", undefined, undefined, realRoot);
    expect(authDiscovered.relevantFiles.length).toBeGreaterThan(0);
    expect(authDiscovered.relevantFiles).not.toContain("src/auth.ts");
    for (const rel of authDiscovered.relevantFiles) {
      expect(fs.existsSync(path.join(realRoot, rel))).toBe(true);
    }

    const dbDiscovered = detector.discoverProject("Inspect memory store and sqlite persistence", undefined, undefined, realRoot);
    expect(dbDiscovered.relevantFiles).not.toContain("src/backend/db.ts");
    expect(dbDiscovered.relevantFiles.some((f) => fs.existsSync(path.join(realRoot, f)))).toBe(true);
  });

  it("exposes authenticated /api/projects/symbols|references|dependencies endpoints with boundary enforcement and preserves 129 LIVE_TOOLS", async () => {
    // 1. Preserve 129 unique LIVE_TOOLS declarations + new readFile/searchFiles schema props
    const decls = LIVE_TOOLS[0]?.functionDeclarations || [];
    const names = decls.map((t: any) => t.name);
    expect(names.length).toBe(129);
    expect(new Set(names).size).toBe(129);

    const readTool = decls.find((t: any) => t.name === "readFile") as any;
    expect(readTool?.parameters?.properties?.startLine).toBeDefined();
    expect(readTool?.parameters?.properties?.endLine).toBeDefined();
    expect(readTool?.parameters?.properties?.lineNumbers).toBeDefined();

    const searchTool = decls.find((t: any) => t.name === "searchFiles") as any;
    expect(searchTool?.parameters?.properties?.query).toBeDefined();
    expect(searchTool?.parameters?.properties?.isRegex).toBeDefined();
    expect(searchTool?.parameters?.properties?.caseSensitive).toBeDefined();

    // 2. Authenticated HTTP AST endpoints
    identityAuthManager.resetForTesting();
    const app = createHttpApp();
    let server!: http.Server;
    let baseUrl = "";
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    try {
      // Unauthenticated requests blocked (fail-closed 401)
      const unauthSym = await fetch(`${baseUrl}/api/projects/symbols?q=ProjectAstIndexer`);
      expect(unauthSym.status).toBe(401);

      const session = identityAuthManager.createSession({
        deviceId: "dev_p16_3",
        identityId: "p16_3_tester",
        role: "read_only",
        ipAddress: "127.0.0.1",
        userAgent: "vitest-p16-3",
      });
      const headers = {
        Authorization: `Bearer ${session.tokens.accessToken}`,
        "x-myraa-client-id": "p16_3_tester",
      };

      const symRes = await fetch(`${baseUrl}/api/projects/symbols?q=ProjectAstIndexer`, { headers });
      expect(symRes.status).toBe(200);
      const symJson = await symRes.json() as any;
      expect(symJson.count).toBeGreaterThanOrEqual(1);
      expect(symJson.symbols.some((s: any) => s.name === "ProjectAstIndexer" && s.kind === "class")).toBe(true);

      const refRes = await fetch(`${baseUrl}/api/projects/references?symbol=ProjectAstIndexer`, { headers });
      expect(refRes.status).toBe(200);
      const refJson = await refRes.json() as any;
      expect(refJson.declarations.length).toBeGreaterThanOrEqual(1);

      const depRes = await fetch(`${baseUrl}/api/projects/dependencies?file=backend/projects/ProjectManager.ts`, { headers });
      expect(depRes.status).toBe(200);
      const depJson = await depRes.json() as any;
      expect(depJson.focusedDependencies).toContain("backend/projects/ProjectAstIndexer.ts");

      // Workspace traversal rejected (403)
      const escapeRes = await fetch(`${baseUrl}/api/projects/dependencies?file=../../outside.ts`, { headers });
      expect(escapeRes.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      identityAuthManager.resetForTesting();
    }
  });
});
