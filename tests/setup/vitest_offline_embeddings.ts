/**
 * Vitest Offline Embedding Setup (used strictly by `vite.config.ts` default test runs;
 * NEVER loaded by `vitest.external.config.ts` or production builds).
 *
 * IMPORTANT: Imports ZERO backend modules at module top-level so per-file `vi.mock(...)`
 * hoisting in test files (e.g., `phase12_9`, `phase12_11`, `personality_engine_phase1`)
 * always executes first before any singleton or `@google/genai` binding initializes.
 */

import { beforeEach } from "vitest";

const OFFLINE_PATCHED = Symbol.for("myraa.vitest.offlineEmbeddingPatched");

beforeEach(async () => {
  const { EmbeddingEngine } = await import("../../backend/knowledge/EmbeddingEngine.ts");
  const proto = EmbeddingEngine.prototype as any;
  if (proto[OFFLINE_PATCHED]) return;

  const origGetMode = proto.getMode;
  const origEmbedBatch = proto.embedBatch;

  proto.getMode = function patchedOfflineGetMode(this: InstanceType<typeof EmbeddingEngine>) {
    const envKey = process.env.GEMINI_API_KEY || "";
    if (envKey.includes("Mock")) {
      return origGetMode.call(this);
    }
    return "deterministic_fallback";
  };

  proto.embedBatch = async function patchedOfflineEmbedBatch(
    this: InstanceType<typeof EmbeddingEngine>,
    texts: string[],
  ) {
    if (!texts || texts.length === 0) return [];
    const envKey = process.env.GEMINI_API_KEY || "";
    if (envKey.includes("Mock")) {
      return await origEmbedBatch.call(this, texts);
    }
    (this as any)._lastCallUsedFallback = true;
    return texts.map((t) => this.generateDeterministicVector(t));
  };

  proto[OFFLINE_PATCHED] = true;
});
