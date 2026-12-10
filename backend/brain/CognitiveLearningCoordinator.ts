/**
 * MYRAA — Phase 18: Adaptive Personal Brain
 * Cognitive Learning Coordinator
 *
 * Master Orchestrator for the Personal Cognitive Learning Layer.
 * Unites signal detection, preference extraction, deduplication, contradiction resolution,
 * persistent storage, and context prompt synthesis.
 *
 * Enforces all Phase 18 Invariants:
 *   - Explicit current instruction ALWAYS overrides learned preference.
 *   - Conflicting preferences resolve deterministically.
 *   - Temporary preferences expire cleanly (TTL).
 *   - Low-confidence assumptions (<0.5) are NEVER treated as facts.
 *   - Never silently invent memories.
 */

import {
  cognitiveMemoryStore,
  CognitiveMemoryStore,
  isSensitiveCognitiveRecord,
  type CognitiveActorContext,
} from "./CognitiveMemoryStore.ts";
import {
  learningSignalDetector,
  LearningSignalDetector,
} from "./LearningSignalDetector.ts";
import {
  preferenceExtractor,
  PreferenceExtractor,
} from "./PreferenceExtractor.ts";
import {
  deduplicationEngine,
  DeduplicationEngine,
} from "./DeduplicationEngine.ts";
import {
  contradictionResolver,
  ContradictionResolver,
} from "./ContradictionResolver.ts";
import {
  adaptivePromptSynthesizer,
  AdaptivePromptSynthesizer,
} from "./AdaptivePromptSynthesizer.ts";
import {
  sessionContextManager,
  SessionContextManager,
  type TemporaryLearningEntry,
} from "../companion/SessionContextManager.ts";
import {
  resolveAuthoritativeProjectScope,
} from "../projects/ProjectContinuityResolver.ts";
import {
  promptKnowledgeExtractor,
  PromptKnowledgeExtractor,
  type PromptExtractionExecutionResult,
  type PromptExtractionProposalSummary,
} from "./PromptKnowledgeExtractor.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import type {
  CognitiveCategory,
  CognitiveMemory,
  CognitiveMemoryStatus,
  CommandPatternRecord,
  LearningIntentClassification,
  LearningSignal,
  ResolvedPreference,
} from "./CognitiveTypes.ts";

export type LearningCoordinatorAction =
  | "created"
  | "reinforced"
  | "superseded"
  | "proposed"
  | "ignored"
  | "temporary_stored"
  | "deferred"
  | "read_only";

export interface ProcessUserInputResult {
  signal: LearningSignal | null;
  memory: CognitiveMemory | null;
  action: LearningCoordinatorAction;
  intentClassification: LearningIntentClassification;
  temporaryItem?: TemporaryLearningEntry;
  extractionResult?: PromptExtractionExecutionResult;
  proposals?: PromptExtractionProposalSummary[];
  resolvedProjectId?: string;
  resolvedProjectName?: string;
  deferredReason?: string;
}

const READ_ONLY_ROLES = new Set(["guest", "read_only"]);

export class CognitiveLearningCoordinator {
  private _store: CognitiveMemoryStore;
  private _detector: LearningSignalDetector;
  private _extractor: PreferenceExtractor;
  private _dedup: DeduplicationEngine;
  private _resolver: ContradictionResolver;
  private _synthesizer: AdaptivePromptSynthesizer;
  private _sessionManager: SessionContextManager;
  private _promptExtractor: PromptKnowledgeExtractor;

  constructor(
    store = cognitiveMemoryStore,
    detector = learningSignalDetector,
    extractor = preferenceExtractor,
    dedup = deduplicationEngine,
    resolver = contradictionResolver,
    synthesizer = adaptivePromptSynthesizer,
    sessionManager = sessionContextManager,
    promptExtractor = promptKnowledgeExtractor,
  ) {
    this._store = store;
    this._detector = detector;
    this._extractor = extractor;
    this._dedup = dedup;
    this._resolver = resolver;
    this._synthesizer = synthesizer;
    this._sessionManager = sessionManager;
    this._promptExtractor = promptExtractor;
  }

  /**
   * Main entrypoint for processing user conversation or feedback turns.
   * Classifies explicit learning intent, isolates temporary learning in RAM,
   * enforces authoritative owner and project scope, and persists supported
   * preference adaptations exclusively through governance.
   */
  public async processUserInput(
    utterance: string,
    contextId = "default",
    actorContext?: CognitiveActorContext,
  ): Promise<ProcessUserInputResult> {
    // 1. Deterministic explicit learning intent classification (never runs LLM on normal chat)
    const intentClassification = this._detector.classifyLearningIntent(utterance);
    const signal = intentClassification.signal;

    // Case 0a: Normal chat & current-task instructions create zero learning proposals
    if (
      intentClassification.intent === "normal_chat" ||
      intentClassification.intent === "task_instruction"
    ) {
      return {
        signal: null,
        memory: null,
        action: "ignored",
        intentClassification,
      };
    }

    // Case 0b: Read-only learning history never creates a memory write
    if (intentClassification.intent === "learning_history") {
      return {
        signal: null,
        memory: null,
        action: "read_only",
        intentClassification,
      };
    }

    // Case 0c: Rollback recognized and cleanly deferred to Phase 14.5
    if (intentClassification.intent === "knowledge_rollback") {
      return {
        signal: null,
        memory: null,
        action: "deferred",
        intentClassification,
        deferredReason: "PHASE_14_5_ROLLBACK_DEFERRED",
      };
    }

    // Enforce fail-closed identity and read-only role restrictions for any learning write (RAM or governed)
    if (actorContext?.isExternal && !actorContext.userId?.trim()) {
      throw new Error("UNAUTHORIZED_ACTOR: External learning mutation requires an authenticated owner identity.");
    }
    if (actorContext?.actorRole && READ_ONLY_ROLES.has(actorContext.actorRole.toLowerCase())) {
      throw new Error(
        `FORBIDDEN_ROLE: Role '${actorContext.actorRole}' is not permitted to perform learning mutations.`,
      );
    }

    const effectiveOwnerId = actorContext?.userId?.trim() || "local_operator";
    const effectiveSessionId = actorContext?.sessionId?.trim() || contextId || "default";
    const activeSessionMgr = actorContext?.sessionManager ?? this._sessionManager;

    // Resolve authoritative project scope when requested or fallback allowed
    let resolvedProjectId =
      typeof actorContext?.projectId === "string" && actorContext.projectId.trim()
        ? actorContext.projectId.trim()
        : undefined;
    let resolvedProjectName =
      typeof actorContext?.projectName === "string" && actorContext.projectName.trim()
        ? actorContext.projectName.trim()
        : undefined;

    if (!resolvedProjectId && (actorContext?.requestedProject || actorContext?.allowActiveProjectFallback)) {
      const projRes = await resolveAuthoritativeProjectScope({
        requestedProject: actorContext.requestedProject,
        ownerId: actorContext.userId,
        actorRole: actorContext.actorRole,
        isLocal: !actorContext.isExternal,
        allowActiveFallback: Boolean(actorContext.allowActiveProjectFallback),
        projectStoreOverride: actorContext.projectStoreOverride,
      });
      if (projRes.status === "rejected") {
        throw new Error(`${projRes.errorCode}: ${projRes.reason}`);
      }
      if (projRes.status === "resolved") {
        resolvedProjectId = projRes.projectId;
        resolvedProjectName = projRes.projectName;
      }
    }

    // Case 1: Strict RAM-Only Temporary Learning (NEVER hits GoverningMemoryGate or disk)
    if (intentClassification.intent === "temporary_learning") {
      const ttlMs = intentClassification.ttlMs ?? signal?.ttlMs ?? 60 * 60 * 1000;
      const tempContent =
        intentClassification.extractedStatement?.trim() || utterance.trim();
      const extracted = signal ? this._extractor.extractMemory(signal) : null;

      const temporaryItem = activeSessionMgr.addTemporaryLearning({
        sessionId: effectiveSessionId,
        ownerId: effectiveOwnerId,
        key: signal?.key,
        category: signal?.category || "temporary_rule",
        content: extracted ? extracted.text : tempContent,
        ttlMs,
        sourceUtterance: utterance.trim(),
      });

      const ephemeralMemory: CognitiveMemory = extracted
        ? {
            ...extracted,
            ownerId: effectiveOwnerId,
            ...(resolvedProjectId ? { projectId: resolvedProjectId, memoryScope: "session" as const } : { memoryScope: "session" as const }),
            expiresAt: temporaryItem.expiresAt,
          }
        : {
            id: temporaryItem.id,
            category: "preference",
            key: temporaryItem.key,
            value: temporaryItem.content,
            text: temporaryItem.content,
            confidence: intentClassification.confidence,
            importance: 3,
            sourceSignal: "explicit_statement",
            status: "active",
            createdAt: temporaryItem.createdAt,
            updatedAt: temporaryItem.createdAt,
            expiresAt: temporaryItem.expiresAt,
            usageCount: 1,
            reinforcementCount: 1,
            ownerId: effectiveOwnerId,
            memoryScope: "session",
          };
      (ephemeralMemory as any).temporaryRamOnly = true;
      (ephemeralMemory as any).pendingApproval = false;

      return {
        signal: signal
          ? { ...signal, isTemporary: true, ttlMs: temporaryItem.ttlMs }
          : null,
        memory: ephemeralMemory,
        action: "temporary_stored",
        intentClassification,
        temporaryItem,
        resolvedProjectId,
        resolvedProjectName,
      };
    }

    // Case 2: Multi-candidate or general Persistent Learning / Knowledge Update via PromptKnowledgeExtractor
    const atomicStatements = this._promptExtractor.splitAtomicStatements(utterance);
    const useStructuredMultiExtractor = !signal || atomicStatements.length > 1;
    if (useStructuredMultiExtractor) {
      if (emergencyStopCoordinator.isActive()) {
        throw new Error("EMERGENCY_STOP_ACTIVE: Knowledge learning proposals are blocked during Emergency Stop.");
      }
      if (securityPolicyEngine.getMode() === "LOCKDOWN") {
        throw new Error("SECURITY_LOCKDOWN_ACTIVE: Knowledge learning proposals are blocked during Security Lockdown.");
      }

      const extractionResult = await this._promptExtractor.extractAndPropose({
        utterance,
        intent:
          intentClassification.intent === "knowledge_update"
            ? "knowledge_update"
            : "persistent_learning",
        extractedStatement: intentClassification.extractedStatement,
        signal,
        ownerId: effectiveOwnerId,
        projectId: resolvedProjectId,
        projectName: resolvedProjectName,
        sessionId: actorContext?.sessionId,
        actorRole: actorContext?.actorRole,
        isStepUpAuthenticated: actorContext?.isStepUpAuthenticated,
        sourceChannel: actorContext?.sourceChannel || "live_text",
        apiKey: actorContext?.apiKey,
        llmExtractorOverride: actorContext?.llmExtractorOverride,
        memoryManagerOverride: actorContext?.memoryManagerOverride,
        gateOverride: actorContext?.gateOverride,
      });

      return {
        signal,
        memory: null,
        action: extractionResult.proposedCount > 0 ? "proposed" : "deferred",
        intentClassification,
        extractionResult,
        proposals: extractionResult.proposals,
        resolvedProjectId,
        resolvedProjectName,
        ...(extractionResult.proposedCount === 0
          ? { deferredReason: "NO_VALID_CANDIDATES" }
          : {}),
      };
    }

    // Case 3: Supported Phase 18 Preference Learning / Preference Update via GoverningMemoryGate
    const candidate = this._extractor.extractMemory(signal);
    if (actorContext?.userId) {
      candidate.ownerId = actorContext.userId;
    }
    if (resolvedProjectId) {
      candidate.projectId = resolvedProjectId;
      candidate.memoryScope = "project";
    }

    const effectiveActorContext: CognitiveActorContext = {
      ...actorContext,
      userId: effectiveOwnerId,
      ...(resolvedProjectId ? { projectId: resolvedProjectId, projectName: resolvedProjectName } : {}),
    };

    // Load existing memories (scoped by owner and project) and evaluate duplicates/contradictions
    const existingAll = await this._store.loadMemories(
      actorContext?.userId ? { ownerId: actorContext.userId, includeShared: !actorContext.isExternal } : undefined,
    );
    const existing = existingAll.filter((m) =>
      resolvedProjectId
        ? m.projectId === resolvedProjectId || m.projectId === resolvedProjectName
        : !m.projectId,
    );
    const check = this._dedup.checkDuplicate(candidate, existing);

    // Case A: Duplicate / Reinforcement
    if (check.action === "reinforce" && check.existingMemory) {
      const reinforced = this._dedup.reinforceMemory(check.existingMemory, candidate);
      if (resolvedProjectId) {
        reinforced.projectId = resolvedProjectId;
        reinforced.memoryScope = "project";
      }
      const saved = await this._store.saveMemory(reinforced, effectiveActorContext);
      return {
        signal,
        memory: saved,
        action: "reinforced",
        intentClassification,
        resolvedProjectId,
        resolvedProjectName,
      };
    }

    // Case B: Contradiction with existing active memory
    if (check.action === "contradict" && check.existingMemory) {
      const resolution = this._resolver.resolveContradiction(candidate, check.existingMemory);
      if (resolution.winningMemoryId === candidate.id) {
        await this._store.supersedeMemory(
          check.existingMemory.id,
          candidate.id,
          resolution.reason,
          effectiveActorContext,
        );
        const saved = await this._store.saveMemory(candidate, effectiveActorContext);
        return {
          signal,
          memory: saved,
          action: "superseded",
          intentClassification,
          resolvedProjectId,
          resolvedProjectName,
        };
      } else {
        return {
          signal,
          memory: check.existingMemory,
          action: "ignored",
          intentClassification,
          resolvedProjectId,
          resolvedProjectName,
        };
      }
    }

    // Case C: Brand new memory candidate
    const saved = await this._store.saveMemory(candidate, effectiveActorContext);
    return {
      signal,
      memory: saved,
      action: "created",
      intentClassification,
      resolvedProjectId,
      resolvedProjectName,
    };
  }

  /**
   * Records a command execution and updates the command frequency patterns.
   */
  public async recordCommand(
    toolName: string,
    target: string,
    contextHints?: Record<string, any>,
    ownerId?: string,
  ): Promise<CommandPatternRecord> {
    return this._store.recordCommandPattern(toolName, target, contextHints, ownerId);
  }

  /**
   * Resolves effective preference value for a given key, strictly respecting runtime precedence:
   * Explicit current instruction > Learned preference > Default value.
   */
  public async resolveEffectivePreference<T>(
    key: string,
    defaultValue: T,
    currentUtterance?: string
  ): Promise<ResolvedPreference<T>> {
    const memory = await this._store.getActiveMemoryByKey(key);
    const resolved = this._resolver.resolveRuntimePrecedence(
      key,
      defaultValue,
      memory,
      currentUtterance
    );

    if (resolved.source === "learned_preference" && memory) {
      await this._store.recordUsage(memory.id);
    }

    return resolved;
  }

  /**
   * Retrieves the adaptive system prompt directive block for Gemini Live and conversation sessions.
   * Supports caller owner scoping & sensitive-category filtering.
   */
  public async getAdaptivePrompt(
    maxChars = 800,
    minConfidence = 0.6,
    scope?: { ownerId?: string; includeShared?: boolean; includeSensitive?: boolean },
  ): Promise<string> {
    if (!scope) {
      return this._synthesizer.synthesizePrompt(maxChars, minConfidence);
    }
    const memories = await this._store.listMemories({
      status: "active",
      minConfidence,
      ownerId: scope.ownerId,
      includeShared: scope.includeShared,
    });
    const safeMemories = scope.includeSensitive
      ? memories
      : memories.filter((m) => !isSensitiveCognitiveRecord(m.category, m.key));
    const scopedSynth = new AdaptivePromptSynthesizer({
      getActiveMemories: async () => safeMemories,
    } as unknown as CognitiveMemoryStore);
    return scopedSynth.synthesizePrompt(maxChars, minConfidence);
  }

  /**
   * Lists learned cognitive memories with optional filtering.
   */
  public async listPreferences(filter?: {
    category?: CognitiveCategory;
    status?: CognitiveMemoryStatus;
    minConfidence?: number;
    ownerId?: string;
    includeShared?: boolean;
  }): Promise<CognitiveMemory[]> {
    return this._store.listMemories(filter);
  }

  /**
   * Deletes a specific learned preference.
   */
  public async deletePreference(
    id: string,
    actorContext?: CognitiveActorContext,
  ): Promise<boolean> {
    return this._store.deleteMemory(id, actorContext);
  }

  /**
   * Retrieves frequently used command patterns.
   */
  public async getFrequentCommands(
    minFrequency = 3,
    ownerScope?: { ownerId?: string; includeShared?: boolean },
  ): Promise<CommandPatternRecord[]> {
    return this._store.getFrequentCommandPatterns(minFrequency, ownerScope);
  }

  /**
   * Clear all memories and command patterns.
   */
  public async clearAll(): Promise<void> {
    await this._store.clear();
    await this._store.clearCommandPatterns();
  }
}

export const cognitiveLearningCoordinator = new CognitiveLearningCoordinator();
