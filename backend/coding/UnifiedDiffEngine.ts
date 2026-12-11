/**
 * MYRAA — Phase 16.4: UnifiedDiffEngine
 *
 * Deterministic unified-diff parsing, validation, dry-run previewing, and generation:
 *   - Multi-file and multi-hunk unified diff parsing (`--- a/...`, `+++ b/...`, `@@ ... @@`).
 *   - Supports file modification, creation (`--- /dev/null`), and deletion (`+++ /dev/null`).
 *   - Strict context verification, hunk overlap detection, ambiguity rejection, and conflict detection.
 *   - Enforces workspace boundary containment (`assertWithinWorkspace`) and protected path blocks.
 *   - Produces dry-run previews with exact before/after content and SHA-256 hashes without writing disk.
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { assertWithinWorkspace } from "../security/PermissionManager.ts";
import { isProtectedSecretPath } from "../projects/ProjectAstIndexer.ts";
import type {
  PatchOperationType,
  PatchPreviewFileSummary,
  PatchPreviewResult,
} from "./CodingEngineerTypes.ts";

export interface DiffHunkLine {
  type: "context" | "remove" | "add";
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: DiffHunkLine[];
  oldLines: string[];
  newLines: string[];
  noNewlineAtEndOld?: boolean;
  noNewlineAtEndNew?: boolean;
}

export interface ParsedFileDiff {
  filePath: string;
  oldPath: string;
  newPath: string;
  operation: PatchOperationType;
  hunks: DiffHunk[];
}

export interface ParseDiffResult {
  valid: boolean;
  files: ParsedFileDiff[];
  errors: string[];
}

export interface PreviewOptions {
  strictUniqueContext?: boolean;
  isProtectedPathFn?: (relPath: string) => boolean;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

const PROTECTED_DIFF_PATTERNS: RegExp[] = [
  /^\.env(?:\.|$)/i,
  /\/\.env(?:\.|$)/i,
  /^\.git(?:\/|$)/i,
  /\/\.git(?:\/|$)/i,
  /\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i,
  /\bcredentials(?:\.|$)/i,
  /\bprivate[_-]?key\b/i,
  /(?:^|\/)node_modules(?:\/|$)/i,
  /\bsecrets?\.(?:json|enc|yml|yaml)\b/i,
];

export function sha256Hex(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function normalizeDiffPath(rawHeaderPath: string): string {
  // Strip optional tab timestamp (e.g. "--- a/foo.ts\t2026-...")
  const noTab = rawHeaderPath.split("\t")[0].trim();
  const clean = noTab.replace(/^["']|["']$/g, "").trim().replace(/\\/g, "/");
  if (clean === "/dev/null") return "/dev/null";
  if (clean.startsWith("a/") || clean.startsWith("b/")) {
    return clean.slice(2);
  }
  return clean.replace(/^\.\//, "");
}

function isUnsafeDiffPath(relPath: string): boolean {
  if (!relPath || relPath === "/dev/null") return true;
  if (relPath.includes("\0") || relPath.startsWith("//") || relPath.startsWith("/")) {
    return true;
  }
  if (/^[a-zA-Z]:/.test(relPath)) return true;
  const parts = relPath.split("/");
  if (parts.some((p) => p === ".." || p === "")) return true;
  return false;
}

function isDefaultProtectedPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return (
    PROTECTED_DIFF_PATTERNS.some((pat) => pat.test(norm)) ||
    isProtectedSecretPath(norm)
  );
}

function splitContentLines(content: string): {
  lines: string[];
  eol: "\r\n" | "\n";
  hadTrailingNewline: boolean;
} {
  if (content.length === 0) {
    return { lines: [], eol: "\n", hadTrailingNewline: false };
  }
  const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const normalized = content.replace(/\r\n/g, "\n");
  const hadTrailingNewline = normalized.endsWith("\n");
  const rawLines = normalized.split("\n");
  if (hadTrailingNewline) {
    rawLines.pop();
  }
  return { lines: rawLines, eol, hadTrailingNewline };
}

function joinContentLines(
  lines: string[],
  eol: "\r\n" | "\n",
  trailingNewline: boolean,
): string {
  if (lines.length === 0) return "";
  const joined = lines.join(eol);
  return trailingNewline ? `${joined}${eol}` : joined;
}

function sliceMatches(haystack: string[], startIdx: number, needle: string[]): boolean {
  if (startIdx < 0 || startIdx + needle.length > haystack.length) return false;
  for (let i = 0; i < needle.length; i++) {
    if (haystack[startIdx + i] !== needle[i]) return false;
  }
  return true;
}

export class UnifiedDiffEngine {
  /**
   * Parses and validates a unified diff string (single or multi-file, multi-hunk).
   */
  parseUnifiedDiff(rawPatch: string): ParseDiffResult {
    if (typeof rawPatch !== "string" || rawPatch.trim().length === 0) {
      return { valid: false, files: [], errors: ["MALFORMED_DIFF: Patch content is empty."] };
    }

    const lines = rawPatch.replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    const files: ParsedFileDiff[] = [];
    const errors: string[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Skip harmless git preamble / blank separators between file blocks
      if (
        line.trim() === "" ||
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("new file mode ") ||
        line.startsWith("deleted file mode ")
      ) {
        i++;
        continue;
      }

      if (!line.startsWith("--- ")) {
        errors.push(`MALFORMED_DIFF: Unexpected line ${i + 1} outside hunk/file header: '${line.slice(0, 80)}'`);
        return { valid: false, files, errors };
      }

      const oldPath = normalizeDiffPath(line.slice(4));
      i++;
      if (i >= lines.length || !lines[i].startsWith("+++ ")) {
        errors.push(`MALFORMED_DIFF: Expected '+++ ' header after '--- ${oldPath}' at line ${i + 1}.`);
        return { valid: false, files, errors };
      }

      const newPath = normalizeDiffPath(lines[i].slice(4));
      i++;

      let operation: PatchOperationType = "modify";
      let filePath = newPath;
      if (oldPath === "/dev/null" && newPath === "/dev/null") {
        errors.push("MALFORMED_DIFF: Both '---' and '+++' cannot be '/dev/null'.");
        return { valid: false, files, errors };
      } else if (oldPath === "/dev/null") {
        operation = "create";
        filePath = newPath;
      } else if (newPath === "/dev/null") {
        operation = "delete";
        filePath = oldPath;
      } else if (oldPath !== newPath) {
        errors.push(`MALFORMED_DIFF: Mismatched file headers '${oldPath}' vs '${newPath}'.`);
        return { valid: false, files, errors };
      }

      if (isUnsafeDiffPath(filePath)) {
        errors.push(`INVALID_DIFF_PATH: Unsafe or traversal target path '${filePath}'.`);
        return { valid: false, files, errors };
      }

      const hunks: DiffHunk[] = [];
      while (i < lines.length && lines[i].startsWith("@@ ")) {
        const headerLine = lines[i];
        const m = HUNK_HEADER_RE.exec(headerLine);
        if (!m) {
          errors.push(`MALFORMED_HUNK_HEADER: Invalid hunk header at line ${i + 1}: '${headerLine}'`);
          return { valid: false, files, errors };
        }

        const oldStart = parseInt(m[1], 10);
        const oldCount = m[2] !== undefined ? parseInt(m[2], 10) : 1;
        const newStart = parseInt(m[3], 10);
        const newCount = m[4] !== undefined ? parseInt(m[4], 10) : 1;
        i++;

        const hunkLines: DiffHunkLine[] = [];
        const oldLines: string[] = [];
        const newLines: string[] = [];
        let seenOld = 0;
        let seenNew = 0;
        let lastLineKind: "context" | "remove" | "add" | null = null;
        let noNewlineAtEndOld = false;
        let noNewlineAtEndNew = false;

        while (i < lines.length && (seenOld < oldCount || seenNew < newCount || lines[i].startsWith("\\"))) {
          const hl = lines[i];
          if (hl.startsWith("\\ No newline at end of file")) {
            if (lastLineKind === "remove" || lastLineKind === "context") noNewlineAtEndOld = true;
            if (lastLineKind === "add" || lastLineKind === "context") noNewlineAtEndNew = true;
            i++;
            continue;
          }
          if (hl.startsWith("@@ ") || hl.startsWith("--- ") || hl.startsWith("diff --git ")) {
            break;
          }

          if (hl.startsWith(" ")) {
            const text = hl.slice(1);
            hunkLines.push({ type: "context", text });
            oldLines.push(text);
            newLines.push(text);
            seenOld++;
            seenNew++;
            lastLineKind = "context";
            i++;
          } else if (hl.startsWith("-")) {
            const text = hl.slice(1);
            hunkLines.push({ type: "remove", text });
            oldLines.push(text);
            seenOld++;
            lastLineKind = "remove";
            i++;
          } else if (hl.startsWith("+")) {
            const text = hl.slice(1);
            hunkLines.push({ type: "add", text });
            newLines.push(text);
            seenNew++;
            lastLineKind = "add";
            i++;
          } else if (hl === "" && seenOld < oldCount && seenNew < newCount) {
            // Tolerate trimmed trailing space on blank context lines strictly within expected counts
            hunkLines.push({ type: "context", text: "" });
            oldLines.push("");
            newLines.push("");
            seenOld++;
            seenNew++;
            lastLineKind = "context";
            i++;
          } else {
            errors.push(`MALFORMED_HUNK_BODY: Invalid diff line at line ${i + 1}: '${hl.slice(0, 80)}'`);
            return { valid: false, files, errors };
          }
        }

        if (seenOld !== oldCount || seenNew !== newCount) {
          errors.push(
            `HUNK_COUNT_MISMATCH: '${filePath}' ${headerLine} expected (-${oldCount},+${newCount}), parsed (-${seenOld},+${seenNew}).`,
          );
          return { valid: false, files, errors };
        }

        hunks.push({
          oldStart,
          oldCount,
          newStart,
          newCount,
          header: headerLine,
          lines: hunkLines,
          oldLines,
          newLines,
          noNewlineAtEndOld,
          noNewlineAtEndNew,
        });
      }

      if (hunks.length === 0) {
        errors.push(`MALFORMED_DIFF: File block for '${filePath}' has no hunks.`);
        return { valid: false, files, errors };
      }

      files.push({ filePath, oldPath, newPath, operation, hunks });
    }

    if (files.length === 0) {
      errors.push("MALFORMED_DIFF: No file diff blocks found.");
      return { valid: false, files, errors };
    }

    // Reject duplicate file entries in the same patch payload
    const seenFiles = new Set<string>();
    for (const f of files) {
      if (seenFiles.has(f.filePath)) {
        errors.push(`DUPLICATE_FILE_DIFF: Multiple diff blocks target '${f.filePath}'.`);
        return { valid: false, files, errors };
      }
      seenFiles.add(f.filePath);
    }

    return { valid: true, files, errors };
  }

  /**
   * Dry-run preview against workspace disk state without mutating any file.
   * Performs workspace boundary checks, protected path checks, context verification,
   * ambiguity detection, hunk overlap checks, and conflict detection.
   */
  previewPatch(
    workspaceRoot: string,
    rawPatch: string,
    options: PreviewOptions = {},
  ): PatchPreviewResult {
    const resolvedRoot = path.resolve(workspaceRoot);
    const parsed = this.parseUnifiedDiff(rawPatch);
    if (!parsed.valid) {
      return { valid: false, errors: parsed.errors, files: [], targetFiles: [] };
    }

    const errors: string[] = [];
    const previews: PatchPreviewFileSummary[] = [];

    for (const fileDiff of parsed.files) {
      if (isDefaultProtectedPath(fileDiff.filePath) || options.isProtectedPathFn?.(fileDiff.filePath)) {
        errors.push(
          `PROTECTED_PATH_VIOLATION: Target '${fileDiff.filePath}' is a protected path.`,
        );
        continue;
      }

      let absPath: string;
      try {
        absPath = assertWithinWorkspace(fileDiff.filePath, resolvedRoot);
      } catch (err: any) {
        errors.push(String(err?.message || err));
        continue;
      }

      const existsBefore = fs.existsSync(absPath);

      if (fileDiff.operation === "create") {
        if (existsBefore) {
          errors.push(`FILE_ALREADY_EXISTS: Cannot create '${fileDiff.filePath}' because it already exists (refusing silent overwrite).`);
          continue;
        }
        const applied = this.applyHunksToContent("", fileDiff, options);
        if (!applied.ok) {
          errors.push(...applied.errors);
          continue;
        }
        const afterContent = applied.afterContent!;
        previews.push({
          filePath: fileDiff.filePath,
          operation: "create",
          existsBefore: false,
          currentHash: null,
          predictedHash: sha256Hex(afterContent),
          hunksApplied: fileDiff.hunks.length,
          linesAdded: applied.linesAdded,
          linesRemoved: applied.linesRemoved,
          beforeContent: null,
          afterContent,
        });
        continue;
      }

      if (!existsBefore) {
        errors.push(`FILE_NOT_FOUND: Cannot ${fileDiff.operation} '${fileDiff.filePath}' because it does not exist on disk.`);
        continue;
      }

      const stat = fs.statSync(absPath);
      if (!stat.isFile()) {
        errors.push(`NOT_A_FILE: '${fileDiff.filePath}' is not a regular file.`);
        continue;
      }

      const beforeContent = fs.readFileSync(absPath, "utf-8");
      const currentHash = sha256Hex(beforeContent);
      const applied = this.applyHunksToContent(beforeContent, fileDiff, options);
      if (!applied.ok) {
        errors.push(...applied.errors);
        continue;
      }

      if (fileDiff.operation === "delete") {
        // Verify all non-empty lines in file were removed by deletion hunks
        if (applied.afterContent!.length > 0) {
          errors.push(
            `DELETE_INCOMPLETE: Deletion diff for '${fileDiff.filePath}' leaves remaining content.`,
          );
          continue;
        }
        previews.push({
          filePath: fileDiff.filePath,
          operation: "delete",
          existsBefore: true,
          currentHash,
          predictedHash: null,
          hunksApplied: fileDiff.hunks.length,
          linesAdded: applied.linesAdded,
          linesRemoved: applied.linesRemoved,
          beforeContent,
          afterContent: null,
        });
        continue;
      }

      const afterContent = applied.afterContent!;
      previews.push({
        filePath: fileDiff.filePath,
        operation: "modify",
        existsBefore: true,
        currentHash,
        predictedHash: sha256Hex(afterContent),
        hunksApplied: fileDiff.hunks.length,
        linesAdded: applied.linesAdded,
        linesRemoved: applied.linesRemoved,
        beforeContent,
        afterContent,
      });
    }

    return {
      valid: errors.length === 0,
      errors,
      files: previews,
      targetFiles: parsed.files.map((f) => f.filePath),
    };
  }

  /**
   * Generates a real contextual unified diff string between `beforeContent` and `afterContent`.
   */
  createUnifiedDiff(
    filePath: string,
    beforeContent: string,
    afterContent: string,
    contextLines = 3,
  ): string {
    const cleanPath = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
    const beforeLines = splitContentLines(beforeContent).lines;
    const afterLines = splitContentLines(afterContent).lines;

    if (beforeContent === afterContent) {
      return "";
    }

    // Compute LCS edit script (for typical coding files)
    const n = beforeLines.length;
    const m = afterLines.length;
    if (n * m <= 2_500_000) {
      const ops = this.computeLineEditOps(beforeLines, afterLines);
      const hunks = this.buildHunksFromOps(ops, contextLines);
      if (hunks.length === 0) return "";
      const header = [
        `--- ${beforeLines.length === 0 && beforeContent.length === 0 ? "/dev/null" : `a/${cleanPath}`}`,
        `+++ ${afterLines.length === 0 && afterContent.length === 0 ? "/dev/null" : `b/${cleanPath}`}`,
      ];
      return [...header, ...hunks].join("\n") + "\n";
    }

    // Whole-file fallback hunk for unusually huge inputs
    const out: string[] = [
      `--- a/${cleanPath}`,
      `+++ b/${cleanPath}`,
      `@@ -${n === 0 ? 0 : 1},${n} +${m === 0 ? 0 : 1},${m} @@`,
      ...beforeLines.map((l) => `-${l}`),
      ...afterLines.map((l) => `+${l}`),
    ];
    return out.join("\n") + "\n";
  }

  private applyHunksToContent(
    beforeContent: string,
    fileDiff: ParsedFileDiff,
    options: PreviewOptions,
  ): {
    ok: boolean;
    afterContent?: string;
    errors: string[];
    linesAdded: number;
    linesRemoved: number;
  } {
    const { lines, eol, hadTrailingNewline } = splitContentLines(beforeContent);
    const errors: string[] = [];

    // Resolve and validate every hunk match position BEFORE splicing
    const resolvedSpans: Array<{
      hunkIndex: number;
      startIdx: number;
      hunk: DiffHunk;
    }> = [];

    for (let idx = 0; idx < fileDiff.hunks.length; idx++) {
      const hunk = fileDiff.hunks[idx];
      if (hunk.oldLines.length === 0) {
        const targetPos = Math.max(0, Math.min(lines.length, hunk.oldStart === 0 ? 0 : hunk.oldStart));
        resolvedSpans.push({ hunkIndex: idx + 1, startIdx: targetPos, hunk });
        continue;
      }

      const expectedIdx = Math.max(0, hunk.oldStart - 1);
      const allMatches: number[] = [];
      for (let pos = 0; pos <= lines.length - hunk.oldLines.length; pos++) {
        if (sliceMatches(lines, pos, hunk.oldLines)) {
          allMatches.push(pos);
        }
      }

      if (allMatches.length === 0) {
        errors.push(
          `PATCH_CONFLICT: Hunk #${idx + 1} (${hunk.header}) in '${fileDiff.filePath}' does not match current file content.`,
        );
        return { ok: false, errors, linesAdded: 0, linesRemoved: 0 };
      }

      const exactMatched = allMatches.includes(expectedIdx);
      if (allMatches.length > 1 && (options.strictUniqueContext || !exactMatched)) {
        errors.push(
          `PATCH_AMBIGUOUS: Hunk #${idx + 1} (${hunk.header}) in '${fileDiff.filePath}' matches multiple locations (lines ${allMatches.map((p) => p + 1).join(", ")}). Provide additional context lines.`,
        );
        return { ok: false, errors, linesAdded: 0, linesRemoved: 0 };
      }

      const chosenIdx = exactMatched ? expectedIdx : allMatches[0];
      resolvedSpans.push({ hunkIndex: idx + 1, startIdx: chosenIdx, hunk });
    }

    // Verify strictly monotonic non-overlapping hunks
    for (let k = 1; k < resolvedSpans.length; k++) {
      const prev = resolvedSpans[k - 1];
      const curr = resolvedSpans[k];
      const prevEnd = prev.startIdx + prev.hunk.oldLines.length;
      if (curr.startIdx < prevEnd) {
        errors.push(
          `HUNK_OVERLAP_CONFLICT: Hunk #${curr.hunkIndex} overlaps with Hunk #${prev.hunkIndex} in '${fileDiff.filePath}'.`,
        );
        return { ok: false, errors, linesAdded: 0, linesRemoved: 0 };
      }
    }

    // Apply hunks deterministically from start to end
    const outLines: string[] = [];
    let cursor = 0;
    let linesAdded = 0;
    let linesRemoved = 0;

    for (const span of resolvedSpans) {
      while (cursor < span.startIdx) {
        outLines.push(lines[cursor++]);
      }
      for (const hl of span.hunk.lines) {
        if (hl.type === "add") linesAdded++;
        if (hl.type === "remove") linesRemoved++;
      }
      outLines.push(...span.hunk.newLines);
      cursor += span.hunk.oldLines.length;
    }

    while (cursor < lines.length) {
      outLines.push(lines[cursor++]);
    }

    const lastHunk = resolvedSpans[resolvedSpans.length - 1]?.hunk;
    let finalTrailingNewline = hadTrailingNewline;
    if (fileDiff.operation === "create") {
      finalTrailingNewline = !lastHunk?.noNewlineAtEndNew;
    } else if (lastHunk && cursor === lines.length) {
      if (lastHunk.noNewlineAtEndNew) {
        finalTrailingNewline = false;
      } else if (lastHunk.noNewlineAtEndOld && !lastHunk.noNewlineAtEndNew) {
        finalTrailingNewline = true;
      }
    }

    return {
      ok: true,
      afterContent: joinContentLines(outLines, eol, finalTrailingNewline),
      errors: [],
      linesAdded,
      linesRemoved,
    };
  }

  private computeLineEditOps(
    a: string[],
    b: string[],
  ): Array<{ kind: "equal" | "del" | "add"; text: string; oldLine: number; newLine: number }> {
    const n = a.length;
    const m = b.length;
    const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    const ops: Array<{ kind: "equal" | "del" | "add"; text: string; oldLine: number; newLine: number }> = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push({ kind: "equal", text: a[i], oldLine: i + 1, newLine: j + 1 });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ kind: "del", text: a[i], oldLine: i + 1, newLine: j + 1 });
        i++;
      } else {
        ops.push({ kind: "add", text: b[j], oldLine: i + 1, newLine: j + 1 });
        j++;
      }
    }
    while (i < n) {
      ops.push({ kind: "del", text: a[i], oldLine: i + 1, newLine: m + 1 });
      i++;
    }
    while (j < m) {
      ops.push({ kind: "add", text: b[j], oldLine: n + 1, newLine: j + 1 });
      j++;
    }
    return ops;
  }

  private buildHunksFromOps(
    ops: Array<{ kind: "equal" | "del" | "add"; text: string; oldLine: number; newLine: number }>,
    contextLines: number,
  ): string[] {
    const changeIndices: number[] = [];
    for (let idx = 0; idx < ops.length; idx++) {
      if (ops[idx].kind !== "equal") changeIndices.push(idx);
    }
    if (changeIndices.length === 0) return [];

    const groups: Array<[number, number]> = [];
    let gStart = Math.max(0, changeIndices[0] - contextLines);
    let gEnd = Math.min(ops.length - 1, changeIndices[0] + contextLines);

    for (let k = 1; k < changeIndices.length; k++) {
      const cIdx = changeIndices[k];
      const nextStart = Math.max(0, cIdx - contextLines);
      const nextEnd = Math.min(ops.length - 1, cIdx + contextLines);
      if (nextStart <= gEnd + 1) {
        gEnd = Math.max(gEnd, nextEnd);
      } else {
        groups.push([gStart, gEnd]);
        gStart = nextStart;
        gEnd = nextEnd;
      }
    }
    groups.push([gStart, gEnd]);

    const hunks: string[] = [];
    for (const [start, end] of groups) {
      const slice = ops.slice(start, end + 1);
      const oldCount = slice.filter((o) => o.kind === "equal" || o.kind === "del").length;
      const newCount = slice.filter((o) => o.kind === "equal" || o.kind === "add").length;
      const oldStart = oldCount === 0 ? 0 : slice[0].oldLine;
      const newStart = newCount === 0 ? 0 : slice[0].newLine;
      hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
      for (const op of slice) {
        if (op.kind === "equal") hunks.push(` ${op.text}`);
        else if (op.kind === "del") hunks.push(`-${op.text}`);
        else hunks.push(`+${op.text}`);
      }
    }
    return hunks;
  }
}

export const unifiedDiffEngine = new UnifiedDiffEngine();
