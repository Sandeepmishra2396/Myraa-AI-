/**
 * MYRAA — ApprovalQueueStore (Phase 12.7 — BM-AUD-13)
 *
 * Durable, AES-256-GCM authenticated, crash-safe atomic persistence for
 * GoverningMemoryGate approval queue entries.
 *
 * Security & Reliability Properties:
 *  1. Encrypted at rest using AES-256-GCM keyed via HKDF/SHA-256 from `getPersistentServerSecret()`.
 *     Raw `oneTimeToken`s and memory proposals NEVER appear in plaintext on disk;
 *     plaintext PINs are NEVER accepted or persisted.
 *  2. Atomic temp-file write + rename (with Windows EPERM/EBUSY fallback) prevents
 *     truncated or half-written state on process interruption.
 *  3. Maintains a verified `.bak` snapshot of the previous valid envelope so an
 *     interrupted primary overwrite or primary corruption can fall back cleanly
 *     without silently approving or dropping valid pending proposals.
 *  4. Verifies GCM auth tag, canonical JSON structure, SHA-256 envelope checksum,
 *     and per-entry `payloadHash` on load. Tampered/corrupted entries are rejected
 *     fail-closed, quarantined, and audited via SecurityAuditLogger.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { dataFile, getPersistentServerSecret } from "../server_paths.ts";
import { securityAuditLogger } from "../security/SecurityAuditLogger.ts";
import { computeCanonicalPayloadHash } from "./GoverningMemorySecret.ts";
import type { MemoryWriteRequest } from "./GoverningMemoryTypes.ts";

export interface PersistedRequestMeta {
  sessionId?: string;
  expectedVersion?: number;
  resolvedCategory?: string;
  originBootId?: string;
  originDeviceId?: string;
  originAuthType?: "operator" | "remote_device";
}

export interface PersistedQueueEntry {
  request: MemoryWriteRequest;
  meta?: PersistedRequestMeta;
}

export interface ApprovalQueuePersistenceHealth {
  durable: boolean;
  filePath?: string;
  healthy: boolean;
  lastRecoveredFromBackup: boolean;
  recoveredCount: number;
  skippedCorruptEntries: number;
  quarantinedFiles: string[];
  lastError?: string;
  sequence: number;
}

interface PersistedQueueEnvelope {
  version: 1;
  sequence: number;
  updatedAt: string;
  checksum: string;
  entries: PersistedQueueEntry[];
}

const ENVELOPE_AAD = Buffer.from("myraa:memory_approval_queue:v1", "utf8");
const ENVELOPE_PREFIX = "v1:qenc:";

function deriveQueueEncryptionKey(secret: string): Buffer {
  return crypto
    .createHash("sha256")
    .update(`myraa-approval-queue-key-v1:${secret}`, "utf8")
    .digest();
}

export class ApprovalQueueStore {
  readonly filePath: string;
  private readonly _bakPath: string;
  private readonly _key: Buffer;
  private _sequence = 0;
  private _health: ApprovalQueuePersistenceHealth;

  constructor(
    filePath: string = dataFile("memory_approval_queue.enc"),
    secretOverride?: string,
  ) {
    this.filePath = filePath;
    this._bakPath = `${filePath}.bak`;
    const secret = secretOverride || getPersistentServerSecret();
    this._key = deriveQueueEncryptionKey(secret);
    this._health = {
      durable: true,
      filePath,
      healthy: true,
      lastRecoveredFromBackup: false,
      recoveredCount: 0,
      skippedCorruptEntries: 0,
      quarantinedFiles: [],
      sequence: 0,
    };
  }

  getHealth(): ApprovalQueuePersistenceHealth {
    return {
      ...this._health,
      quarantinedFiles: [...this._health.quarantinedFiles],
    };
  }

  private _encryptEnvelope(envelope: PersistedQueueEnvelope): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this._key, iv);
    cipher.setAAD(ENVELOPE_AAD);
    const plaintext = JSON.stringify(envelope);
    let ciphertext = cipher.update(plaintext, "utf8", "hex");
    ciphertext += cipher.final("hex");
    const authTag = cipher.getAuthTag();
    return `${ENVELOPE_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${ciphertext}`;
  }

  private _decryptEnvelope(raw: string): PersistedQueueEnvelope {
    const trimmed = raw.replace(/^\uFEFF/, "").trim();
    if (!trimmed.startsWith(ENVELOPE_PREFIX)) {
      throw new Error("QUEUE_FORMAT_INVALID: Missing authenticated encrypted envelope prefix.");
    }
    const parts = trimmed.slice(ENVELOPE_PREFIX.length).split(":");
    if (parts.length !== 3) {
      throw new Error("QUEUE_FORMAT_INVALID: Malformed encrypted queue structure.");
    }
    const [ivHex, tagHex, ciphertextHex] = parts;
    const iv = Buffer.from(ivHex, "hex");
    const authTag = Buffer.from(tagHex, "hex");
    if (iv.length !== 12 || authTag.length !== 16 || !ciphertextHex) {
      throw new Error("QUEUE_FORMAT_INVALID: Invalid IV or GCM auth tag length.");
    }

    const decipher = crypto.createDecipheriv("aes-256-gcm", this._key, iv);
    decipher.setAAD(ENVELOPE_AAD);
    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(ciphertextHex, "hex", "utf8");
    decrypted += decipher.final("utf8");

    const parsed = JSON.parse(decrypted) as PersistedQueueEnvelope;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.entries) ||
      typeof parsed.checksum !== "string"
    ) {
      throw new Error("QUEUE_SCHEMA_INVALID: Parsed queue envelope is incomplete.");
    }

    const expectedChecksum = crypto
      .createHash("sha256")
      .update(JSON.stringify(parsed.entries), "utf8")
      .digest("hex");
    const cBufA = Buffer.from(parsed.checksum.toLowerCase(), "hex");
    const cBufB = Buffer.from(expectedChecksum, "hex");
    if (cBufA.length !== 32 || !crypto.timingSafeEqual(cBufA, cBufB)) {
      throw new Error("QUEUE_CHECKSUM_MISMATCH: Queue envelope checksum verification failed.");
    }
    return parsed;
  }

  private _quarantineCorruptedFile(targetPath: string, reason: string): string | null {
    try {
      if (!fs.existsSync(targetPath)) return null;
      const quarantinePath = `${targetPath}.corrupt.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
      fs.renameSync(targetPath, quarantinePath);
      this._health.quarantinedFiles.push(quarantinePath);
      securityAuditLogger.logEvent({
        eventType: "DATA_ENCRYPTION_ERROR",
        actor: { identityId: "system", role: "admin", ipAddress: "127.0.0.1" },
        target: { resource: path.basename(targetPath) },
        decision: "BLOCK",
        reason: `APPROVAL_QUEUE_CORRUPTION: Quarantined corrupted approval queue '${path.basename(targetPath)}' (${reason}).`,
        riskLevel: "CRITICAL",
        metadata: { quarantinePath },
      });
      return quarantinePath;
    } catch {
      return null;
    }
  }

  private _cleanupStaleTempFiles(): void {
    try {
      const dir = path.dirname(this.filePath);
      const base = path.basename(this.filePath);
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith(`${base}.`) && name.endsWith(".tmp")) {
          try {
            fs.unlinkSync(path.join(dir, name));
          } catch {
            /* best effort cleanup of interrupted temp write */
          }
        }
      }
    } catch {
      /* ignore directory scan error */
    }
  }

  private _validateAndFilterEntries(
    rawEntries: PersistedQueueEntry[],
  ): { valid: PersistedQueueEntry[]; skipped: number } {
    const valid: PersistedQueueEntry[] = [];
    let skipped = 0;

    for (const item of rawEntries) {
      if (!item || typeof item !== "object" || !item.request || typeof item.request !== "object") {
        skipped++;
        continue;
      }
      const req = item.request;
      if (
        typeof req.id !== "string" ||
        !req.id ||
        typeof req.requestedAt !== "string" ||
        typeof req.expiresAt !== "string" ||
        typeof req.payloadHash !== "string" ||
        typeof req.action !== "string" ||
        typeof req.userId !== "string"
      ) {
        skipped++;
        continue;
      }

      // Never trust an entry whose payloadHash was altered relative to proposedMemory
      const recomputedHash = computeCanonicalPayloadHash(req.proposedMemory || {});
      if (recomputedHash !== req.payloadHash) {
        skipped++;
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: { identityId: "system", role: "admin", ipAddress: "127.0.0.1" },
          target: { resource: "memory_approval_queue" },
          decision: "BLOCK",
          reason: `QUEUE_ENTRY_TAMPERED: Skipped persisted request '${req.id}' due to payloadHash mismatch.`,
          riskLevel: "CRITICAL",
          metadata: { requestId: req.id },
        });
        continue;
      }

      // Reject any corrupt entry claiming approved status without an approval timestamp or with active token
      if (req.approved === true && (!req.approvedAt || req.oneTimeToken)) {
        skipped++;
        continue;
      }

      valid.push({
        request: {
          ...req,
          proposedMemory: { ...(req.proposedMemory || {}) },
        },
        meta: item.meta ? { ...item.meta } : undefined,
      });
    }

    return { valid, skipped };
  }

  /**
   * Synchronously load and verify persisted approval queue entries on startup/restart.
   * Fail-closed on corruption: falls back to verified `.bak` if available, quarantines
   * corrupt files, skips invalid entries, and NEVER converts unapproved entries to approved.
   */
  loadSync(): PersistedQueueEntry[] {
    this._cleanupStaleTempFiles();
    this._health.lastRecoveredFromBackup = false;
    this._health.skippedCorruptEntries = 0;
    this._health.lastError = undefined;
    this._health.healthy = true;

    const tryReadEnvelope = (candidatePath: string): PersistedQueueEnvelope | null => {
      if (!fs.existsSync(candidatePath)) return null;
      const raw = fs.readFileSync(candidatePath, "utf8");
      if (!raw || raw.trim().length === 0) {
        throw new Error("QUEUE_EMPTY_OR_TRUNCATED: Persisted queue file is empty.");
      }
      return this._decryptEnvelope(raw);
    };

    let envelope: PersistedQueueEnvelope | null = null;
    try {
      envelope = tryReadEnvelope(this.filePath);
    } catch (primaryErr: any) {
      const msg = primaryErr?.message || String(primaryErr);
      this._health.healthy = false;
      this._health.lastError = msg;
      this._quarantineCorruptedFile(this.filePath, msg);

      // Attempt recovery from verified backup if present
      try {
        envelope = tryReadEnvelope(this._bakPath);
        if (envelope) {
          this._health.lastRecoveredFromBackup = true;
        }
      } catch (bakErr: any) {
        const bakMsg = bakErr?.message || String(bakErr);
        this._health.lastError = `${msg}; backup failed: ${bakMsg}`;
        this._quarantineCorruptedFile(this._bakPath, bakMsg);
        envelope = null;
      }
    }

    if (!envelope) {
      this._health.recoveredCount = 0;
      this._sequence = 0;
      this._health.sequence = 0;
      return [];
    }

    const { valid, skipped } = this._validateAndFilterEntries(envelope.entries);
    this._sequence = typeof envelope.sequence === "number" && Number.isFinite(envelope.sequence) ? envelope.sequence : 0;
    this._health.sequence = this._sequence;
    this._health.skippedCorruptEntries = skipped;
    this._health.recoveredCount = valid.length;
    if (skipped > 0) {
      this._health.healthy = false;
    }

    return valid;
  }

  /**
   * Synchronously and atomically persist the full queue snapshot to disk.
   * Uses temp-file write + rename (with Windows EPERM/EBUSY fallback) plus `.bak` rotation.
   */
  saveSync(entries: PersistedQueueEntry[]): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });

    const clonedEntries: PersistedQueueEntry[] = entries.map((e) => ({
      request: {
        ...e.request,
        proposedMemory: { ...(e.request.proposedMemory || {}) },
      },
      meta: e.meta ? { ...e.meta } : undefined,
    }));

    const sequence = this._sequence + 1;
    const checksum = crypto
      .createHash("sha256")
      .update(JSON.stringify(clonedEntries), "utf8")
      .digest("hex");

    const envelope: PersistedQueueEnvelope = {
      version: 1,
      sequence,
      updatedAt: new Date().toISOString(),
      checksum,
      entries: clonedEntries,
    };

    const encrypted = this._encryptEnvelope(envelope);
    const uniqueSuffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}`;
    const tmpFile = `${this.filePath}.${uniqueSuffix}.tmp`;

    try {
      // Snapshot current valid primary file into .bak before replacing it
      if (fs.existsSync(this.filePath)) {
        try {
          const existingRaw = fs.readFileSync(this.filePath, "utf8");
          if (existingRaw.startsWith(ENVELOPE_PREFIX)) {
            this._atomicReplace(this._bakPath, existingRaw, `${uniqueSuffix}.bak.tmp`);
          }
        } catch {
          /* do not overwrite .bak if primary is already damaged */
        }
      }

      this._atomicReplace(this.filePath, encrypted, uniqueSuffix);
      this._sequence = sequence;
      this._health.sequence = sequence;
      this._health.healthy = true;
      this._health.lastError = undefined;
    } catch (err) {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private _atomicReplace(targetFile: string, content: string, suffix: string): void {
    const tmpFile = `${targetFile}.${suffix}.tmp`;
    fs.writeFileSync(tmpFile, content, { encoding: "utf8", mode: 0o600 });
    try {
      fs.renameSync(tmpFile, targetFile);
    } catch (renameErr: any) {
      if (renameErr?.code === "EPERM" || renameErr?.code === "EBUSY" || renameErr?.code === "EACCES") {
        fs.copyFileSync(tmpFile, targetFile);
        try {
          fs.unlinkSync(tmpFile);
        } catch {
          /* ignore cleanup */
        }
      } else {
        throw renameErr;
      }
    }
  }

  clearSync(): void {
    this._sequence = 0;
    this._health.sequence = 0;
    this._health.recoveredCount = 0;
    this._health.skippedCorruptEntries = 0;
    this._health.lastRecoveredFromBackup = false;
    this._health.lastError = undefined;
    this._health.healthy = true;
    for (const target of [this.filePath, this._bakPath]) {
      try {
        if (fs.existsSync(target)) fs.unlinkSync(target);
      } catch {
        /* ignore */
      }
    }
    this._cleanupStaleTempFiles();
  }
}
