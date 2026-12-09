/**
 * MYRAA — Phase 4: EncryptedJsonStore
 *
 * Shared AES-256-GCM authenticated at-rest encryption utility for local Tier 2/3 JSON stores
 * (memories.json, companion_persona.json, and sensitive fields in settings.json).
 *
 * Security & Migration Properties:
 *   - AES-256-GCM with 12-byte random IV, 16-byte authTag, and domain-bound AAD.
 *   - Key derived per domain from `getPersistentServerSecret()` (never hardcoded static keys).
 *   - Fail-closed on tampered ciphertext, wrong domain AAD, or corrupted auth tags.
 *   - Backward-compatible transparent read support for legacy plaintext JSON files
 *     so existing user data is never lost during migration.
 */

import crypto from "crypto";
import fsSync from "fs";
import fs from "fs/promises";
import path from "path";
import { getPersistentServerSecret } from "../server_paths.ts";

export const ENCRYPTED_JSON_FORMAT = "myraa-aes-256-gcm" as const;
export const FIELD_ENC_PREFIX = "v1:fenc:";

export interface EncryptedJsonEnvelope {
  format: typeof ENCRYPTED_JSON_FORMAT;
  version: 1;
  alg: "aes-256-gcm";
  domain: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

function deriveDomainKey(domain: string, secretOverride?: string): Buffer {
  const secret = secretOverride || getPersistentServerSecret();
  return crypto
    .createHash("sha256")
    .update(`myraa-encrypted-store-v1:${domain}:${secret}`, "utf8")
    .digest();
}

export function isEncryptedJsonEnvelope(val: unknown): val is EncryptedJsonEnvelope {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  return (
    obj.format === ENCRYPTED_JSON_FORMAT &&
    obj.version === 1 &&
    obj.alg === "aes-256-gcm" &&
    typeof obj.domain === "string" &&
    typeof obj.iv === "string" &&
    typeof obj.authTag === "string" &&
    typeof obj.ciphertext === "string"
  );
}

export function encryptJsonEnvelope<T>(
  data: T,
  domain: string,
  secretOverride?: string,
): string {
  const key = deriveDomainKey(domain, secretOverride);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`myraa:${domain}:v1`, "utf8"));

  const plaintext = JSON.stringify(data);
  let ciphertext = cipher.update(plaintext, "utf8", "hex");
  ciphertext += cipher.final("hex");
  const authTag = cipher.getAuthTag();

  const envelope: EncryptedJsonEnvelope = {
    format: ENCRYPTED_JSON_FORMAT,
    version: 1,
    alg: "aes-256-gcm",
    domain,
    iv: iv.toString("hex"),
    authTag: authTag.toString("hex"),
    ciphertext,
  };
  return JSON.stringify(envelope, null, 2);
}

export function decryptJsonEnvelope<T>(
  envelope: EncryptedJsonEnvelope,
  expectedDomain: string,
  secretOverride?: string,
): T {
  if (envelope.domain !== expectedDomain) {
    throw new Error(
      `ENCRYPTED_STORE_DOMAIN_MISMATCH: Expected '${expectedDomain}', got '${envelope.domain}'.`,
    );
  }
  const key = deriveDomainKey(expectedDomain, secretOverride);
  const iv = Buffer.from(envelope.iv, "hex");
  const authTag = Buffer.from(envelope.authTag, "hex");
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error("ENCRYPTED_STORE_INVALID_PARAMS: Invalid IV or authentication tag length.");
  }

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`myraa:${expectedDomain}:v1`, "utf8"));
  decipher.setAuthTag(authTag);

  let plaintext = decipher.update(envelope.ciphertext, "hex", "utf8");
  plaintext += decipher.final("utf8");
  return JSON.parse(plaintext) as T;
}

/**
 * Parses either an AES-256-GCM encrypted envelope OR legacy plaintext JSON content.
 * Tampered encrypted envelopes always throw cleanly instead of returning corrupted data.
 */
export function parseEncryptedOrLegacyJson<T>(
  rawContent: string,
  domain: string,
  secretOverride?: string,
): { data: T; wasEncrypted: boolean; migratedFromLegacy: boolean } {
  const clean = rawContent.replace(/^\uFEFF/, "").trim();
  const parsed = JSON.parse(clean);

  if (isEncryptedJsonEnvelope(parsed)) {
    const data = decryptJsonEnvelope<T>(parsed, domain, secretOverride);
    return { data, wasEncrypted: true, migratedFromLegacy: false };
  }

  return { data: parsed as T, wasEncrypted: false, migratedFromLegacy: true };
}

export function isEncryptedFieldValue(val: unknown): val is string {
  return typeof val === "string" && val.startsWith(FIELD_ENC_PREFIX);
}

/**
 * Field-level AES-256-GCM encryption for protecting individual secret values (e.g. passcodes)
 * stored inside mixed configuration JSON files like settings.json.
 */
export function encryptFieldValue(
  plaintext: string,
  domain = "settings_sensitive",
  secretOverride?: string,
): string {
  if (isEncryptedFieldValue(plaintext)) {
    return plaintext;
  }
  const key = deriveDomainKey(domain, secretOverride);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`myraa:${domain}:field:v1`, "utf8"));

  let ciphertext = cipher.update(plaintext, "utf8", "hex");
  ciphertext += cipher.final("hex");
  const authTag = cipher.getAuthTag();
  return `${FIELD_ENC_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${ciphertext}`;
}

export function decryptFieldValue(
  raw: string,
  domain = "settings_sensitive",
  secretOverride?: string,
): { value: string; wasEncrypted: boolean } {
  if (!isEncryptedFieldValue(raw)) {
    return { value: raw, wasEncrypted: false };
  }
  const rest = raw.slice(FIELD_ENC_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    throw new Error("ENCRYPTED_FIELD_INVALID: Malformed field ciphertext.");
  }
  const [ivHex, tagHex, ciphertextHex] = parts;
  const key = deriveDomainKey(domain, secretOverride);
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(tagHex, "hex");
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error("ENCRYPTED_FIELD_INVALID: Invalid IV or auth tag.");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`myraa:${domain}:field:v1`, "utf8"));
  decipher.setAuthTag(authTag);

  let out = decipher.update(ciphertextHex, "hex", "utf8");
  out += decipher.final("utf8");
  return { value: out, wasEncrypted: true };
}

export async function atomicWriteText(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmpFile, content, "utf-8");
    try {
      await fs.rename(tmpFile, filePath);
    } catch (err: any) {
      if (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") {
        await fs.copyFile(tmpFile, filePath);
        await fs.unlink(tmpFile).catch(() => {});
      } else {
        throw err;
      }
    }
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => {});
    throw err;
  }
}

export function atomicWriteTextSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fsSync.mkdirSync(dir, { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fsSync.writeFileSync(tmpFile, content, "utf-8");
    try {
      fsSync.renameSync(tmpFile, filePath);
    } catch (err: any) {
      if (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES") {
        fsSync.copyFileSync(tmpFile, filePath);
        try {
          fsSync.unlinkSync(tmpFile);
        } catch {
          /* ignore */
        }
      } else {
        throw err;
      }
    }
  } catch (err) {
    try {
      fsSync.unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
    throw err;
  }
}
