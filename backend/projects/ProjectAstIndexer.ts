/**
 * MYRAA — ProjectAstIndexer (Phase 16.3)
 *
 * Read-only structural repository intelligence & AST indexer:
 *   - TypeScript & JavaScript: uses the local `typescript` Compiler API
 *     (ts.createSourceFile + AST traversal + parseDiagnostics).
 *   - Python: uses Python's standard-library `ast` module invoked cleanly
 *     via `execFileSync` with JSON stdin (zero shell invocation).
 *   - Dependency Graph: resolves internal TS/JS/Python imports and runs
 *     bounded DFS circular dependency detection.
 *   - Project Isolation & Security: strictly enforces `assertWithinWorkspace`,
 *     skips ignored build/VCS dirs, binaries, and protected secret files,
 *     and isolates caches per normalized workspace root.
 */

import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import ts from "typescript";
import {
  assertWithinWorkspace,
  isPathWithinWorkspace,
} from "../security/PermissionManager.ts";
import { BINARY_EXTENSIONS, DEFAULT_IGNORE_DIRS } from "./ProjectScanner.ts";
import type {
  AstDiagnostic,
  AstExportInfo,
  AstImportInfo,
  AstReferenceInfo,
  AstSymbolInfo,
  AstSymbolKind,
  DependencyGraphResult,
  IndexedFileAst,
  WorkspaceCodeIndex,
} from "./ProjectTypes.ts";
import type { CodeInspectionReport } from "../orchestrator/OrchestratorTypes.ts";

export interface AstIndexOptions {
  maxFiles?: number;
  maxDepth?: number;
  maxFileSizeBytes?: number;
  refresh?: boolean;
  forceReparse?: boolean;
}

export interface SymbolSearchOptions {
  query?: string;
  kind?: AstSymbolKind;
  filePattern?: string;
  exportedOnly?: boolean;
  limit?: number;
  refresh?: boolean;
}

export interface ReferenceLookupResult {
  symbolName: string;
  declarations: AstSymbolInfo[];
  references: AstReferenceInfo[];
  totalMatches: number;
}

const TS_JS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const PY_EXTENSIONS = new Set([".py"]);

const DEFAULT_MAX_FILES = 600;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_FILE_SIZE_BYTES = 512 * 1024;
const MAX_CYCLE_COUNT = 50;

const SECRET_BASENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /^secrets?(?:\..+)?$/i,
  /^credentials?(?:\..+)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^\.(?:npmrc|pypirc|netrc|dockercfg)$/i,
  /.*\.(?:pem|key|p12|pfx|keystore|jks)$/i,
  /^service[-_]?account.*\.json$/i,
];

const EXTRA_IGNORED_DIRS = new Set([
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "htmlcov",
]);

const PYTHON_AST_SCRIPT = `
import ast
import json
import sys

def visit_module(content, filename):
    symbols = []
    imports = []
    exports = []
    references = []
    diagnostics = []
    explicit_all = set()

    try:
        tree = ast.parse(content, filename=filename)
    except SyntaxError as exc:
        line = exc.lineno or 1
        msg = exc.msg or "Invalid Python syntax"
        diagnostics.append({
            "line": line,
            "severity": "error",
            "category": "syntax",
            "message": f"PYTHON_SYNTAX_ERROR: {msg}"
        })
        return {
            "symbols": symbols,
            "imports": imports,
            "exports": exports,
            "references": references,
            "diagnostics": diagnostics,
            "parseError": f"SyntaxError at line {line}: {msg}",
        }

    def add_export(name, kind, line):
        if name and not name.startswith("_"):
            exports.append({"name": name, "kind": kind, "line": line})

    def visit_node(node, parent_class=None, caller=None, top_level=False):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append({
                    "specifier": alias.name,
                    "names": [alias.asname or alias.name],
                    "line": getattr(node, "lineno", 1),
                    "isTypeOnly": False,
                    "isDynamic": False,
                })
                references.append({
                    "symbolName": alias.asname or alias.name.split(".")[0],
                    "kind": "import",
                    "line": getattr(node, "lineno", 1),
                    "column": getattr(node, "col_offset", 0) + 1,
                })
            return

        if isinstance(node, ast.ImportFrom):
            prefix = "." * (node.level or 0)
            spec = f"{prefix}{node.module or ''}" or "."
            names = [alias.name for alias in node.names]
            imports.append({
                "specifier": spec,
                "names": names,
                "line": getattr(node, "lineno", 1),
                "isTypeOnly": False,
                "isDynamic": False,
            })
            for alias in node.names:
                if alias.name != "*":
                    references.append({
                        "symbolName": alias.asname or alias.name,
                        "kind": "import",
                        "line": getattr(node, "lineno", 1),
                        "column": getattr(node, "col_offset", 0) + 1,
                    })
            return

        if isinstance(node, ast.ClassDef):
            line = getattr(node, "lineno", 1)
            end_line = getattr(node, "end_lineno", line) or line
            exported = top_level and not node.name.startswith("_")
            symbols.append({
                "name": node.name,
                "kind": "class",
                "line": line,
                "endLine": end_line,
                "exported": exported,
                "parentName": parent_class,
            })
            if top_level:
                add_export(node.name, "class", line)
            for base in node.bases:
                base_name = None
                if isinstance(base, ast.Name):
                    base_name = base.id
                elif isinstance(base, ast.Attribute):
                    base_name = base.attr
                if base_name:
                    references.append({
                        "symbolName": base_name,
                        "kind": "heritage",
                        "line": getattr(base, "lineno", line),
                        "column": getattr(base, "col_offset", 0) + 1,
                        "callerName": node.name,
                    })
            for child in node.body:
                visit_node(child, parent_class=node.name, caller=node.name, top_level=False)
            return

        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            line = getattr(node, "lineno", 1)
            end_line = getattr(node, "end_lineno", line) or line
            is_async = isinstance(node, ast.AsyncFunctionDef)
            kind = "method" if parent_class else "function"
            exported = top_level and not node.name.startswith("_")
            symbols.append({
                "name": node.name,
                "kind": kind,
                "line": line,
                "endLine": end_line,
                "exported": exported,
                "parentName": parent_class,
                "isAsync": is_async,
            })
            if top_level:
                add_export(node.name, "function", line)
            qualified = f"{parent_class}.{node.name}" if parent_class else node.name
            for child in node.body:
                visit_node(child, parent_class=None, caller=qualified, top_level=False)
            return

        if top_level and isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            line = getattr(node, "lineno", 1)
            end_line = getattr(node, "end_lineno", line) or line
            for tgt in targets:
                if isinstance(tgt, ast.Name):
                    if tgt.id == "__all__" and isinstance(node, ast.Assign) and isinstance(node.value, (ast.List, ast.Tuple)):
                        for elt in node.value.elts:
                            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                                explicit_all.add(elt.value)
                    elif not tgt.id.startswith("_"):
                        symbols.append({
                            "name": tgt.id,
                            "kind": "variable",
                            "line": line,
                            "endLine": end_line,
                            "exported": True,
                        })
                        add_export(tgt.id, "variable", line)

        if isinstance(node, ast.ExceptHandler) and node.type is None:
            diagnostics.append({
                "line": getattr(node, "lineno", 1),
                "severity": "warning",
                "category": "maintainability",
                "message": "Bare 'except:' catches BaseException/SystemExit; catch specific exceptions.",
            })

        if isinstance(node, ast.Call):
            callee = None
            qualified_callee = None
            if isinstance(node.func, ast.Name):
                callee = node.func.id
                qualified_callee = callee
            elif isinstance(node.func, ast.Attribute):
                callee = node.func.attr
                if isinstance(node.func.value, ast.Name):
                    qualified_callee = f"{node.func.value.id}.{callee}"
                else:
                    qualified_callee = callee
            if callee:
                references.append({
                    "symbolName": callee,
                    "kind": "call",
                    "line": getattr(node, "lineno", 1),
                    "column": getattr(node, "col_offset", 0) + 1,
                    "callerName": caller,
                })
                if qualified_callee and qualified_callee != callee:
                    references.append({
                        "symbolName": qualified_callee,
                        "kind": "call",
                        "line": getattr(node, "lineno", 1),
                        "column": getattr(node, "col_offset", 0) + 1,
                        "callerName": caller,
                    })
                if callee in ("eval", "exec") and isinstance(node.func, ast.Name):
                    diagnostics.append({
                        "line": getattr(node, "lineno", 1),
                        "severity": "warning",
                        "category": "security",
                        "message": f"Dynamic Python execution via '{callee}()' detected.",
                    })

        for child in ast.iter_child_nodes(node):
            visit_node(child, parent_class=parent_class, caller=caller, top_level=False)

    for stmt in tree.body:
        visit_node(stmt, parent_class=None, caller=None, top_level=True)

    if explicit_all:
        exports = [{"name": n, "kind": "variable", "line": 1} for n in sorted(explicit_all)]
        for sym in symbols:
            if not sym.get("parentName"):
                sym["exported"] = sym["name"] in explicit_all

    return {
        "symbols": symbols,
        "imports": imports,
        "exports": exports,
        "references": references,
        "diagnostics": diagnostics,
    }

def main():
    raw = sys.stdin.read()
    payload = json.loads(raw) if raw else {}
    out = {}
    for item in payload.get("files", []):
        out[item["path"]] = visit_module(item.get("content", ""), item["path"])
    sys.stdout.write(json.dumps(out))

if __name__ == "__main__":
    main()
`;

interface RawPythonParseResult {
  symbols?: Array<Omit<AstSymbolInfo, "filePath">>;
  imports?: Array<Omit<AstImportInfo, "resolvedPath">>;
  exports?: AstExportInfo[];
  references?: Array<Omit<AstReferenceInfo, "filePath">>;
  diagnostics?: AstDiagnostic[];
  parseError?: string;
}

export function isProtectedSecretPath(relOrAbsPath: string): boolean {
  const base = path.basename(relOrAbsPath);
  return SECRET_BASENAME_PATTERNS.some((pat) => pat.test(base));
}

export function isIgnoredDirectoryName(dirName: string): boolean {
  return DEFAULT_IGNORE_DIRS.has(dirName) || EXTRA_IGNORED_DIRS.has(dirName);
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function normalizeCacheKey(rootPath: string): string {
  const resolved = path.resolve(rootPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function getLineAndCol(
  sourceFile: ts.SourceFile,
  pos: number,
): { line: number; column: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(Math.max(0, pos));
  return { line: lc.line + 1, column: lc.character + 1 };
}

function getStartEndLines(
  sourceFile: ts.SourceFile,
  node: ts.Node,
): { line: number; endLine: number } {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(Math.max(node.getStart(sourceFile), node.getEnd()));
  return { line: start.line + 1, endLine: end.line + 1 };
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDefaultModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
}

function hasAsyncModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
}

function getPropertyOrIdentifierName(nameNode: ts.Node | undefined): string | undefined {
  if (!nameNode) return undefined;
  if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode)) {
    return nameNode.text;
  }
  if (ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    return nameNode.expression.getText();
  }
  return undefined;
}

function detectLanguage(ext: string): string {
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "jsx";
    case ".py":
      return "python";
    case ".json":
      return "json";
    default:
      return ext.slice(1) || "unknown";
  }
}

function getScriptKind(ext: string): ts.ScriptKind {
  switch (ext) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

export class ProjectAstIndexer {
  private readonly cache = new Map<string, WorkspaceCodeIndex>();
  private cachedPythonCmd: string | null | undefined = undefined;

  /**
   * Build or incrementally refresh a bounded, project-scoped AST index.
   */
  buildOrRefreshIndex(
    workspaceRoot: string,
    options: AstIndexOptions = {},
  ): WorkspaceCodeIndex {
    const resolvedRoot = path.resolve(workspaceRoot);
    assertWithinWorkspace(resolvedRoot, resolvedRoot);
    const cacheKey = normalizeCacheKey(resolvedRoot);

    const existing = this.cache.get(cacheKey);
    if (existing && !options.refresh && !options.forceReparse) {
      return existing;
    }

    const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
    const maxDepth = Math.max(1, options.maxDepth ?? DEFAULT_MAX_DEPTH);
    const maxFileSizeBytes = Math.max(
      1024,
      options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES,
    );

    const collected = this.collectSourceFiles(resolvedRoot, maxDepth, maxFiles);
    const previousFiles = !options.forceReparse && existing ? existing.files : {};

    const nextFiles: Record<string, IndexedFileAst> = {};
    const pythonBatch: Array<{
      relPath: string;
      content: string;
      sizeBytes: number;
      mtimeMs: number;
      lineCount: number;
    }> = [];
    let skippedFiles = collected.skippedFiles;

    for (const relPath of collected.files) {
      const absPath = path.resolve(resolvedRoot, relPath);
      if (!isPathWithinWorkspace(absPath, resolvedRoot) || isProtectedSecretPath(absPath)) {
        skippedFiles++;
        continue;
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(absPath);
      } catch {
        skippedFiles++;
        continue;
      }

      if (!stat.isFile() || stat.size > maxFileSizeBytes) {
        skippedFiles++;
        continue;
      }

      const prev = previousFiles[relPath];
      if (
        prev &&
        !options.forceReparse &&
        prev.mtimeMs === stat.mtimeMs &&
        prev.sizeBytes === stat.size
      ) {
        nextFiles[relPath] = prev;
        continue;
      }

      let content: string;
      try {
        content = fs.readFileSync(absPath, "utf-8");
      } catch {
        skippedFiles++;
        continue;
      }

      if (content.includes("\u0000")) {
        skippedFiles++;
        continue;
      }

      const ext = path.extname(relPath).toLowerCase();
      const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;

      if (TS_JS_EXTENSIONS.has(ext)) {
        nextFiles[relPath] = this.parseTypeScriptFile(
          relPath,
          content,
          ext,
          stat.size,
          stat.mtimeMs,
          lineCount,
        );
      } else if (PY_EXTENSIONS.has(ext)) {
        pythonBatch.push({
          relPath,
          content,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          lineCount,
        });
      }
    }

    if (pythonBatch.length > 0) {
      const parsedPy = this.parsePythonBatch(
        pythonBatch.map((b) => ({ path: b.relPath, content: b.content })),
      );
      for (const item of pythonBatch) {
        nextFiles[item.relPath] = this.buildPythonEntry(
          item.relPath,
          item.sizeBytes,
          item.mtimeMs,
          item.lineCount,
          parsedPy[item.relPath],
        );
      }
    }

    const availableFileSet = new Set(Object.keys(nextFiles));
    const dependencyGraph = this.resolveDependencyGraph(
      resolvedRoot,
      nextFiles,
      availableFileSet,
    );

    const index: WorkspaceCodeIndex = {
      workspaceRoot: resolvedRoot,
      indexedAt: new Date().toISOString(),
      fileCount: Object.keys(nextFiles).length,
      truncated: collected.truncated,
      skippedFiles,
      files: nextFiles,
      dependencyGraph,
    };

    this.cache.set(cacheKey, index);
    return index;
  }

  /**
   * Invalidate a single workspace index cache entry.
   */
  invalidate(workspaceRoot: string): void {
    this.cache.delete(normalizeCacheKey(workspaceRoot));
  }

  /**
   * Clear all workspace caches (primarily for deterministic testing).
   */
  clearAll(): void {
    this.cache.clear();
  }

  /**
   * Inspect a single source file using real AST parsing while enforcing
   * strict workspace boundary checks and secret exclusion.
   */
  inspectFile(
    workspaceRoot: string,
    filePath: string,
    options: { refresh?: boolean } = {},
  ): CodeInspectionReport {
    const resolvedRoot = path.resolve(workspaceRoot);
    const absPath = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(resolvedRoot, filePath);

    assertWithinWorkspace(absPath, resolvedRoot);

    const relPath = normalizePosix(path.relative(resolvedRoot, absPath));
    const ext = path.extname(absPath).toLowerCase();
    const language = detectLanguage(ext);

    if (isProtectedSecretPath(absPath)) {
      return {
        filePath: relPath || filePath,
        exists: true,
        language,
        lineCount: 0,
        imports: [],
        functionsAndClasses: [],
        diagnostics: [
          {
            severity: "error",
            category: "security",
            message: `PROTECTED_SECRET_FILE: AST inspection of '${relPath}' is blocked.`,
          },
        ],
        summary: `Inspection blocked: '${relPath}' is a protected secret file.`,
      };
    }

    if (!fs.existsSync(absPath)) {
      return {
        filePath,
        exists: false,
        language,
        lineCount: 0,
        imports: [],
        functionsAndClasses: [],
        diagnostics: [
          {
            severity: "error",
            category: "syntax",
            message: `FILE_NOT_FOUND: '${filePath}' does not exist in workspace.`,
          },
        ],
        summary: `File '${filePath}' was not found on disk.`,
      };
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      return {
        filePath,
        exists: false,
        language,
        lineCount: 0,
        imports: [],
        functionsAndClasses: [],
        diagnostics: [
          {
            severity: "error",
            category: "syntax",
            message: `FILE_UNREADABLE: '${filePath}' could not be accessed.`,
          },
        ],
        summary: `File '${filePath}' could not be accessed.`,
      };
    }

    if (BINARY_EXTENSIONS.has(ext)) {
      return {
        filePath: relPath,
        exists: true,
        language: "binary",
        lineCount: 0,
        imports: [],
        functionsAndClasses: [],
        diagnostics: [
          {
            severity: "info",
            category: "maintainability",
            message: `Binary file '${relPath}' skipped by AST inspector.`,
          },
        ],
        summary: `'${relPath}' is a binary asset (${stat.size} bytes).`,
      };
    }

    if (stat.size > DEFAULT_MAX_FILE_SIZE_BYTES * 2) {
      return {
        filePath: relPath,
        exists: true,
        language,
        lineCount: 0,
        imports: [],
        functionsAndClasses: [],
        diagnostics: [
          {
            severity: "warning",
            category: "performance",
            message: `FILE_TOO_LARGE: '${relPath}' (${stat.size} bytes) exceeds AST inspection limit.`,
          },
        ],
        summary: `'${relPath}' exceeds the bounded AST inspection size limit.`,
      };
    }

    const content = fs.readFileSync(absPath, "utf-8");
    const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;

    let entry: IndexedFileAst | null = null;
    if (TS_JS_EXTENSIONS.has(ext)) {
      entry = this.parseTypeScriptFile(
        relPath,
        content,
        ext,
        stat.size,
        stat.mtimeMs,
        lineCount,
      );
    } else if (PY_EXTENSIONS.has(ext)) {
      const parsed = this.parsePythonBatch([{ path: relPath, content }]);
      entry = this.buildPythonEntry(
        relPath,
        stat.size,
        stat.mtimeMs,
        lineCount,
        parsed[relPath],
      );
    }

    if (!entry) {
      return {
        filePath: relPath,
        exists: true,
        language,
        lineCount,
        imports: [],
        functionsAndClasses: [],
        diagnostics: [],
        summary: `'${relPath}' (${language}) has ${lineCount} lines (non-TS/Python file).`,
      };
    }

    // Resolve imports against workspace files on disk for single-file inspection
    const resolvedDeps = new Set<string>();
    for (const imp of entry.imports) {
      const resolved = this.resolveImportSpecifier(
        resolvedRoot,
        relPath,
        imp.specifier,
        ext === ".py" ? "python" : "ts",
        undefined,
      );
      if (resolved) {
        imp.resolvedPath = resolved;
        resolvedDeps.add(resolved);
      }
    }

    // Also include cached graph info if workspace was indexed (or refresh requested)
    if (options.refresh) {
      this.buildOrRefreshIndex(resolvedRoot, { refresh: true });
    }

    const symbolLabels = entry.symbols.map((s) =>
      s.parentName ? `${s.parentName}.${s.name}` : s.name,
    );
    const importList = Array.from(new Set(entry.imports.map((i) => i.specifier)));
    const exportList = Array.from(new Set(entry.exports.map((e) => e.name)));

    return {
      filePath: relPath,
      exists: true,
      language: entry.language,
      lineCount: entry.lineCount,
      imports: importList,
      functionsAndClasses: Array.from(new Set(symbolLabels)),
      diagnostics: entry.diagnostics,
      exports: exportList,
      dependencies: Array.from(resolvedDeps),
      symbols: entry.symbols.map((s) => ({
        name: s.name,
        kind: s.kind,
        line: s.line,
        endLine: s.endLine,
        exported: s.exported,
        parentName: s.parentName,
      })),
      parseError: entry.parseError,
      summary: `${relPath} (${entry.language}, ${entry.lineCount} lines): ${entry.symbols.length} AST symbol(s), ${importList.length} import(s), ${exportList.length} export(s), ${entry.diagnostics.length} diagnostic(s).`,
    };
  }

  /**
   * Search indexed AST symbols (classes, interfaces, functions, methods, types, enums).
   */
  searchSymbols(
    workspaceRoot: string,
    options: SymbolSearchOptions = {},
  ): AstSymbolInfo[] {
    const index = this.buildOrRefreshIndex(workspaceRoot, {
      refresh: options.refresh,
    });
    const rawQuery = (options.query || "").trim().toLowerCase();
    const filePattern = (options.filePattern || "").trim().toLowerCase();
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));

    const scored: Array<{ score: number; sym: AstSymbolInfo }> = [];

    for (const fileEntry of Object.values(index.files)) {
      if (
        filePattern &&
        !fileEntry.filePath.toLowerCase().includes(filePattern)
      ) {
        continue;
      }

      for (const sym of fileEntry.symbols) {
        if (options.kind && sym.kind !== options.kind) continue;
        if (options.exportedOnly && !sym.exported) continue;

        const fullName = sym.parentName ? `${sym.parentName}.${sym.name}` : sym.name;
        const nameLower = sym.name.toLowerCase();
        const fullLower = fullName.toLowerCase();

        if (!rawQuery) {
          scored.push({ score: sym.exported ? 2 : 1, sym });
          continue;
        }

        let score = 0;
        if (nameLower === rawQuery || fullLower === rawQuery) {
          score = 100;
        } else if (nameLower.startsWith(rawQuery) || fullLower.startsWith(rawQuery)) {
          score = 60;
        } else if (nameLower.includes(rawQuery) || fullLower.includes(rawQuery)) {
          score = 30;
        }

        if (score > 0) {
          if (sym.exported) score += 5;
          scored.push({ score, sym });
        }
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const cmp = a.sym.filePath.localeCompare(b.sym.filePath);
      return cmp !== 0 ? cmp : a.sym.line - b.sym.line;
    });

    return scored.slice(0, limit).map((s) => s.sym);
  }

  /**
   * Look up declarations and AST call/import/heritage/type references for a symbol.
   */
  findReferences(
    workspaceRoot: string,
    symbolName: string,
    options: { filePattern?: string; limit?: number; refresh?: boolean } = {},
  ): ReferenceLookupResult {
    const cleanName = symbolName.trim();
    if (!cleanName) {
      return {
        symbolName: "",
        declarations: [],
        references: [],
        totalMatches: 0,
      };
    }

    const index = this.buildOrRefreshIndex(workspaceRoot, {
      refresh: options.refresh,
    });
    const filePattern = (options.filePattern || "").trim().toLowerCase();
    const limit = Math.max(1, Math.min(options.limit ?? 100, 300));

    const declarations: AstSymbolInfo[] = [];
    const references: AstReferenceInfo[] = [];

    for (const fileEntry of Object.values(index.files)) {
      if (
        filePattern &&
        !fileEntry.filePath.toLowerCase().includes(filePattern)
      ) {
        continue;
      }

      for (const sym of fileEntry.symbols) {
        const qualified = sym.parentName ? `${sym.parentName}.${sym.name}` : sym.name;
        if (sym.name === cleanName || qualified === cleanName) {
          declarations.push(sym);
        }
      }

      for (const ref of fileEntry.references) {
        if (
          ref.symbolName === cleanName ||
          ref.symbolName.endsWith(`.${cleanName}`)
        ) {
          references.push(ref);
        }
      }
    }

    declarations.sort((a, b) => a.filePath.localeCompare(b.filePath) || a.line - b.line);
    references.sort((a, b) => a.filePath.localeCompare(b.filePath) || a.line - b.line);

    const boundedRefs = references.slice(0, limit);
    return {
      symbolName: cleanName,
      declarations,
      references: boundedRefs,
      totalMatches: declarations.length + references.length,
    };
  }

  /**
   * Return the workspace dependency graph & circular dependencies (or scoped to one file).
   */
  getDependencyGraph(
    workspaceRoot: string,
    options: { filePath?: string; refresh?: boolean } = {},
  ): DependencyGraphResult & {
    focusedFile?: string;
    focusedDependencies?: string[];
    focusedDependents?: string[];
  } {
    const index = this.buildOrRefreshIndex(workspaceRoot, {
      refresh: options.refresh,
    });
    const graph = index.dependencyGraph;

    if (!options.filePath) {
      return graph;
    }

    const normalized = normalizePosix(options.filePath.replace(/^\.\//, ""));
    return {
      ...graph,
      focusedFile: normalized,
      focusedDependencies: graph.dependencies[normalized] ?? [],
      focusedDependents: graph.dependents[normalized] ?? [],
    };
  }

  private collectSourceFiles(
    root: string,
    maxDepth: number,
    maxFiles: number,
  ): { files: string[]; truncated: boolean; skippedFiles: number } {
    const files: string[] = [];
    let truncated = false;
    let skippedFiles = 0;

    // Breadth-first scan ensures root & shallow files across all top-level directories
    // are indexed before deep subtrees can exhaust `maxFiles`.
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 1 }];
    let head = 0;

    while (head < queue.length) {
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }

      const { dir, depth } = queue[head++];
      if (depth > maxDepth || !isPathWithinWorkspace(dir, root)) {
        continue;
      }

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (files.length >= maxFiles) {
          truncated = true;
          break;
        }

        const fullPath = path.join(dir, entry.name);
        if (!isPathWithinWorkspace(fullPath, root)) {
          skippedFiles++;
          continue;
        }

        if (entry.isDirectory()) {
          if (isIgnoredDirectoryName(entry.name) || entry.name.startsWith(".")) {
            continue;
          }
          if (depth + 1 <= maxDepth) {
            queue.push({ dir: fullPath, depth: depth + 1 });
          }
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (BINARY_EXTENSIONS.has(ext) || isProtectedSecretPath(entry.name)) {
            skippedFiles++;
            continue;
          }
          if (TS_JS_EXTENSIONS.has(ext) || PY_EXTENSIONS.has(ext)) {
            files.push(normalizePosix(path.relative(root, fullPath)));
          }
        }
      }
    }

    return { files, truncated, skippedFiles };
  }

  private parseTypeScriptFile(
    relPath: string,
    content: string,
    ext: string,
    sizeBytes: number,
    mtimeMs: number,
    lineCount: number,
  ): IndexedFileAst {
    const scriptKind = getScriptKind(ext);
    const sourceFile = ts.createSourceFile(
      relPath,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind,
    );

    const symbols: AstSymbolInfo[] = [];
    const imports: AstImportInfo[] = [];
    const exports: AstExportInfo[] = [];
    const references: AstReferenceInfo[] = [];
    const diagnostics: AstDiagnostic[] = [];

    const parseDiagnostics = (
      sourceFile as ts.SourceFile & { parseDiagnostics?: ts.DiagnosticWithLocation[] }
    ).parseDiagnostics;

    let parseError: string | undefined;
    if (Array.isArray(parseDiagnostics) && parseDiagnostics.length > 0) {
      for (const diag of parseDiagnostics.slice(0, 10)) {
        const { line } = getLineAndCol(sourceFile, diag.start ?? 0);
        const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
        diagnostics.push({
          line,
          severity: "error",
          category: "syntax",
          message: `TS_SYNTAX_ERROR: ${msg}`,
        });
        if (!parseError) {
          parseError = `Syntax error at line ${line}: ${msg}`;
        }
      }
    }

    const addSymbol = (sym: AstSymbolInfo) => {
      symbols.push(sym);
      if (sym.exported && !sym.parentName) {
        exports.push({
          name: sym.name,
          kind: sym.kind,
          line: sym.line,
        });
      }
    };

    const visit = (
      node: ts.Node,
      currentClass: string | undefined,
      currentCaller: string | undefined,
      topLevel: boolean,
    ) => {
      // Import declarations
      if (ts.isImportDeclaration(node)) {
        if (ts.isStringLiteral(node.moduleSpecifier)) {
          const spec = node.moduleSpecifier.text;
          const { line } = getLineAndCol(sourceFile, node.getStart(sourceFile));
          const names: string[] = [];
          const clause = node.importClause;
          const isTypeOnly = Boolean(clause?.isTypeOnly);

          if (clause?.name) {
            names.push(clause.name.text);
          }
          if (clause?.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              names.push(`* as ${clause.namedBindings.name.text}`);
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                names.push(el.name.text);
              }
            }
          }

          imports.push({
            specifier: spec,
            names,
            line,
            isTypeOnly,
            isDynamic: false,
          });

          for (const n of names) {
            const clean = n.startsWith("* as ") ? n.slice(5) : n;
            references.push({
              symbolName: clean,
              kind: "import",
              filePath: relPath,
              line,
              column: 1,
            });
          }
        }
        return;
      }

      // Re-export declarations: export { a, b } from './mod' or export { a, b }
      if (ts.isExportDeclaration(node)) {
        const { line } = getLineAndCol(sourceFile, node.getStart(sourceFile));
        const names: string[] = [];
        if (node.exportClause) {
          if (ts.isNamedExports(node.exportClause)) {
            for (const el of node.exportClause.elements) {
              names.push(el.name.text);
              exports.push({
                name: el.name.text,
                kind: "reexport",
                line,
                source:
                  node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
                    ? node.moduleSpecifier.text
                    : undefined,
              });
            }
          } else if (ts.isNamespaceExport(node.exportClause)) {
            names.push(`* as ${node.exportClause.name.text}`);
            exports.push({
              name: node.exportClause.name.text,
              kind: "reexport",
              line,
            });
          }
        } else {
          names.push("*");
          exports.push({ name: "*", kind: "reexport", line });
        }

        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          imports.push({
            specifier: node.moduleSpecifier.text,
            names,
            line,
            isTypeOnly: node.isTypeOnly,
            isDynamic: false,
          });
        }
        return;
      }

      if (ts.isExportAssignment(node)) {
        const { line } = getLineAndCol(sourceFile, node.getStart(sourceFile));
        const name = ts.isIdentifier(node.expression) ? node.expression.text : "default";
        exports.push({ name, kind: "default", line });
        ts.forEachChild(node, (child) => visit(child, currentClass, currentCaller, false));
        return;
      }

      // Classes
      if (ts.isClassDeclaration(node)) {
        const className = node.name?.text || "(anonymous class)";
        const { line, endLine } = getStartEndLines(sourceFile, node);
        const exported = hasExportModifier(node) || hasDefaultModifier(node);
        addSymbol({
          name: className,
          kind: "class",
          filePath: relPath,
          line,
          endLine,
          exported,
        });

        if (node.heritageClauses) {
          for (const hc of node.heritageClauses) {
            for (const t of hc.types) {
              if (ts.isIdentifier(t.expression)) {
                const loc = getLineAndCol(sourceFile, t.expression.getStart(sourceFile));
                references.push({
                  symbolName: t.expression.text,
                  kind: "heritage",
                  filePath: relPath,
                  line: loc.line,
                  column: loc.column,
                  callerName: className,
                });
              }
            }
          }
        }

        for (const member of node.members) {
          visit(member, className, className, false);
        }
        return;
      }

      // Class / Interface methods
      if (
        ts.isMethodDeclaration(node) ||
        ts.isMethodSignature(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)
      ) {
        const memberName = getPropertyOrIdentifierName(node.name);
        if (memberName) {
          const { line, endLine } = getStartEndLines(sourceFile, node);
          symbols.push({
            name: memberName,
            kind: "method",
            filePath: relPath,
            line,
            endLine,
            exported: false,
            parentName: currentClass,
            isAsync: hasAsyncModifier(node),
          });
          const nextCaller = currentClass ? `${currentClass}.${memberName}` : memberName;
          ts.forEachChild(node, (child) => visit(child, currentClass, nextCaller, false));
          return;
        }
      }

      // Interfaces
      if (ts.isInterfaceDeclaration(node)) {
        const { line, endLine } = getStartEndLines(sourceFile, node);
        addSymbol({
          name: node.name.text,
          kind: "interface",
          filePath: relPath,
          line,
          endLine,
          exported: hasExportModifier(node),
        });
        for (const member of node.members) {
          visit(member, node.name.text, node.name.text, false);
        }
        return;
      }

      // Type aliases & Enums
      if (ts.isTypeAliasDeclaration(node)) {
        const { line, endLine } = getStartEndLines(sourceFile, node);
        addSymbol({
          name: node.name.text,
          kind: "type",
          filePath: relPath,
          line,
          endLine,
          exported: hasExportModifier(node),
        });
      } else if (ts.isEnumDeclaration(node)) {
        const { line, endLine } = getStartEndLines(sourceFile, node);
        addSymbol({
          name: node.name.text,
          kind: "enum",
          filePath: relPath,
          line,
          endLine,
          exported: hasExportModifier(node),
        });
      }

      // Functions
      if (ts.isFunctionDeclaration(node) && node.name) {
        const { line, endLine } = getStartEndLines(sourceFile, node);
        addSymbol({
          name: node.name.text,
          kind: "function",
          filePath: relPath,
          line,
          endLine,
          exported: topLevel && (hasExportModifier(node) || hasDefaultModifier(node)),
          isAsync: hasAsyncModifier(node),
        });
        ts.forEachChild(node, (child) =>
          visit(child, undefined, node.name!.text, false),
        );
        return;
      }

      // Top-level variables (including arrow/function exports and var diagnostics)
      if (ts.isVariableStatement(node)) {
        const stmtExported = hasExportModifier(node);
        const isVar =
          (node.declarationList.flags & ts.NodeFlags.Let) === 0 &&
          (node.declarationList.flags & ts.NodeFlags.Const) === 0;
        if (isVar) {
          const { line } = getLineAndCol(sourceFile, node.getStart(sourceFile));
          diagnostics.push({
            line,
            severity: "info",
            category: "maintainability",
            message: "Uses 'var' declaration; prefer 'const' or 'let'.",
          });
        }

        for (const decl of node.declarationList.declarations) {
          if (decl.type) {
            visit(decl.type, currentClass, currentCaller, false);
          }
          if (topLevel && ts.isIdentifier(decl.name)) {
            const init = decl.initializer;
            const isFn =
              init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
            const { line, endLine } = getStartEndLines(sourceFile, decl);
            addSymbol({
              name: decl.name.text,
              kind: isFn ? "function" : "variable",
              filePath: relPath,
              line,
              endLine,
              exported: stmtExported,
              isAsync: init ? hasAsyncModifier(init) : false,
            });
            if (init) {
              visit(init, undefined, decl.name.text, false);
            }
          } else if (decl.initializer) {
            visit(decl.initializer, currentClass, currentCaller, false);
          }
        }
        return;
      }

      // Calls & dynamic import()/require()
      if (ts.isCallExpression(node)) {
        const loc = getLineAndCol(sourceFile, node.getStart(sourceFile));
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const arg = node.arguments[0];
          if (arg && ts.isStringLiteral(arg)) {
            imports.push({
              specifier: arg.text,
              names: ["*"],
              line: loc.line,
              isDynamic: true,
            });
          }
        } else if (ts.isIdentifier(node.expression)) {
          const callee = node.expression.text;
          references.push({
            symbolName: callee,
            kind: "call",
            filePath: relPath,
            line: loc.line,
            column: loc.column,
            callerName: currentCaller,
          });
          if (callee === "require" && node.arguments.length === 1) {
            const arg = node.arguments[0];
            if (ts.isStringLiteral(arg)) {
              imports.push({
                specifier: arg.text,
                names: ["default"],
                line: loc.line,
                isDynamic: true,
              });
            }
          } else if (callee === "eval") {
            diagnostics.push({
              line: loc.line,
              severity: "warning",
              category: "security",
              message: "Unsafe dynamic code execution via 'eval()' detected.",
            });
          }
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          const propName = node.expression.name.text;
          const objName = ts.isIdentifier(node.expression.expression)
            ? node.expression.expression.text
            : undefined;
          references.push({
            symbolName: propName,
            kind: "call",
            filePath: relPath,
            line: loc.line,
            column: loc.column,
            callerName: currentCaller,
          });
          if (objName) {
            references.push({
              symbolName: `${objName}.${propName}`,
              kind: "call",
              filePath: relPath,
              line: loc.line,
              column: loc.column,
              callerName: currentCaller,
            });
          }
        }
      }

      // Instantiations: new ClassName(...)
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
        const loc = getLineAndCol(sourceFile, node.expression.getStart(sourceFile));
        references.push({
          symbolName: node.expression.text,
          kind: "instantiation",
          filePath: relPath,
          line: loc.line,
          column: loc.column,
          callerName: currentCaller,
        });
      }

      // Type references
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
        const loc = getLineAndCol(sourceFile, node.typeName.getStart(sourceFile));
        references.push({
          symbolName: node.typeName.text,
          kind: "type",
          filePath: relPath,
          line: loc.line,
          column: loc.column,
          callerName: currentCaller,
        });
      }

      // AST-verified `any` keyword (ignores comments and string literals!)
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const loc = getLineAndCol(sourceFile, node.getStart(sourceFile));
        diagnostics.push({
          line: loc.line,
          severity: "warning",
          category: "type",
          message: "Explicit 'any' type annotation weakens TypeScript type safety.",
        });
      }

      // Empty catch block check
      if (ts.isCatchClause(node) && node.block.statements.length === 0) {
        const loc = getLineAndCol(sourceFile, node.getStart(sourceFile));
        diagnostics.push({
          line: loc.line,
          severity: "info",
          category: "maintainability",
          message: "Empty catch block swallows errors silently.",
        });
      }

      ts.forEachChild(node, (child) =>
        visit(child, currentClass, currentCaller, false),
      );
    };

    for (const stmt of sourceFile.statements) {
      visit(stmt, undefined, undefined, true);
    }

    return {
      filePath: relPath,
      language: detectLanguage(ext),
      lineCount,
      sizeBytes,
      mtimeMs,
      symbols,
      imports,
      exports,
      references,
      diagnostics,
      parseError,
    };
  }

  private resolvePythonCommand(): string | null {
    if (this.cachedPythonCmd !== undefined) {
      return this.cachedPythonCmd;
    }

    const candidates = [
      process.env.SORA_PYTHON,
      process.env.PYTHON,
      "python",
      "python3",
    ].filter((v): v is string => Boolean(v && v.trim()));

    for (const cmd of candidates) {
      try {
        execFileSync(cmd, ["--version"], {
          encoding: "utf-8",
          timeout: 3000,
          stdio: "pipe",
          windowsHide: true,
        });
        this.cachedPythonCmd = cmd;
        return cmd;
      } catch {
        // Try next candidate
      }
    }

    this.cachedPythonCmd = null;
    return null;
  }

  private parsePythonBatch(
    files: Array<{ path: string; content: string }>,
  ): Record<string, RawPythonParseResult> {
    if (files.length === 0) return {};

    const pyCmd = this.resolvePythonCommand();
    if (!pyCmd) {
      const fallback: Record<string, RawPythonParseResult> = {};
      for (const f of files) {
        fallback[f.path] = {
          diagnostics: [
            {
              severity: "warning",
              category: "syntax",
              message: "Python executable unavailable for stdlib AST analysis.",
            },
          ],
          parseError: "Python executable unavailable",
        };
      }
      return fallback;
    }

    try {
      const stdout = execFileSync(pyCmd, ["-c", PYTHON_AST_SCRIPT], {
        input: JSON.stringify({ files }),
        encoding: "utf-8",
        timeout: 15000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      return JSON.parse(stdout || "{}") as Record<string, RawPythonParseResult>;
    } catch (err: any) {
      const msg = String(err?.message || "Python AST worker failed");
      const errored: Record<string, RawPythonParseResult> = {};
      for (const f of files) {
        errored[f.path] = {
          diagnostics: [
            {
              severity: "warning",
              category: "syntax",
              message: `Python AST analysis error: ${msg}`,
            },
          ],
          parseError: msg,
        };
      }
      return errored;
    }
  }

  private buildPythonEntry(
    relPath: string,
    sizeBytes: number,
    mtimeMs: number,
    lineCount: number,
    raw: RawPythonParseResult | undefined,
  ): IndexedFileAst {
    const data = raw || {};
    return {
      filePath: relPath,
      language: "python",
      lineCount,
      sizeBytes,
      mtimeMs,
      symbols: (data.symbols || []).map((s) => ({ ...s, filePath: relPath })),
      imports: (data.imports || []).map((i) => ({ ...i })),
      exports: data.exports || [],
      references: (data.references || []).map((r) => ({ ...r, filePath: relPath })),
      diagnostics: data.diagnostics || [],
      parseError: data.parseError,
    };
  }

  private resolveDependencyGraph(
    workspaceRoot: string,
    files: Record<string, IndexedFileAst>,
    availableFileSet: Set<string>,
  ): DependencyGraphResult {
    const dependencies: Record<string, string[]> = {};
    const dependents: Record<string, string[]> = {};
    let totalEdges = 0;

    for (const relPath of Object.keys(files)) {
      dependencies[relPath] = [];
      dependents[relPath] = [];
    }

    for (const [relPath, entry] of Object.entries(files)) {
      const lang: "python" | "ts" = entry.language === "python" ? "python" : "ts";
      const targets = new Set<string>();

      for (const imp of entry.imports) {
        const resolved = this.resolveImportSpecifier(
          workspaceRoot,
          relPath,
          imp.specifier,
          lang,
          availableFileSet,
          imp.names,
        );
        if (resolved && resolved !== relPath) {
          imp.resolvedPath = resolved;
          targets.add(resolved);
        }
      }

      const sortedTargets = Array.from(targets).sort();
      dependencies[relPath] = sortedTargets;
      totalEdges += sortedTargets.length;
      for (const target of sortedTargets) {
        if (!dependents[target]) {
          dependents[target] = [];
        }
        dependents[target].push(relPath);
      }
    }

    for (const key of Object.keys(dependents)) {
      dependents[key].sort();
    }

    const circularDependencies = this.detectCircularDependencies(dependencies);

    return {
      totalFiles: Object.keys(files).length,
      totalEdges,
      dependencies,
      dependents,
      circularDependencies,
    };
  }

  private resolveImportSpecifier(
    workspaceRoot: string,
    fromRelPath: string,
    specifier: string,
    lang: "ts" | "python",
    availableFiles?: Set<string>,
    importedNames?: string[],
  ): string | undefined {
    const candidateExists = (relCandidate: string): boolean => {
      const norm = normalizePosix(relCandidate);
      if (availableFiles && availableFiles.has(norm)) return true;
      const abs = path.resolve(workspaceRoot, norm);
      if (!isPathWithinWorkspace(abs, workspaceRoot)) return false;
      try {
        return fs.statSync(abs).isFile();
      } catch {
        return false;
      }
    };

    const fromDir = path.posix.dirname(normalizePosix(fromRelPath));

    if (lang === "ts") {
      let baseRel: string | null = null;
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        baseRel = path.posix.normalize(path.posix.join(fromDir, specifier));
      } else if (specifier.startsWith("@/")) {
        baseRel = path.posix.normalize(specifier.slice(2));
      } else {
        return undefined; // External npm package or builtin
      }

      if (baseRel.startsWith("..")) return undefined;

      const candidates = new Set<string>([baseRel]);
      // Handle ESM-style .js -> .ts / .tsx imports
      if (/\.(?:mjs|cjs|js|jsx)$/i.test(baseRel)) {
        const stem = baseRel.replace(/\.(?:mjs|cjs|js|jsx)$/i, "");
        candidates.add(`${stem}.ts`);
        candidates.add(`${stem}.tsx`);
        candidates.add(`${stem}.mts`);
      }

      for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]) {
        candidates.add(`${baseRel}${ext}`);
      }
      for (const idx of ["index.ts", "index.tsx", "index.js", "index.jsx"]) {
        candidates.add(path.posix.join(baseRel, idx));
      }

      for (const candidate of candidates) {
        if (candidateExists(candidate)) {
          return candidate;
        }
      }
      return undefined;
    }

    // Python import resolution
    const candidates: string[] = [];
    if (specifier.startsWith(".")) {
      const match = /^(\.+)(.*)$/.exec(specifier);
      if (!match) return undefined;
      const dots = match[1].length;
      const modRest = match[2].replace(/\./g, "/");
      let baseDir = fromDir;
      for (let i = 1; i < dots; i++) {
        baseDir = path.posix.dirname(baseDir);
      }
      const joined = modRest
        ? path.posix.normalize(path.posix.join(baseDir, modRest))
        : baseDir;
      if (joined.startsWith("..")) return undefined;

      if (modRest) {
        candidates.push(`${joined}.py`, path.posix.join(joined, "__init__.py"));
      } else if (importedNames) {
        for (const name of importedNames) {
          if (name && name !== "*") {
            const sub = path.posix.join(joined, name);
            candidates.push(`${sub}.py`, path.posix.join(sub, "__init__.py"));
          }
        }
      }
    } else {
      const modPath = specifier.replace(/\./g, "/");
      candidates.push(`${modPath}.py`, path.posix.join(modPath, "__init__.py"));
      if (importedNames) {
        for (const name of importedNames) {
          if (name && name !== "*") {
            candidates.push(path.posix.join(modPath, `${name}.py`));
          }
        }
      }
    }

    for (const candidate of candidates) {
      const clean = normalizePosix(candidate).replace(/^\.\//, "");
      if (!clean.startsWith("..") && candidateExists(clean)) {
        return clean;
      }
    }
    return undefined;
  }

  private detectCircularDependencies(
    dependencies: Record<string, string[]>,
  ): string[][] {
    const state = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];
    const seenKeys = new Set<string>();
    const cycles: string[][] = [];

    const nodes = Object.keys(dependencies).sort();

    const canonicalizeCycle = (cycle: string[]): string[] => {
      if (cycle.length <= 1) return cycle;
      let minIdx = 0;
      for (let i = 1; i < cycle.length; i++) {
        if (cycle[i] < cycle[minIdx]) minIdx = i;
      }
      const rotated = [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
      return [...rotated, rotated[0]];
    };

    const dfs = (node: string) => {
      if (cycles.length >= MAX_CYCLE_COUNT) return;
      state.set(node, 1);
      stack.push(node);

      for (const next of dependencies[node] || []) {
        if (cycles.length >= MAX_CYCLE_COUNT) break;
        const nextState = state.get(next) ?? 0;
        if (nextState === 1) {
          const idx = stack.indexOf(next);
          if (idx !== -1) {
            const rawCycle = stack.slice(idx);
            const canonical = canonicalizeCycle(rawCycle);
            const key = canonical.join(" -> ");
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              cycles.push(canonical);
            }
          }
        } else if (nextState === 0 && dependencies[next]) {
          dfs(next);
        }
      }

      stack.pop();
      state.set(node, 2);
    };

    for (const node of nodes) {
      if ((state.get(node) ?? 0) === 0) {
        dfs(node);
      }
    }

    return cycles;
  }
}

export const projectAstIndexer = new ProjectAstIndexer();
