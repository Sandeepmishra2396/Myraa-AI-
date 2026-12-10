/**
 * MYRAA — Phase 14.6: Safe Document Ingestion Bridge (`DocumentLearningBridge`)
 *
 * Bridges existing document parsers (`KnowledgeManager`, `DocumentUnderstanding`,
 * `DocumentExtractor`, `ContentExtractor`, `PdfExtractor`, `Chunker`) into
 * `PromptKnowledgeExtractor` -> `MemoryQualityValidator` -> `GoverningMemoryGate`
 * (or RAM-only `SessionContextManager` when `temporaryOnly: true`).
 *
 * Security Invariants:
 *   - Reuses workspace boundary / realpath symlink checks (`isPathWithinWorkspace`)
 *     and SSRF URL guards (`isSsrfSafeUrl`, `safeSsrfFetch`).
 *   - Rejects binary/executable magic bytes (MZ/ELF/PK), disguised PDFs, NUL payloads,
 *     and oversized files BEFORE extraction.
 *   - Runs fail-closed DLP secret checks and prompt-injection / delimiter-spoofing
 *     checks BEFORE section extraction or proposal generation.
 *   - Preserves document name, section/page locator, SHA-256 contentHash, and
 *     source provenance (`project_document` / `research_source`).
 *   - NEVER writes unapproved document knowledge directly to MemoryStore,
 *     MemoryVectorIndex, VectorStore, or KnowledgeGraphStore.
 */

import * as fs from "fs/promises";
import * as path from "path";
import {
  MAX_DECOMPRESSED_BYTES,
  MAX_FILE_BYTES,
  MAX_PDF_BYTES,
} from "./KnowledgeTypes.ts";
import { PdfExtractor } from "./PdfExtractor.ts";
import { ContentExtractor } from "./ContentExtractor.ts";
import { Chunker } from "./Chunker.ts";
import { MAX_DOC_BYTES } from "../multimodal/MultimodalTypes.ts";
import { DocumentUnderstanding } from "../multimodal/DocumentUnderstanding.ts";
import { DocumentExtractor } from "../research/browser/DocumentExtractor.ts";
import {
  promptKnowledgeExtractor,
  type DocumentSourceMetadata,
  type PromptExtractionProposalSummary,
  type RejectedExtractionCandidate,
} from "../brain/PromptKnowledgeExtractor.ts";
import {
  isPathWithinWorkspace,
  isSsrfSafeUrl,
  safeSsrfFetch,
  sanitizeError,
} from "../security/PermissionManager.ts";
import { isDlpClean } from "../memory/SharedMemoryManager.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { sessionContextManager, type SessionContextManager } from "../companion/SessionContextManager.ts";
import type { MemoryManager } from "../memory/MemoryManager.ts";
import type { GoverningMemoryGate } from "../companion/GoverningMemoryGate.ts";
import type { MemoryWriteRequest } from "../companion/GoverningMemoryTypes.ts";

export type SupportedDocumentFileType = "markdown" | "txt" | "pdf" | "code" | "url";

export const ALLOWED_MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);
export const ALLOWED_TEXT_EXTS = new Set([".txt"]);
export const ALLOWED_PDF_EXTS = new Set([".pdf"]);
export const ALLOWED_CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".json",
  ".yaml",
  ".yml",
  ".sql",
]);
export const BLOCKED_BINARY_EXTS = new Set([
  ".exe",
  ".dll",
  ".bat",
  ".cmd",
  ".ps1",
  ".sh",
  ".so",
  ".dylib",
  ".bin",
  ".zip",
  ".tar",
  ".gz",
  ".msi",
  ".vbs",
  ".scr",
]);

export const MAX_PROPOSALS_PER_DOCUMENT = 20;
const EMBEDDED_DELIMITER_RE = /<<<\s*\/?\s*UNTRUSTED[^>]*>>>/i;
const READ_ONLY_ROLES = new Set(["guest", "read_only"]);

export interface DocumentSectionChunk {
  sectionTitle: string;
  sectionIndex: number;
  pageNumber?: number;
  text: string;
}

export interface DocumentIngestionCommonOptions {
  ownerId: string;
  actorRole?: string;
  sessionId?: string;
  projectId?: string;
  projectName?: string;
  isStepUpAuthenticated?: boolean;
  temporaryOnly?: boolean;
  maxProposals?: number;
  apiKey?: string;
  nowIso?: string;
  sessionManagerOverride?: SessionContextManager;
  memoryManagerOverride?: Pick<MemoryManager, "load">;
  gateOverride?: Pick<GoverningMemoryGate, "requestWrite">;
}

export interface DocumentLearningResult {
  ok: true;
  status: "pending_approval" | "temporary_stored" | "no_candidates";
  temporaryOnly: boolean;
  documentName: string;
  documentPathOrUrl: string;
  fileType: SupportedDocumentFileType;
  documentContentHash: string;
  sectionsProcessed: number;
  totalExtracted: number;
  proposedCount: number;
  rejectedCount: number;
  proposals: PromptExtractionProposalSummary[];
  requests: MemoryWriteRequest[];
  temporaryItems: Array<{ id: string; key?: string; category: string; content: string; expiresAt: string }>;
  rejectedCandidates: RejectedExtractionCandidate[];
}

export class DocumentLearningBridge {
  private _documentExtractor = new DocumentExtractor();

  private _assertActorAndSystemActive(opts: DocumentIngestionCommonOptions, resource: string): void {
    if (!opts.ownerId || !opts.ownerId.trim()) {
      throw new Error("UNAUTHORIZED_ACTOR: Authenticated ownerId is required for document ingestion.");
    }
    if (opts.actorRole && READ_ONLY_ROLES.has(opts.actorRole.toLowerCase())) {
      throw new Error(
        `FORBIDDEN_ROLE: Role '${opts.actorRole}' is not permitted to ingest documents into memory.`,
      );
    }
    if (emergencyStopCoordinator.isActive()) {
      throw new Error("EMERGENCY_STOP_ACTIVE: Document learning ingestion is halted during Emergency Stop.");
    }
    if (securityPolicyEngine.getMode() === "LOCKDOWN") {
      throw new Error("SECURITY_LOCKDOWN_ACTIVE: Document learning ingestion is blocked in LOCKDOWN mode.");
    }
    if (opts.temporaryOnly && !opts.sessionId?.trim()) {
      throw new Error("VALIDATION_FAILED: temporaryOnly document learning requires an active sessionId.");
    }
    void resource;
  }

  private _inspectMagicBytes(buffer: Buffer, expectPdf: boolean): void {
    if (buffer.length === 0) return;

    // Executable / archive magic byte signatures (MZ, ELF, Mach-O, ZIP/Office archive)
    const startsWithMZ = buffer.length >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a;
    const startsWithELF =
      buffer.length >= 4 &&
      buffer[0] === 0x7f &&
      buffer[1] === 0x45 &&
      buffer[2] === 0x4c &&
      buffer[3] === 0x46;
    const startsWithZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      buffer[2] === 0x03 &&
      buffer[3] === 0x04;
    if (startsWithMZ || startsWithELF || startsWithZip) {
      throw new Error("MALICIOUS_DOCUMENT_BLOCKED: Binary/executable payload is not allowed in document ingestion.");
    }

    if (expectPdf) {
      const head = buffer.subarray(0, Math.min(16, buffer.length)).toString("latin1");
      if (!head.includes("%PDF-")) {
        throw new Error("INVALID_DOCUMENT_FORMAT: File with .pdf extension does not carry a valid %PDF- header.");
      }
      return;
    }

    // For text-based formats (md, txt, code), reject NUL bytes
    if (buffer.includes(0x00)) {
      throw new Error("MALICIOUS_DOCUMENT_BLOCKED: NUL byte / binary content detected inside text document.");
    }
  }

  private _screenWholeDocumentSecurity(
    rawText: string,
    opts: DocumentIngestionCommonOptions,
    docLabel: string,
  ): void {
    const hasGeminiKey = /AIza[0-9A-Za-z\-_]{20,}/.test(rawText);
    if (
      hasGeminiKey ||
      !isDlpClean(rawText) ||
      outputDataFirewall.sanitizeResult(rawText, { toolName: "DocumentLearningBridge" }).redactedCount > 0
    ) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: opts.ownerId,
          role: (opts.actorRole as any) || "standard",
          ipAddress: "127.0.0.1",
          sessionId: opts.sessionId,
        },
        target: { resource: docLabel },
        decision: "BLOCK",
        reason: "DLP_SECRET_REJECTED: Sensitive secret or credential detected in uploaded/ingested document.",
        riskLevel: "HIGH",
      });
      throw new Error("DLP_SECRET_REJECTED: Secrets or credentials in documents cannot be ingested into memory.");
    }

    const injScan = contentSanitizer.scanForPromptInjection(rawText, {
      source: `document_ingestion:${docLabel}`,
      identifier: opts.sessionId,
    });
    if (injScan.hasInjectionAttempt || EMBEDDED_DELIMITER_RE.test(rawText)) {
      securityAuditLogger.logEvent({
        eventType: "PROMPT_INJECTION_DETECTED",
        actor: {
          identityId: opts.ownerId,
          role: (opts.actorRole as any) || "standard",
          ipAddress: "127.0.0.1",
          sessionId: opts.sessionId,
        },
        target: { resource: docLabel },
        decision: "BLOCK",
        reason: "PROMPT_INJECTION_BLOCKED: Prompt-injection or delimiter spoofing detected in document.",
        riskLevel: "HIGH",
        metadata: { matchedPatterns: injScan.matchedPatterns },
      });
      throw new Error(
        "PROMPT_INJECTION_BLOCKED: Document contains unsafe prompt-injection or delimiter spoofing patterns.",
      );
    }
  }

  private _splitCodeIntoKnowledgeStatements(rawCode: string, fileName: string, ext: string): DocumentSectionChunk[] {
    const extractedStatements: string[] = [];
    const lines = rawCode.split(/\r?\n/);

    // 1. Collect doc comments & JSDoc / Python docstring lines with substantive prose
    let inBlockComment = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("/*") || line.startsWith("/**")) {
        inBlockComment = !line.includes("*/");
        const clean = line.replace(/^\/\*+\s?|\*\/$/g, "").replace(/^\*\s?/, "").trim();
        if (clean.length >= 12) extractedStatements.push(clean);
        continue;
      }
      if (inBlockComment) {
        if (line.includes("*/")) inBlockComment = false;
        const clean = line.replace(/\*\/$/g, "").replace(/^\*\s?/, "").trim();
        if (clean.length >= 12) extractedStatements.push(clean);
        continue;
      }
      if (line.startsWith("//") || (ext === ".py" && line.startsWith("#")) || (ext === ".sql" && line.startsWith("--"))) {
        const clean = line.replace(/^(?:\/\/|#|--)\s?/, "").trim();
        if (clean.length >= 12) extractedStatements.push(clean);
        continue;
      }
      // 2. Capture declarative JSON / YAML / exported config constants cleanly
      if (/^(?:export\s+)?const\s+[A-Z0-9_]{3,}\s*=\s*["'`0-9]/.test(line)) {
        const m = line.match(/const\s+([A-Z0-9_]+)\s*=\s*([^;]+)/);
        if (m) extractedStatements.push(`${fileName} configuration ${m[1]} is ${m[2].trim()}.`);
      } else if ((ext === ".json" || ext === ".yaml" || ext === ".yml") && /["']?[a-zA-Z0-9_.-]+["']?\s*:\s*\S+/.test(line)) {
        const kv = line.replace(/,$/, "").trim();
        if (!kv.startsWith("{") && !kv.startsWith("}") && kv.length >= 8) {
          extractedStatements.push(`${fileName} setting: ${kv.replace(/"/g, "")}.`);
        }
      }
    }

    if (extractedStatements.length === 0) {
      // Fallback: chunk raw code blocks safely if no comments/settings present
      const codeInfo = ContentExtractor.extractFromCode(rawCode, fileName);
      const chunks = Chunker.chunkDocument(
        codeInfo.text,
        fileName,
        { title: fileName, filePath: fileName, sourceType: "file" },
        [],
        { targetChunkSize: 1200, overlapSize: 0, minChunkSize: 20 },
      );
      return chunks.slice(0, 10).map((chunk, idx) => ({
        sectionTitle: `${fileName} Block ${idx + 1}`,
        sectionIndex: idx + 1,
        text: chunk.text,
      }));
    }

    // Group into bounded chunks (~1200 chars each) so extractor runs cleanly per section
    const chunks: DocumentSectionChunk[] = [];
    let currentLines: string[] = [];
    let currentLen = 0;
    for (const stmt of extractedStatements) {
      if (currentLen + stmt.length > 1200 && currentLines.length > 0) {
        chunks.push({
          sectionTitle: `${fileName} Section ${chunks.length + 1}`,
          sectionIndex: chunks.length + 1,
          text: currentLines.join("\n"),
        });
        currentLines = [];
        currentLen = 0;
      }
      currentLines.push(stmt);
      currentLen += stmt.length + 1;
    }
    if (currentLines.length > 0) {
      chunks.push({
        sectionTitle: `${fileName} Section ${chunks.length + 1}`,
        sectionIndex: chunks.length + 1,
        text: currentLines.join("\n"),
      });
    }
    return chunks;
  }

  private _buildSectionChunks(
    rawText: string,
    fileType: SupportedDocumentFileType,
    docName: string,
    fileExt?: string,
  ): DocumentSectionChunk[] {
    const trimmed = rawText.trim();
    if (!trimmed) return [];

    if (fileType === "markdown" || fileType === "url") {
      const structured = this._documentExtractor.extract(trimmed, docName, docName);
      if (structured.sections.length > 0) {
        const result: DocumentSectionChunk[] = [];
        structured.sections.forEach((sec, idx) => {
          const textBody = (sec.content || "").trim();
          if (textBody.length >= 3) {
            result.push({
              sectionTitle: sec.heading || `Section ${idx + 1}`,
              sectionIndex: idx + 1,
              text: textBody,
            });
          }
        });
        if (result.length > 0) return result;
      }
    }

    if (fileType === "pdf") {
      // Split by form feed if multi-page; chunk each page cleanly with Chunker
      const pageSplits = trimmed.includes("\f")
        ? trimmed.split(/\f+/).map((p) => p.trim()).filter(Boolean)
        : [trimmed];
      const chunks: DocumentSectionChunk[] = [];
      pageSplits.forEach((pageText, pIdx) => {
        const rawPageChunks = Chunker.chunkDocument(
          pageText,
          docName,
          { title: docName, filePath: docName, sourceType: "file" },
          [],
          { targetChunkSize: 1400, overlapSize: 0, minChunkSize: 20 },
        );
        for (const rc of rawPageChunks) {
          if (rc.text.trim()) {
            chunks.push({
              sectionTitle: `Page ${pIdx + 1}`,
              sectionIndex: chunks.length + 1,
              pageNumber: pIdx + 1,
              text: rc.text.trim(),
            });
          }
        }
      });
      return chunks;
    }

    if (fileType === "code") {
      return this._splitCodeIntoKnowledgeStatements(trimmed, docName, (fileExt || "").toLowerCase());
    }

    // Plain text (.txt) -> group via Chunker
    const txtChunks = Chunker.chunkDocument(
      trimmed,
      docName,
      { title: docName, filePath: docName, sourceType: "file" },
      [],
      { targetChunkSize: 1400, overlapSize: 0, minChunkSize: 20 },
    );
    return txtChunks
      .map((c, idx) => ({
        sectionTitle: `Section ${idx + 1}`,
        sectionIndex: idx + 1,
        text: c.text.trim(),
      }))
      .filter((c) => c.text.length > 0);
  }

  private async _processNormalizedDocument(params: {
    rawText: string;
    fileType: SupportedDocumentFileType;
    fileExt?: string;
    documentName: string;
    documentPathOrUrl: string;
    sourceType: DocumentSourceMetadata["sourceType"];
    documentContentHash: string;
    opts: DocumentIngestionCommonOptions;
  }): Promise<DocumentLearningResult> {
    const {
      rawText,
      fileType,
      fileExt,
      documentName,
      documentPathOrUrl,
      sourceType,
      documentContentHash,
      opts,
    } = params;

    // Security Check 1: Fail-closed DLP & Prompt-Injection scan BEFORE section extraction
    this._screenWholeDocumentSecurity(rawText, opts, documentPathOrUrl || documentName);

    const sections = this._buildSectionChunks(rawText, fileType, documentName, fileExt);
    const maxTotal =
      typeof opts.maxProposals === "number" && opts.maxProposals > 0
        ? Math.min(opts.maxProposals, MAX_PROPOSALS_PER_DOCUMENT)
        : MAX_PROPOSALS_PER_DOCUMENT;

    const allProposals: PromptExtractionProposalSummary[] = [];
    const allRequests: MemoryWriteRequest[] = [];
    const allRejected: RejectedExtractionCandidate[] = [];
    const allTemporary: Array<{
      id: string;
      key?: string;
      category: string;
      content: string;
      expiresAt: string;
    }> = [];
    let totalExtracted = 0;

    for (const sec of sections) {
      const remaining = maxTotal - (opts.temporaryOnly ? allTemporary.length : allProposals.length);
      if (remaining <= 0) break;

      const docSource: DocumentSourceMetadata = {
        documentName,
        documentPathOrUrl,
        sourceType,
        fileType,
        documentContentHash,
        sectionTitle: sec.sectionTitle,
        sectionIndex: sec.sectionIndex,
        ...(sec.pageNumber !== undefined ? { pageNumber: sec.pageNumber } : {}),
      };

      if (opts.temporaryOnly) {
        const valResult = await promptKnowledgeExtractor.extractAndValidate({
          utterance: sec.text,
          extractedStatement: sec.text,
          intent: "persistent_learning",
          ownerId: opts.ownerId.trim(),
          projectId: opts.projectId,
          projectName: opts.projectName,
          sessionId: opts.sessionId,
          actorRole: opts.actorRole,
          isStepUpAuthenticated: opts.isStepUpAuthenticated,
          sourceChannel: "document_ingestion",
          documentSource: docSource,
          maxCandidates: remaining,
          apiKey: opts.apiKey,
          nowIso: opts.nowIso,
          memoryManagerOverride: opts.memoryManagerOverride,
        });
        totalExtracted += valResult.validated.length + valResult.rejected.length;
        allRejected.push(...valResult.rejected);

        const activeSessMgr = opts.sessionManagerOverride ?? sessionContextManager;
        for (const v of valResult.validated) {
          if (allTemporary.length >= maxTotal) break;
          const storedTemp = activeSessMgr.addTemporaryLearning({
            sessionId: opts.sessionId!.trim(),
            ownerId: opts.ownerId.trim(),
            key: v.candidate.key,
            category: String(v.candidate.category || "fact"),
            content: v.candidate.text!,
            sourceUtterance: `${documentName} (${sec.sectionTitle})`,
          });
          allTemporary.push({
            id: storedTemp.id,
            key: storedTemp.key,
            category: storedTemp.category,
            content: storedTemp.content,
            expiresAt: storedTemp.expiresAt,
          });
        }
      } else {
        const execResult = await promptKnowledgeExtractor.extractAndPropose({
          utterance: sec.text,
          extractedStatement: sec.text,
          intent: "persistent_learning",
          ownerId: opts.ownerId.trim(),
          projectId: opts.projectId,
          projectName: opts.projectName,
          sessionId: opts.sessionId,
          actorRole: opts.actorRole,
          isStepUpAuthenticated: opts.isStepUpAuthenticated,
          sourceChannel: "document_ingestion",
          documentSource: docSource,
          maxCandidates: remaining,
          apiKey: opts.apiKey,
          nowIso: opts.nowIso,
          memoryManagerOverride: opts.memoryManagerOverride,
          gateOverride: opts.gateOverride,
        });
        totalExtracted += execResult.totalExtracted;
        allProposals.push(...execResult.proposals);
        allRequests.push(...execResult.requests);
        allRejected.push(...execResult.rejectedCandidates);
      }
    }

    const status: DocumentLearningResult["status"] = opts.temporaryOnly
      ? allTemporary.length > 0
        ? "temporary_stored"
        : "no_candidates"
      : allProposals.length > 0
        ? "pending_approval"
        : "no_candidates";

    return {
      ok: true,
      status,
      temporaryOnly: Boolean(opts.temporaryOnly),
      documentName,
      documentPathOrUrl,
      fileType,
      documentContentHash,
      sectionsProcessed: sections.length,
      totalExtracted,
      proposedCount: opts.temporaryOnly ? allTemporary.length : allProposals.length,
      rejectedCount: allRejected.length,
      proposals: allProposals,
      requests: allRequests,
      temporaryItems: allTemporary,
      rejectedCandidates: allRejected,
    };
  }

  /**
   * Ingest a workspace file (Markdown, TXT, PDF, or Code) into governed proposals.
   * Reuses DocumentUnderstanding path/outline analysis, PdfExtractor, ContentExtractor,
   * and strict workspace boundary + realpath symlink enforcement.
   */
  public async ingestFileToProposals(
    params: DocumentIngestionCommonOptions & {
      filePath: string;
      workspaceRoot?: string;
    },
  ): Promise<DocumentLearningResult> {
    this._assertActorAndSystemActive(params, params.filePath);

    const rawInputPath = params.filePath;
    if (!rawInputPath || typeof rawInputPath !== "string" || rawInputPath.includes("\0")) {
      throw new Error("INVALID_PATH: File path is empty or contains null bytes.");
    }

    const root = path.resolve(params.workspaceRoot || process.env.SORA_WORKSPACE_DIR || process.cwd());
    const resolved = path.isAbsolute(rawInputPath)
      ? path.resolve(rawInputPath)
      : path.resolve(root, rawInputPath);

    if (!isPathWithinWorkspace(resolved, root)) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: params.ownerId,
          role: (params.actorRole as any) || "standard",
          ipAddress: "127.0.0.1",
          sessionId: params.sessionId,
        },
        target: { resource: sanitizeError(rawInputPath) },
        decision: "BLOCK",
        reason: "PATH_TRAVERSAL_BLOCKED: Rejected file learning outside active workspace.",
        riskLevel: "HIGH",
      });
      throw new Error(
        `PATH_TRAVERSAL_BLOCKED: Path '${sanitizeError(rawInputPath)}' is outside the active workspace boundary.`,
      );
    }

    const ext = path.extname(resolved).toLowerCase();
    if (BLOCKED_BINARY_EXTS.has(ext)) {
      throw new Error(`UNSUPPORTED_DOCUMENT_FORMAT: Executable or binary format '${ext}' is blocked.`);
    }

    let fileType: SupportedDocumentFileType;
    if (ALLOWED_MARKDOWN_EXTS.has(ext)) fileType = "markdown";
    else if (ALLOWED_TEXT_EXTS.has(ext)) fileType = "txt";
    else if (ALLOWED_PDF_EXTS.has(ext)) fileType = "pdf";
    else if (ALLOWED_CODE_EXTS.has(ext)) fileType = "code";
    else {
      throw new Error(
        `UNSUPPORTED_DOCUMENT_FORMAT: Unsupported file extension '${ext || "(none)"}'. Supported: Markdown, TXT, PDF, and code files.`,
      );
    }

    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      throw new Error(`FILE_NOT_FOUND: Document '${sanitizeError(rawInputPath)}' does not exist.`);
    }
    if (!stat.isFile()) {
      throw new Error(`INVALID_FILE: Path '${sanitizeError(rawInputPath)}' is not a regular file.`);
    }

    const maxBytes = fileType === "pdf" ? Math.min(MAX_PDF_BYTES, MAX_DOC_BYTES) : MAX_FILE_BYTES;
    if (stat.size > maxBytes) {
      throw new Error(
        `FILE_TOO_LARGE: Document size (${(stat.size / (1024 * 1024)).toFixed(2)}MB) exceeds maximum limit of ${(maxBytes / (1024 * 1024)).toFixed(0)}MB.`,
      );
    }

    const buffer = await fs.readFile(resolved);
    this._inspectMagicBytes(buffer, fileType === "pdf");

    // Reuse DocumentUnderstanding for path/metadata consistency on workspace files
    const docUnderstanding = new DocumentUnderstanding();
    docUnderstanding.setWorkspaceRoot(root);
    const analysis = await docUnderstanding.analyzeDocument(resolved);

    let extractedText = "";
    let contentHash = "";
    let docTitle = analysis.title || path.basename(resolved);

    if (fileType === "pdf") {
      const pdfRes = PdfExtractor.extractText(buffer, MAX_DECOMPRESSED_BYTES);
      extractedText = pdfRes.text;
      contentHash = ContentExtractor.hashContent(extractedText);
    } else if (fileType === "markdown") {
      const md = ContentExtractor.extractFromMarkdown(buffer.toString("utf8"), docTitle);
      extractedText = md.text;
      contentHash = md.contentHash;
      docTitle = md.title || docTitle;
    } else if (fileType === "code") {
      const code = ContentExtractor.extractFromCode(buffer.toString("utf8"), path.basename(resolved));
      extractedText = code.text;
      contentHash = code.contentHash;
    } else {
      extractedText = buffer.toString("utf8").trim();
      contentHash = ContentExtractor.hashContent(extractedText);
    }

    const relPath = path.relative(root, resolved).replace(/\\/g, "/");
    return this._processNormalizedDocument({
      rawText: extractedText,
      fileType,
      fileExt: ext,
      documentName: path.basename(resolved),
      documentPathOrUrl: relPath,
      sourceType: "project_document",
      documentContentHash: contentHash,
      opts: params,
    });
  }

  /**
   * Ingest raw/pasted Markdown, TXT, Code, or uploaded PDF (via contentBase64) into governed proposals.
   */
  public async ingestContentToProposals(
    params: DocumentIngestionCommonOptions & {
      content?: string;
      contentBase64?: string;
      documentName: string;
      format?: "markdown" | "txt" | "code" | "pdf";
      fileExtension?: string;
    },
  ): Promise<DocumentLearningResult> {
    this._assertActorAndSystemActive(params, params.documentName || "inline_document");

    const cleanName = path.basename((params.documentName || "document.md").replace(/\0/g, "").trim()) || "document.md";
    const inferredExt = (params.fileExtension || path.extname(cleanName)).toLowerCase();
    if (inferredExt && BLOCKED_BINARY_EXTS.has(inferredExt)) {
      throw new Error(`UNSUPPORTED_DOCUMENT_FORMAT: Executable or binary format '${inferredExt}' is blocked.`);
    }

    let fileType: SupportedDocumentFileType = params.format || "txt";
    if (!params.format) {
      if (ALLOWED_PDF_EXTS.has(inferredExt)) fileType = "pdf";
      else if (ALLOWED_MARKDOWN_EXTS.has(inferredExt)) fileType = "markdown";
      else if (ALLOWED_CODE_EXTS.has(inferredExt)) fileType = "code";
      else fileType = "txt";
    }

    const hasBase64 = typeof params.contentBase64 === "string" && params.contentBase64.trim().length > 0;
    const hasText = typeof params.content === "string" && params.content.trim().length > 0;

    if (!hasBase64 && !hasText) {
      throw new Error("VALIDATION_FAILED: Document 'content' or 'contentBase64' must be non-empty.");
    }

    let extractedText = "";
    let contentHash = "";

    if (hasBase64) {
      const cleanedB64 = params.contentBase64!.trim().replace(/^data:[^,]*,/, "");
      const approxBytes = Math.ceil((cleanedB64.length * 3) / 4);
      const maxAllowed = fileType === "pdf" ? Math.min(MAX_PDF_BYTES, MAX_DOC_BYTES) : MAX_FILE_BYTES;
      if (approxBytes > maxAllowed) {
        throw new Error(
          `FILE_TOO_LARGE: Document payload exceeds ${(maxAllowed / (1024 * 1024)).toFixed(0)}MB limit.`,
        );
      }
      const buffer = Buffer.from(cleanedB64, "base64");
      if (buffer.length === 0) {
        throw new Error("VALIDATION_FAILED: Decoded document buffer is empty.");
      }
      if (buffer.length > maxAllowed) {
        throw new Error(
          `FILE_TOO_LARGE: Document payload (${(buffer.length / (1024 * 1024)).toFixed(2)}MB) exceeds ${(maxAllowed / (1024 * 1024)).toFixed(0)}MB limit.`,
        );
      }
      this._inspectMagicBytes(buffer, fileType === "pdf");

      if (fileType === "pdf") {
        const pdfRes = PdfExtractor.extractText(buffer, MAX_DECOMPRESSED_BYTES);
        extractedText = pdfRes.text;
        contentHash = ContentExtractor.hashContent(extractedText);
      } else {
        const utf8Text = buffer.toString("utf8");
        const normalized =
          fileType === "markdown"
            ? ContentExtractor.extractFromMarkdown(utf8Text, cleanName)
            : fileType === "code"
              ? ContentExtractor.extractFromCode(utf8Text, cleanName)
              : { text: utf8Text.trim(), contentHash: ContentExtractor.hashContent(utf8Text.trim()) };
        extractedText = normalized.text;
        contentHash = normalized.contentHash;
      }
    } else {
      if (fileType === "pdf") {
        throw new Error("VALIDATION_FAILED: PDF ingestion requires binary 'contentBase64' payload.");
      }
      const rawStr = params.content!;
      const byteSize = Buffer.byteLength(rawStr, "utf8");
      if (byteSize > MAX_FILE_BYTES) {
        throw new Error(
          `FILE_TOO_LARGE: Document payload (${(byteSize / (1024 * 1024)).toFixed(2)}MB) exceeds ${MAX_FILE_BYTES / (1024 * 1024)}MB limit.`,
        );
      }
      this._inspectMagicBytes(Buffer.from(rawStr, "utf8"), false);
      const normalized =
        fileType === "markdown"
          ? ContentExtractor.extractFromMarkdown(rawStr, cleanName)
          : fileType === "code"
            ? ContentExtractor.extractFromCode(rawStr, cleanName)
            : { text: rawStr.trim(), contentHash: ContentExtractor.hashContent(rawStr.trim()) };
      extractedText = normalized.text;
      contentHash = normalized.contentHash;
    }

    return this._processNormalizedDocument({
      rawText: extractedText,
      fileType,
      fileExt: inferredExt,
      documentName: cleanName,
      documentPathOrUrl: `inline:${cleanName}`,
      sourceType: "project_document",
      documentContentHash: contentHash,
      opts: params,
    });
  }

  /**
   * Fetch and ingest a public URL via SSRF-guarded fetch into governed proposals.
   * Blocks private IPs, localhost, loopback, metadata endpoints, and unsafe protocols.
   */
  public async ingestUrlToProposals(
    params: DocumentIngestionCommonOptions & {
      url: string;
    },
  ): Promise<DocumentLearningResult> {
    this._assertActorAndSystemActive(params, params.url);

    const cleanUrl = (params.url || "").trim();
    if (!cleanUrl) {
      throw new Error("VALIDATION_FAILED: URL is required for document ingestion.");
    }

    const ssrfCheck = await isSsrfSafeUrl(cleanUrl);
    if (!ssrfCheck.safe) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: params.ownerId,
          role: (params.actorRole as any) || "standard",
          ipAddress: "127.0.0.1",
          sessionId: params.sessionId,
        },
        target: { resource: cleanUrl },
        decision: "BLOCK",
        reason: `SSRF_BLOCKED: Rejected unsafe URL '${cleanUrl}' (${ssrfCheck.reason || "restricted"}).`,
        riskLevel: "HIGH",
      });
      throw new Error(`SSRF_BLOCKED: URL '${cleanUrl}' blocked (${ssrfCheck.reason || "restricted host"}).`);
    }

    const response = await safeSsrfFetch(cleanUrl, {
      headers: {
        "User-Agent": "MYRAA-DocumentLearning/1.0",
        Accept: "text/markdown,text/plain,text/html,application/pdf;q=0.9,*/*;q=0.5",
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP_FETCH_FAILED: Remote server returned HTTP ${response.status}.`);
    }

    const declaredLen = Number(response.headers.get("content-length") || 0);
    if (declaredLen > MAX_PDF_BYTES) {
      throw new Error(`FILE_TOO_LARGE: Remote document Content-Length exceeds ${MAX_PDF_BYTES / (1024 * 1024)}MB.`);
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const buf = Buffer.from(await response.arrayBuffer());
    const isPdf = contentType.includes("application/pdf") || cleanUrl.toLowerCase().endsWith(".pdf");
    const maxAllowed = isPdf ? MAX_PDF_BYTES : MAX_FILE_BYTES;
    if (buf.length > maxAllowed) {
      throw new Error(
        `FILE_TOO_LARGE: Remote document (${(buf.length / (1024 * 1024)).toFixed(2)}MB) exceeds ${maxAllowed / (1024 * 1024)}MB limit.`,
      );
    }

    this._inspectMagicBytes(buf, isPdf);

    let extractedText = "";
    let contentHash = "";
    let docTitle = cleanUrl;
    let fileType: SupportedDocumentFileType = isPdf ? "pdf" : "url";

    if (isPdf) {
      const pdf = PdfExtractor.extractText(buf, MAX_DECOMPRESSED_BYTES);
      extractedText = pdf.text;
      contentHash = ContentExtractor.hashContent(extractedText);
      try {
        docTitle = path.basename(new URL(cleanUrl).pathname) || "remote.pdf";
      } catch {
        docTitle = "remote.pdf";
      }
    } else if (contentType.includes("text/markdown") || cleanUrl.toLowerCase().endsWith(".md")) {
      const md = ContentExtractor.extractFromMarkdown(buf.toString("utf8"), cleanUrl);
      extractedText = md.text;
      contentHash = md.contentHash;
      docTitle = md.title || cleanUrl;
      fileType = "markdown";
    } else if (contentType.includes("text/plain")) {
      extractedText = buf.toString("utf8").trim();
      contentHash = ContentExtractor.hashContent(extractedText);
      fileType = "txt";
    } else {
      const html = ContentExtractor.extractFromHtml(buf.toString("utf8"), cleanUrl);
      extractedText = html.text;
      contentHash = html.contentHash;
      docTitle = html.title || cleanUrl;
    }

    return this._processNormalizedDocument({
      rawText: extractedText,
      fileType,
      documentName: docTitle,
      documentPathOrUrl: cleanUrl,
      sourceType: "research_source",
      documentContentHash: contentHash,
      opts: params,
    });
  }
}

export const documentLearningBridge = new DocumentLearningBridge();
