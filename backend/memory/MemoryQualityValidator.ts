/**
 * MYRAA — MemoryQualityValidator (Phase 13.2)
 *
 * Validates memory content and metadata before persistence.
 *
 * Rules enforced:
 *   1. Empty/whitespace-only content rejection.
 *   2. Content minimum length enforcement.
 *   3. `confidenceScore` bounds validation ([0.0, 1.0]).
 *   4. Timestamp format validation for `createdAt`, `updatedAt`, `expiresAt`, `lastAccessedAt`.
 *   5. Relationship ID format validation (non-empty UUID-like strings).
 *   6. `sourceProvenance.sourceType` must be a known type or at least non-empty.
 *   7. DLP check: plaintext secrets/credentials must not appear in content fields.
 *   8. Metadata consistency: `verificationStatus === "user_confirmed"` requires `source` to be
 *      `user_explicit` or `user_confirmed` (never auto-inferred).
 *
 * Outputs a ValidationResult with issues and suggestions.
 * Never auto-corrects or modifies records — surfaces findings to callers only.
 * Never fabricates source references or provenance.
 */

import {
  KNOWLEDGE_CATEGORIES,
  type EnhancedMemory,
  type MemorySourceProvenance,
  type DeduplicationResult,
} from "./MemoryTypes.ts";
import { findSimilar } from "./MemoryDeduplicator.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { isDlpClean } from "./SharedMemoryManager.ts";
import { outputDataFirewall } from "../security/OutputDataFirewall.ts";

const VALID_CANONICAL_CATEGORIES = new Set([
  "identity",
  "preference",
  "skill",
  "goal",
  "project",
  "task",
  "decision",
  "relationship",
  "emotional",
  "behavior",
  "fact",
]);
const VALID_MEMORY_SCOPES = new Set(["owner", "project", "session", "device"]);
const VALID_KNOWLEDGE_TYPES = new Set<string>(KNOWLEDGE_CATEGORIES);
const EMBEDDED_DELIMITER_RE = /<<<\s*\/?\s*UNTRUSTED[^>]*>>>/i;

// ---------------------------------------------------------------------------
// Known source types for provenance validation
// ---------------------------------------------------------------------------

export const KNOWN_PROVENANCE_SOURCE_TYPES = new Set([
  "user_explicit",
  "user_confirmed",
  "conversation_extracted",
  "user_approved_instruction",
  "project_document",
  "research_source",
  "system_generated",
  "external_verified",
  "imported",
  "tool_verified",
  "consolidation",
]);

// ---------------------------------------------------------------------------
// DLP patterns (mirror from SharedMemoryManager for independence)
// ---------------------------------------------------------------------------

const DLP_PATTERNS: readonly RegExp[] = Object.freeze([
  /\bAIza[0-9A-Za-z_\-]{20,}\b/i,
  /\bsk-[0-9a-zA-Z_\-]{20,}\b/i,
  /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  /\b(?:sora_(?:conf|tok|dev)_[A-Za-z0-9_\-.]+|myraa_(?:at|rf)_[A-Za-z0-9_\-.]+)\b/i,
  /\bBearer\s+[A-Za-z0-9\-_=.]+\b/i,
  /-----BEGIN[ A-Z0-9_-]*PRIVATE KEY-----/i,
  /\b(?:password|passwd|pwd)\s*[:=]\s*[^\s,;]{4,}\b/i,
  /\b(?:4[0-9]{3}|5[1-5][0-9]{2}|6(?:011|5[0-9]{2})|3[47][0-9]{2})[ -]?[0-9]{4}[ -]?[0-9]{4}[ -]?[0-9]{3,4}\b/,
  /\b(?:otp(?:\s+code)?|one[- ]time[- ]password|verification(?:\s*code)?|auth(?:\s*code)?|pin)\s*(?:is|:|=)?\s*\d{4,8}\b/i,
]);

function dlpClean(text?: string): boolean {
  if (!text || typeof text !== "string") return true;
  for (const p of DLP_PATTERNS) {
    if (p.test(text)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Validation types
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  field: string;
  severity: "error" | "warning";
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  suggestions: string[];
}

// ---------------------------------------------------------------------------
// MemoryQualityValidator
// ---------------------------------------------------------------------------

const MIN_TEXT_LENGTH = 3;

export class MemoryQualityValidator {
  /**
   * Validate memory content and optional metadata.
   * Accepts a full or partial EnhancedMemory; unknown fields are safely ignored.
   * Never throws — always returns a ValidationResult.
   */
  validateMemory(memory: Partial<EnhancedMemory>): ValidationResult {
    const issues: ValidationIssue[] = [];
    const suggestions: string[] = [];

    // Rule 1: Text content — empty/whitespace
    const text = typeof memory.text === "string" ? memory.text : "";
    if (text.trim().length === 0) {
      issues.push({
        field: "text",
        severity: "error",
        message: "Memory content must not be empty or whitespace-only.",
      });
    } else if (text.trim().length < MIN_TEXT_LENGTH) {
      issues.push({
        field: "text",
        severity: "error",
        message: `Memory content is too short (${text.trim().length} chars); minimum is ${MIN_TEXT_LENGTH}.`,
      });
    }

    // Rule 2: DLP — text, key, summary, confidenceBasis, tags
    if (!dlpClean(text)) {
      issues.push({
        field: "text",
        severity: "error",
        message: "DLP_VIOLATION: Memory content contains a secret, credential, or API key. Remove before persisting.",
      });
    }
    if (memory.key && !dlpClean(memory.key)) {
      issues.push({
        field: "key",
        severity: "error",
        message: "DLP_VIOLATION: Memory key contains a secret or credential.",
      });
    }
    if (memory.summary && !dlpClean(memory.summary)) {
      issues.push({
        field: "summary",
        severity: "error",
        message: "DLP_VIOLATION: Memory summary contains a secret or credential.",
      });
    }
    if (memory.confidenceBasis && !dlpClean(memory.confidenceBasis)) {
      issues.push({
        field: "confidenceBasis",
        severity: "error",
        message: "DLP_VIOLATION: Memory confidenceBasis contains a secret or credential.",
      });
    }
    if (Array.isArray(memory.tags)) {
      for (const tag of memory.tags) {
        if (typeof tag === "string" && !dlpClean(tag)) {
          issues.push({
            field: "tags",
            severity: "error",
            message: "DLP_VIOLATION: Memory tag contains a secret or credential.",
          });
          break;
        }
      }
    }

    // Rule 3: confidenceScore bounds
    if (memory.confidenceScore !== undefined) {
      if (typeof memory.confidenceScore !== "number" || Number.isNaN(memory.confidenceScore)) {
        issues.push({
          field: "confidenceScore",
          severity: "error",
          message: "confidenceScore must be a numeric value.",
        });
      } else if (memory.confidenceScore < 0 || memory.confidenceScore > 1) {
        issues.push({
          field: "confidenceScore",
          severity: "error",
          message: `confidenceScore must be in [0.0, 1.0]; got ${memory.confidenceScore}.`,
        });
      }
    }

    // Rule 4: Timestamp format validation
    const tsFields: Array<keyof EnhancedMemory> = ["createdAt", "updatedAt", "expiresAt", "lastAccessedAt", "lastSyncedAt"];
    for (const field of tsFields) {
      const val = memory[field];
      if (val !== undefined && val !== null) {
        const d = new Date(val as string);
        if (Number.isNaN(d.getTime())) {
          issues.push({
            field,
            severity: "error",
            message: `${field} '${val}' is not a valid ISO8601 timestamp.`,
          });
        }
      }
    }

    // Rule 5: Relationship ID validation
    if (memory.relationships) {
      const { relatedMemoryIds, supersedes, contradicts, derivedFrom, supersededBy } = memory.relationships;
      const listFields: Array<{ name: string; val?: string[] }> = [
        { name: "relationships.relatedMemoryIds", val: relatedMemoryIds },
        { name: "relationships.supersedes", val: supersedes },
        { name: "relationships.contradicts", val: contradicts },
        { name: "relationships.derivedFrom", val: derivedFrom },
      ];
      for (const { name, val } of listFields) {
        if (Array.isArray(val)) {
          for (const id of val) {
            if (!id || typeof id !== "string" || id.trim().length === 0) {
              issues.push({
                field: name,
                severity: "error",
                message: `${name} contains an empty or invalid memory ID.`,
              });
            }
          }
        }
      }
      if (supersededBy !== undefined && (!supersededBy || typeof supersededBy !== "string" || supersededBy.trim().length === 0)) {
        issues.push({
          field: "relationships.supersededBy",
          severity: "error",
          message: "relationships.supersededBy must be a non-empty string memory ID.",
        });
      }
    }

    // Rule 6: sourceProvenance validation
    if (memory.sourceProvenance) {
      this._validateProvenance(memory.sourceProvenance, issues, suggestions);
    }

    // Rule 7: Verification / source consistency & unsupported assertion check
    if (
      memory.verificationStatus &&
      memory.verificationStatus !== "unverified" &&
      memory.verificationStatus !== "contradicted"
    ) {
      if (memory.source === "conversation_extracted") {
        issues.push({
          field: "verificationStatus",
          severity: "warning",
          message:
            `AI-extracted memory has verificationStatus '${memory.verificationStatus}'. ` +
            "Ensure this was explicitly confirmed via human approval, not automatically inferred.",
        });
        suggestions.push("Keep conversation_extracted claims 'unverified' until human-approved.");
      }

      const hasSupportingEvidence =
        Boolean(memory.sourceProvenance?.evidence || memory.sourceProvenance?.reference) ||
        Boolean(memory.confidenceBasis) ||
        memory.source === "user_confirmed" ||
        memory.source === "user_explicit";
      if (!hasSupportingEvidence) {
        issues.push({
          field: "verificationStatus",
          severity: "warning",
          message:
            `verificationStatus '${memory.verificationStatus}' lacks supporting sourceProvenance or confidenceBasis.`,
        });
        suggestions.push("Attach sourceProvenance or confidenceBasis supporting verification.");
      }
    }

    // Rule 9: Tags validation
    if (Array.isArray(memory.tags)) {
      for (const tag of memory.tags) {
        if (!tag || typeof tag !== "string" || tag.trim().length === 0) {
          issues.push({
            field: "tags",
            severity: "warning",
            message: "tags array contains an empty or non-string tag.",
          });
          break;
        }
      }
    }

    const hasErrors = issues.some((i) => i.severity === "error");
    return {
      valid: !hasErrors,
      issues,
      suggestions,
    };
  }

  /**
   * Validate a sourceProvenance object.
   * Surfaced as sub-issues in the parent result.
   */
  private _validateProvenance(
    provenance: MemorySourceProvenance,
    issues: ValidationIssue[],
    suggestions: string[],
  ): void {
    if (!provenance.sourceType || typeof provenance.sourceType !== "string" || provenance.sourceType.trim().length === 0) {
      issues.push({
        field: "sourceProvenance.sourceType",
        severity: "error",
        message: "sourceProvenance.sourceType must be a non-empty string.",
      });
    } else if (!KNOWN_PROVENANCE_SOURCE_TYPES.has(provenance.sourceType.trim())) {
      issues.push({
        field: "sourceProvenance.sourceType",
        severity: "warning",
        message: `sourceProvenance.sourceType '${provenance.sourceType}' is not a recognized type.`,
      });
      suggestions.push(`Consider using one of: ${[...KNOWN_PROVENANCE_SOURCE_TYPES].join(", ")}`);
    }

    if (provenance.extractedAt) {
      const d = new Date(provenance.extractedAt);
      if (Number.isNaN(d.getTime())) {
        issues.push({
          field: "sourceProvenance.extractedAt",
          severity: "error",
          message: `sourceProvenance.extractedAt '${provenance.extractedAt}' is not a valid ISO8601 timestamp.`,
        });
      }
    }

    // DLP check for reference and evidence
    if (provenance.reference && !dlpClean(provenance.reference)) {
      issues.push({
        field: "sourceProvenance.reference",
        severity: "error",
        message: "DLP_VIOLATION: sourceProvenance.reference contains a secret or credential.",
      });
    }
    if (provenance.evidence && !dlpClean(provenance.evidence)) {
      issues.push({
        field: "sourceProvenance.evidence",
        severity: "error",
        message: "DLP_VIOLATION: sourceProvenance.evidence contains a secret or credential.",
      });
    }
  }

  /**
   * Convenience: validate only content (text + key + summary) without full metadata.
   * Useful for pre-proposal screening before the full memory is constructed.
   */
  validateContent(text: string, key?: string, summary?: string): ValidationResult {
    return this.validateMemory({ text, key, summary } as Partial<EnhancedMemory>);
  }

  /**
   * Validate a candidate memory AND flag duplicate/conflicting entries against existing memories.
   * Reuses MemoryDeduplicator.findSimilar without mutating records.
   */
  checkQualityWithDuplicates(
    candidate: Partial<EnhancedMemory> & { category: string; text: string },
    existingMemories: EnhancedMemory[],
  ): ValidationResult & { deduplication: DeduplicationResult } {
    const base = this.validateMemory(candidate);
    const dedup = findSimilar(existingMemories, {
      id: candidate.id,
      category: candidate.category,
      text: candidate.text,
      key: candidate.key,
      ownerId: candidate.ownerId,
      projectId: candidate.projectId,
      summary: candidate.summary,
      knowledgeType: candidate.knowledgeType,
      verificationStatus: candidate.verificationStatus,
      source: candidate.source,
      confidence: candidate.confidence,
      confidenceScore: candidate.confidenceScore,
      memoryScope: candidate.memoryScope,
      deviceId: candidate.deviceId,
    });

    const issues = [...base.issues];
    const suggestions = [...base.suggestions];

    if (dedup.match === "exact" || dedup.match === "similar") {
      issues.push({
        field: "deduplication",
        severity: "warning",
        message: `Duplicate candidate (${dedup.match}, score ${dedup.score.toFixed(2)}) matches existing memory '${dedup.existing?.id}'.`,
      });
      suggestions.push("Review existing memory for merge/update rather than creating a duplicate.");
    } else if (dedup.match === "conflict") {
      issues.push({
        field: "deduplication",
        severity: "warning",
        message: `Contradiction detected against existing memory '${dedup.existing?.id}': ${dedup.reason ?? "conflicting content"}.`,
      });
      suggestions.push("Preserve conflicting evidence and route for human resolution or supersession.");
    }

    return {
      valid: base.valid,
      issues,
      suggestions,
      deduplication: dedup,
    };
  }

  /**
   * Phase 14.3 — Full structured prompt-extraction candidate validator.
   * Enforces strict schema validation, scope consistency, source provenance presence,
   * DLP secret rejection, and prompt-injection/delimiter defense before proposal creation.
   * Never mutates the candidate or writes to disk.
   */
  validateExtractedCandidate(
    candidate: Partial<EnhancedMemory>,
    opts?: { expectedOwnerId?: string; expectedProjectId?: string },
  ): ValidationResult {
    const base = this.validateMemory(candidate);
    const issues: ValidationIssue[] = [...base.issues];
    const suggestions: string[] = [...base.suggestions];

    // Canonical category must be one of the 11 MemoryCategory values
    if (!candidate.category || !VALID_CANONICAL_CATEGORIES.has(String(candidate.category))) {
      issues.push({
        field: "category",
        severity: "error",
        message: `Invalid or missing canonical category '${String(candidate.category ?? "")}'.`,
      });
    }

    // knowledgeType must be present and in the 8 Phase 13.1 KnowledgeCategory values
    if (!candidate.knowledgeType || !VALID_KNOWLEDGE_TYPES.has(String(candidate.knowledgeType))) {
      issues.push({
        field: "knowledgeType",
        severity: "error",
        message: `Invalid or missing knowledgeType '${String(candidate.knowledgeType ?? "")}'.`,
      });
    }

    // Scope validation
    if (!candidate.memoryScope || !VALID_MEMORY_SCOPES.has(String(candidate.memoryScope))) {
      issues.push({
        field: "memoryScope",
        severity: "error",
        message: `Invalid or missing memoryScope '${String(candidate.memoryScope ?? "")}'.`,
      });
    }
    if (!candidate.ownerId || typeof candidate.ownerId !== "string" || !candidate.ownerId.trim()) {
      issues.push({
        field: "ownerId",
        severity: "error",
        message: "ownerId is required on extracted knowledge candidates.",
      });
    } else if (opts?.expectedOwnerId && candidate.ownerId.trim() !== opts.expectedOwnerId.trim()) {
      issues.push({
        field: "ownerId",
        severity: "error",
        message: "SCOPE_VIOLATION: Candidate ownerId does not match authenticated caller identity.",
      });
    }
    if (candidate.memoryScope === "project" && (!candidate.projectId || !candidate.projectId.trim())) {
      issues.push({
        field: "projectId",
        severity: "error",
        message: "SCOPE_VIOLATION: project-scoped candidate requires a validated projectId.",
      });
    }
    if (opts?.expectedProjectId && candidate.projectId && candidate.projectId.trim() !== opts.expectedProjectId.trim()) {
      issues.push({
        field: "projectId",
        severity: "error",
        message: "SCOPE_VIOLATION: Candidate projectId does not match authoritative project scope.",
      });
    }

    // Provenance & epistemic requirements
    if (!candidate.sourceProvenance || !candidate.sourceProvenance.sourceType) {
      issues.push({
        field: "sourceProvenance",
        severity: "error",
        message: "Extracted candidate must carry structured sourceProvenance.",
      });
    } else {
      if (!candidate.sourceProvenance.extractedAt) {
        issues.push({
          field: "sourceProvenance.extractedAt",
          severity: "error",
          message: "sourceProvenance.extractedAt timestamp is required.",
        });
      }
      if (!candidate.sourceProvenance.epistemicOrigin) {
        issues.push({
          field: "sourceProvenance.epistemicOrigin",
          severity: "error",
          message: "sourceProvenance.epistemicOrigin is required.",
        });
      }
    }
    if (!candidate.confidenceBasis || typeof candidate.confidenceBasis !== "string" || !candidate.confidenceBasis.trim()) {
      issues.push({
        field: "confidenceBasis",
        severity: "error",
        message: "confidenceBasis is required for extracted candidates.",
      });
    }

    // Collect all string fields to enforce deep DLP + prompt injection defense
    const fieldsToInspect: Array<{ name: string; val: string }> = [];
    const pushStr = (name: string, val: unknown) => {
      if (typeof val === "string" && val.trim().length > 0) {
        fieldsToInspect.push({ name, val });
      }
    };
    pushStr("text", candidate.text);
    pushStr("summary", candidate.summary);
    pushStr("key", candidate.key);
    pushStr("confidenceBasis", candidate.confidenceBasis);
    pushStr("sourceProvenance.reference", candidate.sourceProvenance?.reference);
    pushStr("sourceProvenance.evidence", candidate.sourceProvenance?.evidence);
    if (Array.isArray(candidate.tags)) {
      candidate.tags.forEach((t, idx) => pushStr(`tags[${idx}]`, t));
    }
    const conds = candidate.structuredAttributes?.conditions;
    if (Array.isArray(conds)) {
      conds.forEach((c, idx) => pushStr(`structuredAttributes.conditions[${idx}]`, c));
    }
    const excs = candidate.structuredAttributes?.exceptions;
    if (Array.isArray(excs)) {
      excs.forEach((e, idx) => pushStr(`structuredAttributes.exceptions[${idx}]`, e));
    }

    for (const f of fieldsToInspect) {
      const hasGeminiKey = /AIza[0-9A-Za-z\-_]{20,}/.test(f.val);
      if (
        hasGeminiKey ||
        !dlpClean(f.val) ||
        !isDlpClean(f.val) ||
        outputDataFirewall.sanitizeResult(f.val, { toolName: "PromptExtractionValidator" }).redactedCount > 0
      ) {
        issues.push({
          field: f.name,
          severity: "error",
          message: `DLP_SECRET_REJECTED: Sensitive credential/secret detected in ${f.name}.`,
        });
      }
      if (
        EMBEDDED_DELIMITER_RE.test(f.val) ||
        contentSanitizer.scanForPromptInjection(f.val, { source: `prompt_candidate_${f.name}` }).hasInjectionAttempt
      ) {
        issues.push({
          field: f.name,
          severity: "error",
          message: `PROMPT_INJECTION_BLOCKED: Prompt-injection or delimiter spoofing detected in ${f.name}.`,
        });
      }
    }

    return {
      valid: !issues.some((i) => i.severity === "error"),
      issues,
      suggestions,
    };
  }
}

/** Module-level singleton. */
export const memoryQualityValidator = new MemoryQualityValidator();
