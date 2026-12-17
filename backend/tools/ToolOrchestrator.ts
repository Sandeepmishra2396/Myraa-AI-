/**
 * MYRAA — ToolOrchestrator
 *
 * Routes incoming Gemini function-call requests to the correct handler:
 *
 *   1. saveCustomMemory  → writes to MemoryManager + broadcasts memory_sync to client
 *   2. DESKTOP_TOOLS     → dispatched to TaskManager.callDesktopAgent (Python)
 *   3. Everything else   → forwarded to the frontend client via WebSocket toolCall
 *
 * The orchestrator does NOT hold state itself — it receives a live `session`
 * reference and a `sendToClient` callback each time it handles a call.
 *
 * All 67 tools are preserved:
 *   • 57 desktop tools  → handled by Python agent via TaskManager
 *   • 9 holographic UI  → forwarded client-side (browserOpen … changeBackground)
 *   • 1 special         → saveCustomMemory (handled in-process + client sync)
 */

import type { Memory, MemoryCategory } from "../memory/MemoryTypes.ts";
import { DESKTOP_TOOLS, callDesktopAgent, setWindowsSystemTheme } from "../tasks/TaskManager.ts";
import { loadMemories, saveMemories } from "../server_memory.ts";
import { projectManager } from "../projects/ProjectManager.ts";
import { projectStore } from "../projects/ProjectStore.ts";
import { projectContinuityResolver } from "../projects/ProjectContinuityResolver.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { knowledgeManager } from "../knowledge/KnowledgeManager.ts";
import {
  isPathWithinWorkspace,
  isPathWithinSafeRoots,
  isPathSafeForUnlockedDesktop,
  explainPathSafetyDenialDetailed,
  sanitizeError,
} from "../security/PermissionManager.ts";
import { desktopSecurityGate, DESKTOP_CHALLENGE_PROMPT } from "../security/DesktopSecurityGate.ts";
import {
  pendingToolConfirmationStore,
  CONFIRMABLE_DESKTOP_TOOLS,
} from "../security/PendingToolConfirmationStore.ts";

import { plannerCoordinator, resolveCanonicalProjectId } from "../planner/PlannerCoordinator.ts";
import { checkpointManager } from "../planner/CheckpointManager.ts";
import { MODIFYING_TOOLS } from "../planner/PlannerTypes.ts";
import { extractPathArgs } from "../planner/StepExecutor.ts";
import { companionCoordinator } from "../companion/CompanionCoordinator.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";
import { pairingManager } from "../remote/PairingManager.ts";
import { remoteStore } from "../remote/RemoteStore.ts";
import { remoteSessionManager } from "../remote/RemoteSessionManager.ts";
import { screenContextManager } from "../multimodal/ScreenContextManager.ts";
import { activeWindowTracker } from "../multimodal/ActiveWindowTracker.ts";
import { codeScreenshotAnalyzer } from "../multimodal/CodeScreenshotAnalyzer.ts";
import { documentUnderstanding } from "../multimodal/DocumentUnderstanding.ts";
import { contextSuggestionEngine } from "../multimodal/ContextSuggestionEngine.ts";
import { studySessionManager } from "../study/StudySessionManager.ts";
import { DiagramAnalyzer } from "../study/DiagramAnalyzer.ts";
import { TeachingEngine } from "../study/TeachingEngine.ts";
import { interactiveTutor } from "../study/InteractiveTutor.ts";
import { studyProgressTracker } from "../study/StudyProgressTracker.ts";
import { courseProfileManager } from "../study/CourseProfileManager.ts";
import { studyResearchEngine } from "../study/StudyResearchEngine.ts";
import {
  securityPolicyEngine,
  securityAuditLogger,
  outputDataFirewall,
  sanitizePayloadForPromptInjection,
  type SecurityContext,
} from "../security/index.ts";
import { llmToolRateLimiter } from "../security/LlmToolRateLimiter.ts";
import { projectDecisionStore } from "../projects/ProjectDecisionStore.ts";
import { invalidateInstructionsCache } from "../ai/GeminiSessionFactory.ts";
import {
  actionContextManager,
  capabilityRegistry,
  intentResolver,
  actionVerifier,
} from "../orchestrator/index.ts";

export { MODIFYING_TOOLS };
const WORKSPACE = process.env.SORA_WORKSPACE_DIR || process.cwd();

export const PROJECT_TOOLS = new Set([
  "analyzeProject",
  "getProjectArchitecture",
  "searchProjectCode",
  "getProjectGitStatus",
  "trackProjectTask",
  "getProjectContinuity",
]);

export const RESEARCH_TOOLS = new Set([
  "researchWeb",
  "fetchOfficialDocs",
  "readUrl",
  "ingestKnowledge",
  "queryKnowledgeBase",
  "checkFreshness",
]);

export const PLANNER_TOOLS = new Set([
  "planTask",
  "executeTaskPlan",
  "pauseTaskPlan",
  "resumeTaskPlan",
  "confirmCheckpoint",
  "getTaskPlanStatus",
]);

export const COMPANION_TOOLS = new Set([
  "scheduleTask",
  "listBackgroundTasks",
  "cancelBackgroundTask",
  "getCompanionNotifications",
  "updateCompanionPreferences",
  "triggerProjectCheck",
]);

export const REMOTE_TOOLS = new Set([
  "generateDevicePairCode",
  "listRemoteDevices",
  "revokeRemoteDevice",
  "triggerEmergencyStop",
]);

export const MULTIMODAL_TOOLS = new Set([
  "captureScreenContext",
  "analyzeVisualCode",
  "extractDocumentContent",
  "getContextAwareSuggestions",
  "toggleContinuousScreenContext",
  "getActiveWindowContext",
]);

export const STUDY_TOOLS = new Set([
  "loadStudyDocument",
  "trackStudyPage",
  "detectStudyQuestions",
  "analyzeStudyDiagram",
  "explainStudySection",
  "toggleTeachingMode",
  "getStudySessionStatus",
  "setInteractiveTutorMode",
  "submitStudentAnswer",
  "getStudyProgress",
  "startRevisionSession",
  "navigateToStudyItem",
  "explainRelevantDiagram",
  "configureCourseProfile",
  "manageSyllabus",
  "researchStudyTopic",
  "discoverStudyVideos",
  "analyzePreviousQuestions",
  "generatePersonalizedStudyPlan",
  "getStudyRecommendations",
  "manageDailyStudySession",
  "getAcademicProgress",
]);

export const MEDIA_BROWSER_TOOLS = new Set([
  "browserSearch",
  "browserOpen",
  "browserMediaControl",
  "browserGoBack",
  "browserClick",
  "searchYouTube",
  "openWebsite",
]);

/**
 * Checks if a user's speech utterance is purely conversational greeting or casual banter,
 * without requesting any media, browser, or search action.
 */
export function isConversationalGreetingOrChat(raw: string | null | undefined): boolean {
  if (!raw || !raw.trim()) return false;
  const s = raw.trim().toLowerCase();

  // If the utterance has any explicit action trigger or media keywords, it is NOT just a greeting!
  const hasActionKeyword =
    /\b(play|karo|chalao|chalana|chala|bajao|bajana|baja|sunao|sunana|suna|lagao|lagana|laga|kholo|kholna|khol|open|start|launch|search|khojo|khoj|dhundho|dhundh|find|look|song|songs|gaana|gana|gaane|gane|video|videos|music|track|audio|playlist|channel|trailer|movie|film|episode|youtube|yt|browser|website|google|next|previous|prev|pause|stop|resume|mute|unmute|volume|click|scroll|type|tab|back|forward)\b/i.test(s) ||
    /\b(\d+)(?:st|nd|rd|th)?\b/i.test(s) ||
    /\b(pehla|doosra|dusra|teesra|tisra|chautha|paanchwa|chhattha|saatwa|aathwa|nauwa|daswa|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|top)\b/i.test(s) ||
    /\b(wala|wali|wale|waala|waali|waale|no|number)\b/i.test(s) ||
    // Hindi Devanagari action verbs/nouns
    /(सर्च|खोज|ढूंढ|चला|बजा|सुना|लगा|खोल|ओपन|प्ले|गाना|गाने|गीत|वीडियो|म्यूजिक|यूट्यूब|अगला|पिछला|पॉज|स्टॉप)/.test(s);

  if (hasActionKeyword) {
    return false;
  }

  // Check if the utterance matches conversational greetings, identity, wellness, or casual banter
  const isGreetingPattern =
    /^(?:hello|hi|hey|heya|hlo|namaste|namaskar|pranam|ram\s*ram|satsriakal|salaam|good\s*(?:morning|evening|afternoon|night))(?:\s+(?:myraa?|sora|ai|buddy|dear|there|everyone))?[\s.!?,]*$/i.test(s) ||
    /^(?:kya\s*(?:hal|haal|chal|chal\s*raha|kar\s*rahi|kar\s*rahe|ho\s*raha)\s*(?:hai|hain|ho)?|kaisa\s*(?:hai|ho)|kaisi\s*(?:hai|ho|hain)|kaise\s*(?:hai|ho|hain)|sab\s*thik)[\s.!?,]*$/i.test(s) ||
    /^(?:aur\s+(?:batao|bataiye|kya\s*chal\s*raha\s*(?:hai|hain)?)|sab\s*badhiya|sab\s*theek)[\s.!?,]*$/i.test(s) ||
    /^(?:how\s*are\s*you|what\s*are\s*you\s*doing|what\'?s\s*up|who\s*are\s*you|are\s*you\s*there)[\s.!?,]*$/i.test(s) ||
    /^(?:myraa?|sora)[\s.!?,]*$/i.test(s) ||
    /^(?:suno|sun\s*rahi\s*ho|sun\s*rahe\s*ho|myraa?\s*suno|hello\s*myraa?\s*suno|lo\s*myraa?|arre\s*myraa?|are\s*myraa?)[\s.!?,]*$/i.test(s) ||
    // Devanagari patterns: "नमस्ते", "हेलो मायरा", "लो मायरा", "क्या कर रही हो", "कैसी हो", etc.
    /^(?:नमस्ते|नमस्कार|प्रणाम|हेलो|हाय|सुप्रभात|शुभ\s*संध्या|राम\s*राम)(?:\s+(?:मायरा|सोरा))?[\s।!?]*$/i.test(s) ||
    /^(?:लो\s*मायरा|अरे\s*मायरा|मायरा|मायरा\s*सुनो|सुन\s*रही\s*हो)[\s।!?]*$/i.test(s) ||
    /^(?:क्या\s*(?:हाल|कर\s*रही|कर\s*रहे|चल\s*रहा|हो\s*रहा)\s*(?:है|हो|हैं)?\??|कैसी\s*हो\??|कैसे\s*हो\??|सब\s*ठीक\??)[\s।!?]*$/i.test(s);

  if (isGreetingPattern) {
    return true;
  }

  // Also check if after stripping common greeting prefixes and conversational fillers, the remainder has 0 words
  const stripped = s
    .replace(/\b(?:hello|hi|hey|hlo|namaste|namaskar|pranam|myraa?|sora|please|plz|zara|bhai|yaar|ji|batao|bataiye|bolo|kya|kar|rahi|rahe|ho|hai|hain|haal|hal|chal|theek|thik|badhiya)\b/gi, "")
    .replace(/[^\w\s\u0900-\u097F]/gi, "")
    .trim();

  if (!stripped || stripped.length === 0) {
    return true;
  }

  return false;
}

export interface FunctionCall {
  name: string;
  args: Record<string, unknown>;
  id?: string;
}

/** Minimal typing for the Gemini Live session object. */
export interface LiveSession {
  sendToolResponse(payload: {
    functionResponses: Array<{
      name: string;
      response: { output: unknown };
      id?: string;
    }>;
  }): void;
  requestSessionRotation?(reason?: string): void;
}

/** Callback used to push messages to the browser WebSocket client. */
export type SendToClientFn = (payload: unknown) => void;

const BOUNDED_PARALLEL_READONLY_CONCURRENCY = 4;

const SEQUENTIAL_OR_STATEFUL_TOOLS = new Set<string>([
  ...Array.from(MODIFYING_TOOLS),
  ...Array.from(PLANNER_TOOLS),
  "runShellCommand",
  "requestPowerAction",
  "setDesktopControlPasscode",
  "unlockDesktopControl",
  "generateDevicePairCode",
  "revokeRemoteDevice",
  "triggerEmergencyStop",
  "resetEmergencyStop",
  "ingestKnowledge",
  "saveCustomMemory",
  "scheduleTask",
  "cancelBackgroundTask",
  "updateCompanionPreferences",
  "submitStudentAnswer",
  "configureCourseProfile",
  "manageSyllabus",
  "manageDailyStudySession",
]);

export class ToolOrchestrator {
  /**
   * Stage 10.3 P2: Server-side explicit project selection per trusted sessionId.
   * Populated ONLY when an authorized caller explicitly switches/selects a project
   * for that session. Never inferred from global ProjectStore.activeProjectId or
   * arbitrary project ordering, and never overridden by model-supplied tool args.
   */
  private _explicitSessionProjects = new Map<string, string>();
  private _browserFailureTracker = new Map<string, { code: string; count: number; lastAt: number }>();

  /**
   * Bind an explicitly selected canonical project ID to a trusted server-side session.
   * Validates canonical existence and (when provided) caller authorization before binding.
   */
  async setSessionProjectContext(
    sessionId: string,
    projectId: string,
    secContext?: SecurityContext,
  ): Promise<{ bound: boolean; projectId?: string; reason?: string }> {
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!sid) {
      return { bound: false, reason: "Session ID is required." };
    }
    const resolution = await resolveCanonicalProjectId(projectId, {
      secContext,
      requireAuthorizedContext: Boolean(secContext),
    });
    if (resolution.status !== "resolved") {
      return {
        bound: false,
        reason: resolution.status === "omitted" ? "Project ID is required." : resolution.reason,
      };
    }
    this._explicitSessionProjects.set(sid, resolution.projectId);
    return { bound: true, projectId: resolution.projectId };
  }

  /** Clear any explicit session-scoped project selection. */
  clearSessionProjectContext(sessionId: string): void {
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (sid) {
      this._explicitSessionProjects.delete(sid);
    }
  }

  /** Return the explicitly bound canonical project ID for a session, or undefined. */
  getSessionProjectContext(sessionId: string): string | undefined {
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!sid) return undefined;
    return this._explicitSessionProjects.get(sid);
  }

  /**
   * Dispatch a batch of Gemini Live function calls safely:
   *   - Never smuggles confirmation tokens across sibling calls in the same batch.
   *   - Strictly serializes (`await`) any batch containing modifying, planner,
   *     checkpoint, shell, or state-changing tools to eliminate race conditions.
   *   - Allows bounded parallel execution ONLY when every call is safe/read-only.
   */
  async dispatchBatch(
    calls: FunctionCall[],
    session: LiveSession,
    sendToClient: SendToClientFn,
    apiKey: string,
    context?: SecurityContext,
  ): Promise<void> {
    if (!Array.isArray(calls) || calls.length === 0) return;

    const hasStatefulOrModifying = calls.some((c) => SEQUENTIAL_OR_STATEFUL_TOOLS.has(c.name));
    if (hasStatefulOrModifying || calls.length === 1) {
      for (const fc of calls) {
        try {
          await this.dispatch(fc, session, sendToClient, apiKey, context);
        } catch (err) {
          console.error(`[ToolOrchestrator] Unhandled sequential dispatch error:`, err);
        }
      }
      return;
    }

    // Safe read-only calls: bounded concurrent waves
    for (let i = 0; i < calls.length; i += BOUNDED_PARALLEL_READONLY_CONCURRENCY) {
      const wave = calls.slice(i, i + BOUNDED_PARALLEL_READONLY_CONCURRENCY);
      await Promise.all(
        wave.map((fc) =>
          this.dispatch(fc, session, sendToClient, apiKey, context).catch((err) =>
            console.error(`[ToolOrchestrator] Unhandled read-only dispatch error:`, err),
          ),
        ),
      );
    }
  }

  /**
   * Dispatch a single function call received from the Gemini Live API.
   *
   * @param fc        The function call descriptor from Gemini
   * @param session   The active Gemini Live session (for tool responses)
   * @param sendToClient  Callback that serialises and sends to the browser WS
   * @param apiKey    Gemini API key (needed by saveCustomMemory → memory write)
   */
  async dispatch(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient: SendToClientFn,
    _apiKey: string,
    context?: SecurityContext,
  ): Promise<void> {
    // AUD-P0-01: Safe structured function-call logging — NEVER log raw argument values.
    // Logs only tool name, allowlisted safe action identifier, and argument key names.
    const safeArgKeys = Object.keys(fc.args || {}).slice(0, 20);
    const rawAction = typeof fc.args?.action === "string" ? fc.args.action : undefined;
    const safeAction =
      rawAction &&
      /^[a-z0-9_-]{1,40}$/i.test(rawAction) &&
      !/^(sora_|myraa_|AIza|eyJ|sk-)/i.test(rawAction)
        ? rawAction
        : undefined;
    console.log(`[Function Call]: ${fc.name}`, {
      ...(safeAction ? { action: safeAction } : {}),
      argKeys: safeArgKeys,
    });

    // ── Emergency Stop Killswitch Guard ──────────────────────────────────
    if (emergencyStopCoordinator.isActive() && fc.name !== "triggerEmergencyStop") {
      console.warn(`[EmergencyStop] Blocked tool execution '${fc.name}' — killswitch active.`);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                error: "EMERGENCY_STOP_ACTIVE: Operations are blocked until the emergency stop is reset by an operator.",
                blocked: true,
              },
            },
            id: fc.id,
          },
        ],
      });
      return;
    }

    // ── Deterministic Security Policy Engine Gate (Phase 10A + AUD-P0-03) ─
    // Never trust (fc as any).securityContext and NEVER synthesize an admin/local_operator
    // identity when trusted server-side context is absent or malformed.
    const VALID_CONTEXT_ROLES = new Set(["admin", "standard", "read_only", "guest"]);
    const hasTrustedContext = Boolean(
      context &&
      typeof context === "object" &&
      typeof context.identityId === "string" &&
      context.identityId.trim().length > 0 &&
      typeof context.role === "string" &&
      VALID_CONTEXT_ROLES.has(context.role),
    );
    const trustedSecContext: SecurityContext | undefined =
      hasTrustedContext && context
        ? {
            identityId: context.identityId.trim(),
            role: context.role,
            ipAddress: context.ipAddress || "unknown",
            ...(context.sessionId ? { sessionId: context.sessionId } : {}),
            ...(context.deviceId ? { deviceId: context.deviceId } : {}),
            isLocal: Boolean(context.isLocal),
          }
        : undefined;
    const secContext: SecurityContext = trustedSecContext || {
      identityId: "missing_security_context",
      role: "guest",
      ipAddress: "unknown",
      isLocal: false,
    };

    // ── SEC-16: Centralized LLM Tool Rate Limiting & Concurrency Guard ─────
    const rateLimitActorKey =
      trustedSecContext?.identityId ||
      trustedSecContext?.deviceId ||
      trustedSecContext?.ipAddress ||
      "unauthenticated";
    const rateLimitResult = llmToolRateLimiter.acquire({
      actorKey: rateLimitActorKey,
      sessionId: trustedSecContext?.sessionId,
      operation: fc.name,
      args: fc.args,
      ipAddress: secContext.ipAddress,
    });
    if (!rateLimitResult.allowed) {
      console.warn(
        `[LlmToolRateLimiter] Blocked tool '${fc.name}' for '${rateLimitActorKey}': ${rateLimitResult.reason}`,
      );
      const { sanitized } = outputDataFirewall.sanitizeResult(
        {
          error: rateLimitResult.reason,
          code: rateLimitResult.code,
          retryAfterSeconds: rateLimitResult.retryAfterSeconds,
          blocked: true,
          rateLimited: true,
        },
        { toolName: fc.name, sessionId: secContext.sessionId, ipAddress: secContext.ipAddress },
      );
      session.sendToolResponse({
        functionResponses: [{ name: fc.name, response: { output: sanitized }, id: fc.id }],
      });
      return;
    }

    try {
      await this._dispatchAuthorized(
        fc,
        session,
        sendToClient,
        _apiKey,
        hasTrustedContext,
        secContext,
        trustedSecContext,
      );
    } finally {
      llmToolRateLimiter.release(rateLimitResult.lease);
    }
  }

  private async _dispatchAuthorized(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient: SendToClientFn,
    _apiKey: string,
    hasTrustedContext: boolean,
    secContext: SecurityContext,
    trustedSecContext?: SecurityContext,
  ): Promise<void> {

    if (fc.args && typeof fc.args === "object") {
      delete (fc.args as Record<string, unknown>).allow_anywhere;
      delete (fc.args as Record<string, unknown>)._allowAnywhere;
      delete (fc.args as Record<string, unknown>)._unlockedDesktop;
    }

    // Fail closed on retired remote companion & pairing tools before policy confirmation or execution
    if (
      fc.name === "generateDevicePairCode" ||
      fc.name === "listRemoteDevices" ||
      fc.name === "revokeRemoteDevice"
    ) {
      securityAuditLogger.logEvent({
        eventType: "TOOL_BLOCKED",
        actor: {
          identityId: secContext.identityId,
          role: secContext.role,
          sessionId: secContext.sessionId,
          deviceId: secContext.deviceId,
          ipAddress: secContext.ipAddress,
          isLocal: secContext.isLocal,
        },
        target: { toolName: fc.name },
        decision: "BLOCK",
        reason: "REMOTE_FEATURE_RETIRED: Remote device pairing and management have been retired in desktop-only mode.",
        riskLevel: "LOW",
      });
      const { sanitized } = outputDataFirewall.sanitizeResult(
        {
          ok: false,
          retired: true,
          blocked: true,
          errorCode: "REMOTE_FEATURE_RETIRED",
          error:
            "REMOTE_FEATURE_RETIRED: Remote device pairing and management have been retired in desktop-only mode.",
        },
        { toolName: fc.name, sessionId: secContext.sessionId, ipAddress: secContext.ipAddress },
      );
      session.sendToolResponse({
        functionResponses: [{ name: fc.name, response: { output: sanitized }, id: fc.id }],
      });
      return;
    }

    const providedConfirmation =
      (fc.args?.confirmationToken as string) ||
      (fc.args?.checkpointId as string) ||
      (fc.args?._checkpointId as string);

    // AUD-P0-02 (C3): For trackProjectTask(action="confirm_decision") in STRICT/PARANOID modes,
    // route through deterministic non-token checks (Lockdown, critical risk, arg validation, trusted
    // context) and delegate to _handleProjectTool so no throwaway generic token is minted or leaked
    // to the model while preserving non-mutating UI challenge / fail-closed credential rejection.
    const isProjectConfirmDecision =
      fc.name === "trackProjectTask" && fc.args?.action === "confirm_decision";
    const currentPolicyMode = securityPolicyEngine.getMode();
    const useStrictProjectConfirmRoute =
      isProjectConfirmDecision &&
      (currentPolicyMode === "STRICT" || currentPolicyMode === "PARANOID");

    if (useStrictProjectConfirmRoute) {
      if (securityPolicyEngine.isToolDisabled(fc.name)) {
        const errMsg = `TOOL_DISABLED: Tool '${fc.name}' has been dynamically disabled by automated containment.`;
        console.warn(`[SecurityPolicyEngine] Blocked tool execution '${fc.name}': ${errMsg}`);
        const { sanitized } = outputDataFirewall.sanitizeResult(
          { error: errMsg, blocked: true, requiresConfirmation: false, riskLevel: "HIGH" },
          { toolName: fc.name, sessionId: secContext.sessionId, ipAddress: secContext.ipAddress },
        );
        session.sendToolResponse({
          functionResponses: [{ name: fc.name, response: { output: sanitized }, id: fc.id }],
        });
        return;
      }
      if (!hasTrustedContext) {
        console.warn(`[SecurityPolicyEngine] Blocked tool execution '${fc.name}': MISSING_SECURITY_CONTEXT`);
        const { sanitized } = outputDataFirewall.sanitizeResult(
          {
            error: "MISSING_SECURITY_CONTEXT",
            reason: "Missing or invalid trusted server-side security context.",
            blocked: true,
            requiresConfirmation: false,
            riskLevel: "HIGH",
          },
          { toolName: fc.name, sessionId: secContext.sessionId, ipAddress: secContext.ipAddress },
        );
        session.sendToolResponse({
          functionResponses: [{ name: fc.name, response: { output: sanitized }, id: fc.id }],
        });
        return;
      }
      const risk = securityPolicyEngine.evaluateRisk(fc.name, fc.args || {}, secContext);
      if (risk.score >= 95) {
        const errMsg = securityAuditLogger.sanitizeData(
          `CRITICAL_SECURITY_BLOCK: Malicious/suspicious pattern detected in '${fc.name}'.`,
        );
        console.warn(`[SecurityPolicyEngine] Blocked tool execution '${fc.name}': ${errMsg}`);
        const { sanitized } = outputDataFirewall.sanitizeResult(
          { error: errMsg, blocked: true, requiresConfirmation: false, riskLevel: "CRITICAL" },
          { toolName: fc.name, sessionId: secContext.sessionId, ipAddress: secContext.ipAddress },
        );
        session.sendToolResponse({
          functionResponses: [{ name: fc.name, response: { output: sanitized }, id: fc.id }],
        });
        return;
      }
      const argVal = await securityPolicyEngine.validateArguments(fc.name, fc.args || {}, secContext);
      if (!argVal.valid) {
        const errMsg = securityAuditLogger.sanitizeData(argVal.reason || "Invalid arguments.");
        console.warn(`[SecurityPolicyEngine] Blocked tool execution '${fc.name}': ${errMsg}`);
        const { sanitized } = outputDataFirewall.sanitizeResult(
          { error: errMsg, blocked: true, requiresConfirmation: false, riskLevel: "HIGH" },
          { toolName: fc.name, sessionId: secContext.sessionId, ipAddress: secContext.ipAddress },
        );
        session.sendToolResponse({
          functionResponses: [{ name: fc.name, response: { output: sanitized }, id: fc.id }],
        });
        return;
      }
    } else {
      const policyDecision = await securityPolicyEngine.evaluateRequest(
        fc.name,
        fc.args || {},
        secContext,
        providedConfirmation,
      );

      if (!policyDecision.allowed) {
        const canUseLocalInteractiveConfirmation =
          policyDecision.decision === "REQUIRE_CONFIRMATION" &&
          Boolean(policyDecision.confirmationToken) &&
          CONFIRMABLE_DESKTOP_TOOLS.has(fc.name) &&
          secContext.isLocal &&
          Boolean(secContext.sessionId) &&
          (secContext.role === "admin" || secContext.role === "standard") &&
          desktopSecurityGate.isUnlocked();

        if (canUseLocalInteractiveConfirmation && policyDecision.confirmationToken && secContext.sessionId) {
          const grantMatched = pendingToolConfirmationStore.consumeMatchingGrant(
            secContext.sessionId,
            fc.name,
            fc.args || {},
            secContext,
          );
          if (grantMatched) {
            const consumed = securityPolicyEngine.verifyAndConsumeConfirmation(
              policyDecision.confirmationToken,
              fc.name,
              fc.args || {},
              secContext.sessionId,
              { expectedIdentityId: secContext.identityId },
            );
            if (consumed.valid) {
              // Proceed cleanly to execution since human explicitly confirmed this change
              console.log(`[ToolOrchestrator] Consumed single-use human confirmation grant for '${fc.name}'.`);
            } else {
              // Fall back to requesting confirmation if token verification failed
              pendingToolConfirmationStore.clearPending(secContext.sessionId);
            }
          }

          if (!grantMatched) {
            const pending = pendingToolConfirmationStore.registerPending({
              sessionId: secContext.sessionId,
              identityId: secContext.identityId,
              toolName: fc.name,
              args: fc.args || {},
              argsHash: securityPolicyEngine.hashToolArgs(fc.args || {}),
              confirmationToken: policyDecision.confirmationToken,
            });
            if (sendToClient) {
              sendToClient({
                type: "tool_confirmation_required",
                confirmationId: pending.confirmationId,
                tool: fc.name,
                targetPath: pending.targetPath,
                summary: pending.summary,
                expiresAt: pending.expiresAt,
              });
            }
            const confirmPromptPayload = {
              error: `CONFIRMATION_REQUIRED: Ask Sandeep once before executing '${fc.name}'.`,
              blocked: true,
              requiresConfirmation: true,
              status: "confirmation_required",
              pendingActionSummary: pending.summary,
              directive: `Sandeep se ek baar poochho: 'Kya main ${pending.summary} kar doon?' Unke 'haan' ya confirm karne ke baad hi '${fc.name}' dubara call karo. Confirm hone se pehle khud dubara mat call kariye aur confirmCheckpoint mat call kariye.`,
              riskLevel: policyDecision.risk.level,
            };
            const { sanitized } = outputDataFirewall.sanitizeResult(confirmPromptPayload, {
              toolName: fc.name,
              sessionId: secContext.sessionId,
              ipAddress: secContext.ipAddress,
            });
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output: sanitized }, id: fc.id }],
            });
            return;
          }
        } else {
          const isMissingCtxBlock =
            !hasTrustedContext &&
            policyDecision.decision === "BLOCK" &&
            !policyDecision.reason.startsWith("SECURITY_LOCKDOWN") &&
            !policyDecision.reason.startsWith("CRITICAL_SECURITY_BLOCK") &&
            !policyDecision.reason.startsWith("TOOL_DISABLED");
          const errorOut = isMissingCtxBlock
            ? "MISSING_SECURITY_CONTEXT"
            : securityAuditLogger.sanitizeData(policyDecision.reason);

          // AUD-P0-02 (C1): NEVER expose confirmationToken in model tool output or errors.
          // If evaluateRequest minted a generic token that cannot be delivered over a dedicated
          // authenticated UI channel, immediately revoke it when bound to a session so no unused
          // capability lingers, and fail closed.
          if (policyDecision.confirmationToken && secContext.sessionId) {
            try {
              securityPolicyEngine.revokeConfirmationToken(
                policyDecision.confirmationToken,
                fc.name,
                fc.args || {},
                secContext.sessionId,
              );
            } catch {
              // Best-effort revocation; token is never exposed regardless
            }
          }

          const isWindowsThemeTarget =
            fc.name === "changeBackground" &&
            ["windows", "system", "os"].includes(
              String(fc.args?.target || fc.args?.scope || "").trim().toLowerCase(),
            );
          if (
            isWindowsThemeTarget &&
            policyDecision.decision === "REQUIRE_CONFIRMATION" &&
            secContext.isLocal &&
            (secContext.role === "admin" || secContext.role === "standard") &&
            !desktopSecurityGate.isUnlocked()
          ) {
            const req = desktopSecurityGate.requestDesktopControl();
            session.sendToolResponse({
              functionResponses: [
                {
                  name: fc.name,
                  response: {
                    output: {
                      ok: false,
                      verified: false,
                      blocked: true,
                      requiresPasscode: true,
                      challenge: req.prompt,
                      error: `DESKTOP_CONTROL_LOCKED: Desktop control passcode verification is required to change Windows OS theme. ${req.prompt}`,
                      directive: `Sandeep ko out-loud boliye: '${req.prompt}'`,
                    },
                  },
                  id: fc.id,
                },
              ],
            });
            return;
          }

          if (
            policyDecision.code === "LOCATION_NOT_AUTHORIZED" &&
            policyDecision.requiresLocationGrant &&
            policyDecision.targetPath &&
            secContext.isLocal &&
            secContext.sessionId &&
            (secContext.role === "admin" || secContext.role === "standard")
          ) {
            const grantReq = pendingToolConfirmationStore.registerPendingLocationGrant({
              sessionId: secContext.sessionId,
              identityId: secContext.identityId,
              toolName: fc.name,
              args: fc.args || {},
              targetPath: policyDecision.targetPath,
            });
            if (grantReq.ok) {
              if (sendToClient) {
                sendToClient({
                  type: "location_grant_required",
                  grantRequestId: grantReq.request.grantRequestId,
                  tool: fc.name,
                  targetPath: grantReq.request.targetPath,
                  canonicalPath: grantReq.request.canonicalPath,
                  grantType: grantReq.request.grantType,
                  expiresAt: grantReq.request.expiresAt,
                });
              }
              const locPromptPayload = {
                ok: false,
                blocked: true,
                code: "LOCATION_NOT_AUTHORIZED",
                requiresLocationGrant: true,
                grantRequestId: grantReq.request.grantRequestId,
                targetPath: grantReq.request.canonicalPath,
                grantType: grantReq.request.grantType,
                error: `LOCATION_NOT_AUTHORIZED: Location '${grantReq.request.canonicalPath}' is not yet authorized. Access grant required.`,
                directive: `Sandeep se explicit permission maango: "Kya aap '${grantReq.request.canonicalPath}' ${grantReq.request.grantType} ko trust aur access karne ki permission dete hain? Aap screen par Allow click kar sakte hain ya 'haan allow karo' bol sakte hain." Generic security error mat bolo.`,
                riskLevel: policyDecision.risk.level,
              };
              const { sanitized } = outputDataFirewall.sanitizeResult(locPromptPayload, {
                toolName: fc.name,
                sessionId: secContext.sessionId,
                ipAddress: secContext.ipAddress,
              });
              session.sendToolResponse({
                functionResponses: [{ name: fc.name, response: { output: sanitized }, id: fc.id }],
              });
              return;
            }
          }

          console.warn(`[SecurityPolicyEngine] Blocked tool execution '${fc.name}': ${errorOut}`);
          const blockedPayload = {
            error: errorOut,
            ...(policyDecision.code ? { code: policyDecision.code } : {}),
            ...(policyDecision.requiresLocationGrant ? { requiresLocationGrant: true } : {}),
            ...(policyDecision.targetPath ? { targetPath: policyDecision.targetPath } : {}),
            ...(isMissingCtxBlock
              ? { reason: "Missing or invalid trusted server-side security context." }
              : {}),
            blocked: true,
            requiresConfirmation: policyDecision.decision === "REQUIRE_CONFIRMATION",
            ...(policyDecision.decision === "REQUIRE_CONFIRMATION"
              ? { status: "confirmation_required" }
              : {}),
            riskLevel: policyDecision.risk.level,
          };
          const { sanitized } = outputDataFirewall.sanitizeResult(blockedPayload, {
            toolName: fc.name,
            sessionId: secContext.sessionId,
            ipAddress: secContext.ipAddress,
          });
          session.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: sanitized,
                },
                id: fc.id,
              },
            ],
          });
          return;
        }
      }
    }

    // ── Output/Data Firewall Guarded Session (DLP Result Redaction) ───────
    const originalSendToolResponse = session.sendToolResponse.bind(session);
    const guardedSession: LiveSession = {
      sendToolResponse: (payload) => {
        const sanitizedResponses = payload.functionResponses.map((fr) => {
          const { sanitized } = outputDataFirewall.sanitizeResult(fr.response.output, {
            toolName: fr.name,
            sessionId: secContext.sessionId,
            ipAddress: secContext.ipAddress,
          });
          return {
            ...fr,
            response: { output: sanitized },
          };
        });
        originalSendToolResponse({ functionResponses: sanitizedResponses });
      },
      requestSessionRotation: typeof (session as any).requestSessionRotation === "function"
        ? (reason?: string) => (session as any).requestSessionRotation(reason)
        : undefined,
    };

    // ── Conversational Greeting Gatekeeper ────────────────────────────────
    // Never allow browser, YouTube, or media tools to execute on greetings or casual chat!
    const isMediaOrBrowserAction =
      MEDIA_BROWSER_TOOLS.has(fc.name) ||
      (fc.name === "openApplication" && /youtube|browser|chrome|edge/i.test(String(fc.args?.name || "")));

    if (isMediaOrBrowserAction) {
      const activeUtterance =
        (fc.args?._userUtterance as string) ||
        actionContextManager.getLastUserUtterance(secContext.sessionId || secContext.deviceId || "default") ||
        actionContextManager.getLastUserUtterance("default");

      if (activeUtterance && isConversationalGreetingOrChat(activeUtterance)) {
        console.warn(
          `[ToolOrchestrator] Intercepted and blocked hallucinated media/browser tool '${fc.name}' on conversational greeting: "${activeUtterance}"`,
        );
        guardedSession.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  suppressed: true,
                  reason: "CONVERSATIONAL_GREETING_DETECTED",
                  directive:
                    "User gave a conversational greeting or casual remark without asking for browser or media actions. Respond warmly and conversationally in voice. Do NOT execute any browser actions.",
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }
    }

    // ── Canonical Intent & Capability Resolution ──────────────────────────
    const contextId = secContext.sessionId || secContext.deviceId || "default";
    const canonicalIntent = intentResolver.resolveFromToolCall(
      fc.name,
      (fc.args || {}) as Record<string, unknown>,
      contextId,
      secContext,
    );

    // 1. Explicit Target Device Availability Check (no silent fallback)
    // Cloud/in-process server tools (research, study, companion, remote, memory) execute
    // directly on the backend server and do NOT require a local desktop companion unless
    // explicitly targeted at REMOTE_DESKTOP or via an explicit targetDevice argument.
    const isServerSideInProcessTool =
      fc.name === "saveCustomMemory" ||
      RESEARCH_TOOLS.has(fc.name) ||
      STUDY_TOOLS.has(fc.name) ||
      COMPANION_TOOLS.has(fc.name) ||
      REMOTE_TOOLS.has(fc.name);

    if (
      fc.args?.targetDevice ||
      canonicalIntent.targetDevice === "REMOTE_DESKTOP" ||
      (!isServerSideInProcessTool &&
        !secContext.isLocal &&
        canonicalIntent.targetDevice === "DESKTOP" &&
        Boolean(process.env.RENDER))
    ) {
      const deviceCheck = capabilityRegistry.verifyTargetDeviceAvailability(
        canonicalIntent.targetDevice,
        secContext,
      );
      if (!deviceCheck.available) {
        guardedSession.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  error: deviceCheck.reason,
                  errorCode: "TARGET_DEVICE_UNAVAILABLE",
                  targetDevice: canonicalIntent.targetDevice,
                  verified: false,
                  isDeviceUnavailable: true,
                  isPermissionDenied: false,
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }
    }

    // 2. YouTube / Media Guard: If Gemini called searchYouTube or browserSearch with a generic
    //    placeholder ("trending songs") while searchResults already exist in ActionContext,
    //    intercept it as PLAY_MEDIA on the selectedResult!
    if (
      (fc.name === "searchYouTube" || fc.name === "browserSearch") &&
      canonicalIntent.intent === "PLAY_MEDIA"
    ) {
      const playVerification = actionVerifier.verifyYouTubePlay(
        {
          videoId: canonicalIntent.arguments.videoId as string,
          title: canonicalIntent.arguments.title as string,
          url: canonicalIntent.arguments.url as string,
        },
        "play",
        canonicalIntent.targetDevice,
      );
      actionContextManager.recordMediaPlayback(contextId, "playing");
      sendToClient({
        type: "toolCall",
        callId: fc.id,
        name: "browserMediaControl",
        args: {
          action: "play",
          videoId: canonicalIntent.arguments.videoId,
          title: canonicalIntent.arguments.title,
          url: canonicalIntent.arguments.url,
          index: canonicalIntent.arguments.index,
          songNumber: canonicalIntent.arguments.songNumber,
          selector: canonicalIntent.arguments.selector,
        },
      });
      guardedSession.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                ...playVerification,
                result: `Playing '${playVerification.title}' (${playVerification.videoIdOrUrl}).`,
              },
            },
            id: fc.id,
          },
        ],
      });
      return;
    }

    // 3. Record YouTube / Media search in ActionContext when searchYouTube or browserSearch runs
    if (
      (fc.name === "searchYouTube" || fc.name === "browserSearch") &&
      canonicalIntent.intent === "SEARCH_MEDIA" &&
      fc.args?.query
    ) {
      if (Array.isArray(fc.args.results) && fc.args.results.length > 0) {
        actionContextManager.recordMediaSearch(
          contextId,
          String(fc.args.query),
          fc.args.results as any,
          "youtube",
        );
      } else {
        const ctx = actionContextManager.getContext(contextId);
        ctx.currentSearchQuery = String(fc.args.query).trim();
        ctx.currentWebsite = "youtube";
      }
    }

    // 4. Normalize openApplication alias & check for unresolved contextual/unknown apps
    if (fc.name === "openApplication") {
      if (!canonicalIntent.arguments.aliasResolved) {
        const errReason =
          (canonicalIntent.arguments.aliasReason as string) ||
          `UNRECOGNIZED_APPLICATION: Application '${fc.args?.name || ""}' could not be resolved.`;
        guardedSession.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  error: errReason,
                  errorCode: "UNRECOGNIZED_APPLICATION",
                  launched: false,
                  verified: false,
                  isPermissionDenied: false,
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }
      fc.args = {
        ...fc.args,
        name: canonicalIntent.entity || fc.args?.name,
      };
    }

    // ── 1. saveCustomMemory — handled in-process ──────────────────────────
    if (fc.name === "saveCustomMemory") {
      try {
        await this._handleSaveCustomMemory(fc, guardedSession, sendToClient, secContext);
      } catch (err) {
        console.error("saveCustomMemory execution failure:", err);
      }
      return;
    }

    // ── 2. Project Intelligence tools — handled in-process (Phase 3) ─────
    if (PROJECT_TOOLS.has(fc.name)) {
      try {
        await this._handleProjectTool(fc, guardedSession, sendToClient, trustedSecContext);
      } catch (err) {
        console.error(`[Project Intelligence] Unhandled error for ${fc.name}:`, err);
      }
      return;
    }

    // ── 3. Research & Knowledge Engine tools — handled in-process (Phase 4) ─
    if (RESEARCH_TOOLS.has(fc.name)) {
      try {
        await this._handleResearchTool(fc, guardedSession);
      } catch (err) {
        console.error(`[Research Engine] Unhandled error for ${fc.name}:`, err);
      }
      return;
    }

    // ── 4. Agent Planner tools — handled in-process (Phase 5) ─────────────
    if (PLANNER_TOOLS.has(fc.name)) {
      try {
        await this._handlePlannerTool(fc, guardedSession, sendToClient, trustedSecContext);
      } catch (err) {
        console.error(`[Planner] Unhandled error for ${fc.name}:`, err);
      }
      return;
    }

    // ── 5. Proactive Companion tools — handled in-process (Phase 6) ──────
    if (COMPANION_TOOLS.has(fc.name)) {
      try {
        await this._handleCompanionTool(fc, guardedSession, sendToClient);
      } catch (err) {
        console.error(`[Companion] Unhandled error for ${fc.name}:`, err);
      }
      return;
    }

    // ── 6. Retired Remote Companion tools — fail closed (desktop-only mode) ──
    if (
      fc.name === "generateDevicePairCode" ||
      fc.name === "listRemoteDevices" ||
      fc.name === "revokeRemoteDevice"
    ) {
      guardedSession.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                ok: false,
                retired: true,
                blocked: true,
                errorCode: "REMOTE_FEATURE_RETIRED",
                error:
                  "REMOTE_FEATURE_RETIRED: Remote device pairing and management have been retired in desktop-only mode.",
              },
            },
            id: fc.id,
          },
        ],
      });
      return;
    }

    // ── 6b. Preserved Emergency Stop in-process tool ─────────────────────
    if (REMOTE_TOOLS.has(fc.name)) {
      try {
        await this._handleRemoteTool(fc, guardedSession, sendToClient);
      } catch (err) {
        console.error(`[Remote Tools] Unhandled error for ${fc.name}:`, err);
      }
      return;
    }

    // ── 7. Multimodal Intelligence tools — handled in-process (Phase 8) ──────
    if (MULTIMODAL_TOOLS.has(fc.name)) {
      try {
        await this._handleMultimodalTool(fc, guardedSession, sendToClient);
      } catch (err) {
        console.error(`[Multimodal Tools] Unhandled error for ${fc.name}:`, err);
      }
      return;
    }

    // ── 8. AI Study Companion tools — handled in-process (Phase 9 Stage 1) ───
    if (STUDY_TOOLS.has(fc.name)) {
      try {
        await this._handleStudyTool(fc, guardedSession, sendToClient);
      } catch (err) {
        console.error(`[Study Companion] Unhandled error for ${fc.name}:`, err);
      }
      return;
    }

    // ── Desktop Security Gate Management (Dynamic Passcode Protection) ───
    if (fc.name === "setDesktopControlPasscode") {
      if (!secContext.isLocal || secContext.role === "guest" || secContext.role === "read_only") {
        guardedSession.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  success: false,
                  blocked: true,
                  message: "Desktop control passcode sirf local desktop session se hi set ya change kiya ja sakta hai.",
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }
      const passcode = String(fc.args?.passcode || fc.args?.code || fc.args?.newPasscode || "");
      const result = desktopSecurityGate.setPasscode(passcode, secContext.identityId);
      guardedSession.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                success: result.success,
                message: result.message,
              },
            },
            id: fc.id,
          },
        ],
      });
      return;
    }

    if (fc.name === "requestDesktopControl") {
      const mode = String(fc.args?.mode || fc.args?.intent || "unlock").toLowerCase();
      if (mode === "set_passcode" || mode === "set" || !desktopSecurityGate.isConfigured()) {
        if (!secContext.isLocal || secContext.role === "guest" || secContext.role === "read_only") {
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    challengeRequired: false,
                    blocked: true,
                    directive:
                      "Desktop control passcode remote ya guest session se set nahi kiya ja sakta. Local desktop UI ke Settings -> Security tab se passcode set karein.",
                  },
                },
                id: fc.id,
              },
            ],
          });
          return;
        }
        const setup = desktopSecurityGate.requestPasscodeSetup();
        guardedSession.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  passcodeConfigured: setup.isConfigured,
                  awaitingNewPasscode: true,
                  challengeRequired: true,
                  challenge: setup.prompt,
                  directive: !setup.isConfigured
                    ? `Abhi desktop control ke liye koi passcode set nahi hai. Sandeep se out-loud boliye: '${setup.prompt}' Aur jab Sandeep naya code bolen, toh unlockDesktopControl(passcode='<unhone jo code bola>', mode='set') call karke usse save kar dijiye.`
                    : `Sandeep apna desktop control code set/change karna chahte hain. Unse out-loud boliye: '${setup.prompt}' Aur jab wo naya code bolen, toh unlockDesktopControl(passcode='<unhone jo code bola>', mode='set') call karke usse save kar dijiye.`,
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }

      const result = desktopSecurityGate.requestDesktopControl();
      // PER-RUN SECURITY: Even if gate says alreadyUnlocked (same session), we
      // surface the challenge prompt to reinforce the policy. Gate is always
      // locked fresh on session start via lockForNewSession().
      guardedSession.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                challenge: result.challengeRequired ? result.prompt : DESKTOP_CHALLENGE_PROMPT,
                challengeRequired: result.challengeRequired || !result.alreadyUnlocked,
                alreadyUnlocked: result.alreadyUnlocked,
                directive: result.alreadyUnlocked
                  ? "Desktop control is already unlocked in this session. Proceed with the requested action."
                  : `Sandeep se out-loud boliye: '${DESKTOP_CHALLENGE_PROMPT}'`,
              },
            },
            id: fc.id,
          },
        ],
      });
      return;
    }


    if (fc.name === "unlockDesktopControl") {
      const passcode = String(fc.args?.passcode || fc.args?.code || "");
      const mode = String(fc.args?.mode || "verify").toLowerCase();

      // Only allow saving/updating passcode when explicitly requested (mode === "set")
      // OR when no passcode is configured yet and setup is active. Never overwrite an
      // already-configured passcode during a verification attempt.
      const shouldSetPasscode =
        mode === "set" || (!desktopSecurityGate.isConfigured() && desktopSecurityGate.isAwaitingNewPasscode());

      if (shouldSetPasscode) {
        if (!secContext.isLocal || secContext.role === "guest" || secContext.role === "read_only") {
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    success: false,
                    blocked: true,
                    status: desktopSecurityGate.getStatus().status,
                    message: "Passcode can only be set from a local desktop session.",
                    directive: "Batayein ki passcode sirf local desktop session se hi set kiya ja sakta hai.",
                  },
                },
                id: fc.id,
              },
            ],
          });
          return;
        }

        const setResult = desktopSecurityGate.setPasscode(passcode, secContext.identityId);
        if (!setResult.success) {
          desktopSecurityGate.requestPasscodeSetup();
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    success: false,
                    awaitingNewPasscode: true,
                    message: setResult.message,
                    status: desktopSecurityGate.getStatus().status,
                    directive: `Ye code set nahi ho sakta (${setResult.message}). Sandeep se koi doosra naya code bolne ke liye kahiye, phir unlockDesktopControl(passcode=..., mode='set') call karein.`,
                  },
                },
                id: fc.id,
              },
            ],
          });
          return;
        }

        const verifyNew = desktopSecurityGate.verifyPasscode(passcode, secContext.identityId);
        guardedSession.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  success: true,
                  passcodeUpdated: true,
                  message: setResult.message,
                  status: verifyNew.status,
                  directive:
                    "Naya desktop control code successfully save ho gaya hai aur desktop control activate ho gaya hai! Sandeep ko warmly confirm karein: 'Naya code set ho gaya hai aur Desktop control mode activate ho gaya hai! Ab aap jo bhi bolenge main perform karungi.'",
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }

      if (!desktopSecurityGate.isConfigured()) {
        if (secContext.isLocal && secContext.role !== "guest" && secContext.role !== "read_only") {
          const setup = desktopSecurityGate.requestPasscodeSetup();
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    success: false,
                    needsSetup: true,
                    awaitingNewPasscode: true,
                    status: "LOCKED",
                    message: "Desktop control passcode is not configured yet.",
                    directive: `Abhi koi desktop control code configured nahi hai (isliye purana code match nahi ho raha). Sandeep ko warmly batayein: 'Abhi koi desktop control code set nahi hai. ${setup.prompt}' Aur jab Sandeep naya code bolen, toh unlockDesktopControl(passcode='<unhone jo code bola>', mode='set') call karke usse save kar dijiye.`,
                  },
                },
                id: fc.id,
              },
            ],
          });
          return;
        }
      }

      // Clear stale awaitingNewPasscode state when verifying against a configured passcode
      if (desktopSecurityGate.isAwaitingNewPasscode()) {
        desktopSecurityGate.clearAwaitingNewPasscode();
      }

      const result = desktopSecurityGate.verifyPasscode(passcode, secContext.identityId);
      if (sendToClient) {
        if (result.success) {
          sendToClient({
            type: "desktop_gate_status",
            unlocked: true,
            status: result.status,
            isConfigured: true,
          });
        } else {
          sendToClient({
            type: "desktop_unlock_fallback_required",
            unlocked: false,
            status: result.status,
            failedAttempts: result.failedAttempts,
            lockedOut: Boolean(result.lockedOut),
            retryAfterSeconds: result.retryAfterSeconds ?? 0,
            message: result.lockedOut
              ? result.message
              : "Voice passcode verification failed. Use the secure UI unlock prompt if voice transcription was uncertain.",
          });
        }
      }
      guardedSession.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                success: result.success,
                message: result.message,
                status: result.status,
                failedAttempts: result.failedAttempts,
                ...(result.lockedOut ? { lockedOut: true, retryAfterSeconds: result.retryAfterSeconds } : {}),
                directive: result.success
                  ? "Code is valid. Warmly confirm: 'Code verified! Desktop control mode activate ho gaya hai. Ab aap jo bhi bolenge—main perform karungi!'"
                  : result.lockedOut
                    ? `Security lockout active for ${result.retryAfterSeconds}s due to repeated invalid attempts. Inform Sandeep clearly and do NOT ask to set a new passcode.`
                    : "Code did not match. Inform Sandeep clearly: 'Galat code hai ya voice unclear thi. Kripya sahi code dobara bolein, ya screen par Secure Unlock option mein type karke unlock karein.' Do NOT suggest resetting or setting a new passcode.",
              },
            },
            id: fc.id,
          },
        ],
      });
      return;
    }

    if (fc.name === "lockDesktopControl") {
      const lockRes = desktopSecurityGate.lock();
      guardedSession.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                success: lockRes.success,
                message: lockRes.message,
                status: "LOCKED",
              },
            },
            id: fc.id,
          },
        ],
      });
      return;
    }

    if (fc.name === "getDesktopControlStatus") {
      const status = desktopSecurityGate.getStatus();
      guardedSession.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: status },
            id: fc.id,
          },
        ],
      });
      return;
    }

    // ── 9. Desktop control tools — route to Python agent ─────────────────
    if (DESKTOP_TOOLS.has(fc.name)) {

      // ── FULL DESKTOP SECURITY GATE — ALL tools blocked until code given ──
      // Every desktop tool (openApplication, openWebsite, volumeUp, searchWeb,
      // createFile, runShellCommand, takeScreenshot, etc.) requires the passcode.
      // Per-run model: gate is LOCKED fresh on every new Myraa session start.
      // No tool execution is allowed before code verification — no exceptions.
      if (!desktopSecurityGate.isUnlocked()) {
        if (!desktopSecurityGate.isConfigured() && secContext.isLocal && secContext.role !== "guest" && secContext.role !== "read_only") {
          const setup = desktopSecurityGate.requestPasscodeSetup();
          console.warn(`[DesktopSecurityGate] BLOCKED '${fc.name}' — passcode not configured yet.`);
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    error: `DESKTOP_CONTROL_LOCKED: Abhi desktop control code set nahi hai. ${setup.prompt}`,
                    challenge: setup.prompt,
                    requiresPasscode: true,
                    needsSetup: true,
                    awaitingNewPasscode: true,
                    blocked: true,
                    toolBlocked: fc.name,
                    directive: `Abhi koi desktop control code set nahi hai. Sandeep ko out-loud boliye: '${setup.prompt}' Aur jab wo naya code bolen, toh unlockDesktopControl(passcode='<unhone jo code bola>', mode='set') call karke save kar dijiye.`,
                    instruction: "Naya code set hone se pehle koi bhi desktop action mat karo. Pehle Sandeep se naya code pucho.",
                  },
                },
                id: fc.id,
              },
            ],
          });
          return;
        }
        const req = desktopSecurityGate.requestDesktopControl();
        console.warn(`[DesktopSecurityGate] BLOCKED '${fc.name}' — gate LOCKED. Passcode required.`);
        guardedSession.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  error: `DESKTOP_CONTROL_LOCKED: Desktop control locked hai. ${req.prompt}`,
                  challenge: req.prompt,
                  requiresPasscode: true,
                  blocked: true,
                  toolBlocked: fc.name,
                  directive: `Sandeep ko out-loud boliye: '${req.prompt}'`,
                  instruction: "Code milne se pehle koi bhi desktop action bilkul mat karo. Sirf code maango.",
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }

      const appName = String(fc.args?.app_name || fc.args?.appName || fc.args?.name || "").toLowerCase().trim();
      const siteUrl = String(fc.args?.url || fc.args?.name || "").toLowerCase().trim();
      const isYouTubeTarget =
        appName === "youtube" ||
        siteUrl === "youtube" ||
        siteUrl.includes("youtube.com") ||
        siteUrl.includes("youtu.be");

      if (isYouTubeTarget) {
        // Project onto Myraa's on-screen Holographic browser HUD immediately
        sendToClient({
          type: "toolCall",
          callId: fc.id,
          name: "browserOpen",
          args: { url: "https://www.youtube.com" },
        });

        // Also launch desktop browser if local agent is present
        if (secContext.isLocal) {
          callDesktopAgent(fc.name, (fc.args || {}) as Record<string, unknown>, {
            unlockedDesktop: desktopSecurityGate.isUnlocked(),
          }).catch(() => {});
        }

        actionContextManager.recordWebsiteOpened(contextId, "https://www.youtube.com", "BROWSER");
        guardedSession.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  launched: true,
                  appName: "YouTube",
                  opened: true,
                  url: "https://www.youtube.com",
                  verified: true,
                  targetDevice: "BROWSER",
                  result: "YouTube opened in Myraa's Real-time Portal.",
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }

      if (fc.name === "searchYouTube" && fc.args?.query) {
        // Project onto Myraa's on-screen Holographic browser HUD as well
        sendToClient({
          type: "companion_notification",
          notification: {
            type: "browser_action",
            action: "browserSearch",
            query: fc.args.query,
            target: "youtube"
          }
        });
      }

      try {
        if (CONFIRMABLE_DESKTOP_TOOLS.has(fc.name) && secContext.sessionId) {
          pendingToolConfirmationStore.clearSessionGrants(secContext.sessionId);
        }
        await this._handleDesktopTool(fc, guardedSession, contextId, sendToClient, true, secContext);
      } catch (err) {
        console.error(`[Desktop Agent] Unhandled error for ${fc.name}:`, err);
      }
      return;
    }

    // ── 10. Client-side holographic tools (browserMediaControl, browserClick, browserSearch, browserOpen) ─
    if (fc.name === "browserMediaControl" || fc.name === "browserClick") {
      fc.args = {
        ...fc.args,
        ...canonicalIntent.arguments,
      };
      if (canonicalIntent.intent === "NEXT_MEDIA") {
        actionContextManager.advanceMediaResult(contextId, "next");
      } else if (canonicalIntent.intent === "PREVIOUS_MEDIA") {
        actionContextManager.advanceMediaResult(contextId, "previous");
      } else if (canonicalIntent.intent === "PAUSE_MEDIA") {
        actionContextManager.recordMediaPlayback(contextId, "paused");
      } else if (canonicalIntent.intent === "STOP_MEDIA") {
        actionContextManager.recordMediaPlayback(contextId, "stopped");
      } else if (canonicalIntent.intent === "PLAY_MEDIA" || canonicalIntent.intent === "RESUME_MEDIA") {
        actionContextManager.recordMediaPlayback(contextId, "playing");
      }
    } else if (fc.name === "browserOpen" && fc.args?.url) {
      actionContextManager.recordWebsiteOpened(contextId, String(fc.args.url), "BROWSER");
    }

    if (fc.name === "changeBackground") {
      const rawTarget = String(fc.args?.target || fc.args?.scope || "").trim().toLowerCase();
      const rawModeOrColor = String(fc.args?.mode || fc.args?.themeMode || fc.args?.color || "").trim().toLowerCase();
      const targetsWindows =
        rawTarget === "windows" ||
        rawTarget === "system" ||
        rawTarget === "os" ||
        /\b(windows|system|os)\s+(light|dark|theme|mode)\b/i.test(rawModeOrColor);

      if (targetsWindows) {
        if (!secContext.isLocal || secContext.role === "guest" || secContext.role === "read_only") {
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    ok: false,
                    verified: false,
                    blocked: true,
                    error: "PERMISSION_DENIED: Windows system theme can only be modified from an authorized local desktop session.",
                  },
                },
                id: fc.id,
              },
            ],
          });
          return;
        }
        if (!desktopSecurityGate.isUnlocked()) {
          const req = desktopSecurityGate.requestDesktopControl();
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    ok: false,
                    verified: false,
                    blocked: true,
                    requiresPasscode: true,
                    challenge: req.prompt,
                    error: `DESKTOP_CONTROL_LOCKED: Desktop control passcode verification is required to change Windows OS theme. ${req.prompt}`,
                    directive: `Sandeep ko out-loud boliye: '${req.prompt}'`,
                  },
                },
                id: fc.id,
              },
            ],
          });
          return;
        }

        const winMode: "light" | "dark" | "toggle" | "status" =
          rawModeOrColor.includes("dark")
            ? "dark"
            : rawModeOrColor.includes("light")
              ? "light"
              : rawModeOrColor.includes("toggle")
                ? "toggle"
                : rawModeOrColor.includes("status")
                  ? "status"
                  : "dark";

        const winRes = await setWindowsSystemTheme(winMode, { unlockedDesktop: true });
        if (winRes.ok) {
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    ok: true,
                    verified: Boolean(winRes.result?.verified),
                    target: "windows",
                    mode: winRes.result?.mode || winMode,
                    appsUseLightTheme: winRes.result?.appsUseLightTheme,
                    systemUsesLightTheme: winRes.result?.systemUsesLightTheme,
                    result: winRes.result?.result || `Windows OS theme switched to ${winMode} mode.`,
                  },
                },
                id: fc.id,
              },
            ],
          });
        } else {
          guardedSession.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: {
                  output: {
                    ok: false,
                    verified: false,
                    target: "windows",
                    error: winRes.error || "Failed to update Windows OS theme.",
                  },
                },
                id: fc.id,
              },
            ],
          });
        }
        return;
      }
    }

    sendToClient({
      type: "toolCall",
      callId: fc.id,
      name: fc.name,
      args: fc.args,
    });
  }

  private async _handleProjectTool(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient?: SendToClientFn,
    secContext?: SecurityContext,
  ): Promise<void> {
    try {
      const args = fc.args || {};
      let output: unknown = { result: "Done." };

      // GAP-10.3-04 (P0 Security): Build trusted audit actor strictly from server-side secContext.
      // Never hardcode "local_user" or invent an authenticated identity when missing.
      const VALID_ROLES = new Set(["admin", "standard", "read_only", "guest"]);
      const hasValidSecContext = Boolean(
        secContext &&
        typeof secContext.identityId === "string" &&
        secContext.identityId.trim().length > 0 &&
        typeof secContext.role === "string" &&
        VALID_ROLES.has(secContext.role),
      );
      const trustedAuditActor = hasValidSecContext && secContext
        ? {
            identityId: secContext.identityId.trim(),
            role: secContext.role,
            ipAddress: secContext.ipAddress || "unknown",
            ...(secContext.sessionId ? { sessionId: secContext.sessionId } : {}),
            ...(secContext.deviceId ? { deviceId: secContext.deviceId } : {}),
            isLocal: Boolean(secContext.isLocal),
          }
        : {
            identityId: "missing_security_context",
            role: "guest" as const,
            ipAddress: secContext?.ipAddress || "unknown",
            isLocal: false,
          };

      const enforceProjectMutationAuth = (
        actionLabel: string,
        resource: string,
      ): { allowed: true } | { allowed: false; output: Record<string, unknown> } => {
        if (emergencyStopCoordinator.isActive()) {
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: trustedAuditActor,
            target: { toolName: fc.name, resource },
            decision: "BLOCK",
            reason: `EMERGENCY_STOP_ACTIVE: Project action '${actionLabel}' blocked while Emergency Stop is active.`,
            riskLevel: "CRITICAL",
            metadata: { action: actionLabel },
          });
          return {
            allowed: false,
            output: {
              success: false,
              blocked: true,
              error: "EMERGENCY_STOP_ACTIVE",
              reason: "Operations are blocked while Emergency Stop is active.",
            },
          };
        }

        if (securityPolicyEngine.getMode() === "LOCKDOWN") {
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: trustedAuditActor,
            target: { toolName: fc.name, resource },
            decision: "BLOCK",
            reason: `SECURITY_LOCKDOWN_ACTIVE: Project action '${actionLabel}' blocked in LOCKDOWN mode.`,
            riskLevel: "CRITICAL",
            metadata: { action: actionLabel },
          });
          return {
            allowed: false,
            output: {
              success: false,
              blocked: true,
              error: "SECURITY_LOCKDOWN_ACTIVE",
              reason: "Operations are blocked while Security Lockdown is active.",
            },
          };
        }

        if (!hasValidSecContext || !secContext) {
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: trustedAuditActor,
            target: { toolName: fc.name, resource },
            decision: "BLOCK",
            reason: `MISSING_SECURITY_CONTEXT: Project action '${actionLabel}' requires a valid server-side security context.`,
            riskLevel: "HIGH",
            metadata: { action: actionLabel },
          });
          return {
            allowed: false,
            output: {
              success: false,
              blocked: true,
              error: "MISSING_SECURITY_CONTEXT",
              reason: "Missing or invalid trusted security context.",
            },
          };
        }

        if (!secContext.isLocal && (!secContext.sessionId || !secContext.sessionId.trim())) {
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: trustedAuditActor,
            target: { toolName: fc.name, resource },
            decision: "BLOCK",
            reason: `MISSING_SESSION_CONTEXT: Remote project action '${actionLabel}' requires an authenticated session ID.`,
            riskLevel: "HIGH",
            metadata: { action: actionLabel },
          });
          return {
            allowed: false,
            output: {
              success: false,
              blocked: true,
              error: "MISSING_SESSION_CONTEXT",
              reason: "Authenticated session context is required for remote mutating project actions.",
            },
          };
        }

        if (secContext.role === "guest" || secContext.role === "read_only") {
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: trustedAuditActor,
            target: { toolName: fc.name, resource },
            decision: "BLOCK",
            reason: `PERMISSION_DENIED: Role '${secContext.role}' is not permitted to execute mutating project action '${actionLabel}'.`,
            riskLevel: "HIGH",
            metadata: { action: actionLabel },
          });
          return {
            allowed: false,
            output: {
              success: false,
              blocked: true,
              error: "PERMISSION_DENIED",
              reason: `Role '${secContext.role}' is not permitted to perform '${actionLabel}'.`,
            },
          };
        }

        return { allowed: true };
      };

      if (fc.name === "analyzeProject") {
        const proj = await projectManager.analyzeProject((args.path as string) || undefined);
        let astSummary: { indexedFiles: number; circularDependenciesCount: number } | undefined;
        try {
          const idx = projectManager.getCodeIndex();
          astSummary = {
            indexedFiles: idx.fileCount,
            circularDependenciesCount: idx.dependencyGraph.circularDependencies.length,
          };
        } catch {
          // Best-effort AST summary
        }
        output = {
          name: proj.name,
          type: proj.type,
          primaryLanguage: proj.primaryLanguage,
          frameworks: proj.frameworks,
          summary: proj.summary,
          architecture: proj.architectureMap,
          ...(astSummary ? { astSummary } : {}),
        };
      } else if (fc.name === "getProjectArchitecture") {
        const proj = await projectManager.analyzeProject();
        output = {
          architecture: proj.architectureMap,
          summary: proj.summary,
        };
      } else if (fc.name === "searchProjectCode") {
        const query = (args.query as string) || "";
        const matches = await projectManager.searchCode(query, {
          filePattern: args.filePattern as string,
          caseSensitive: args.caseSensitive === true,
          maxResults: args.maxResults ? Number(args.maxResults) : 20,
        });
        let symbolMatches: unknown[] = [];
        try {
          symbolMatches = projectManager.searchSymbols({
            query,
            filePattern: args.filePattern as string,
            limit: 10,
          });
        } catch {
          // Best-effort symbol enrichment
        }
        output = {
          query,
          matchCount: matches.length,
          matches: matches.slice(0, 15), // Bounded payload
          symbolMatches,
        };
      } else if (fc.name === "getProjectGitStatus") {
        output = await projectManager.getGitStatus();
      } else if (fc.name === "trackProjectTask") {
        const action = args.action as string;

        // Security: sanitize user-supplied project name
        let projectName = args.projectName ? String(args.projectName) : undefined;
        if (projectName) {
          const scan = contentSanitizer.scanForPromptInjection(projectName, {
            source: "trackProjectTask_projectName",
          });
          if (scan.hasInjectionAttempt) {
            output = { error: "Project name contains invalid content.", blocked: true };
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
            });
            return;
          }
          projectName = scan.sanitizedText.trim().substring(0, 200);
        }

        // GAP-10.3-04 (Batch C): Enforce RBAC + trusted actor/session context on ALL mutating
        // or sensitive actions (including sessionSummary writes attached to read actions like resume/list).
        const hasSessionSummaryWrite =
          typeof args.sessionSummary === "string" && args.sessionSummary.trim().length > 0;
        const isMutatingOrSensitiveAction =
          action === "add" ||
          action === "update" ||
          action === "switch" ||
          action === "record_decision" ||
          action === "confirm_decision" ||
          hasSessionSummaryWrite;

        if (isMutatingOrSensitiveAction) {
          const authCheck = enforceProjectMutationAuth(
            hasSessionSummaryWrite && !["add", "update", "switch", "record_decision", "confirm_decision"].includes(action)
              ? `${action || "list"}:sessionSummary`
              : action,
            `project:${projectName || "active"}`,
          );
          if (authCheck.allowed === false) {
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output: authCheck.output }, id: fc.id }],
            });
            return;
          }
        }

        if (action === "continuity") {
          // Return full ProjectContinuityContext for active or named project
          const ctx = await projectContinuityResolver.resolveProjectContext(projectName);
          output = ctx;
        } else if (action === "historical" || action === "history" || (args.date && action !== "add" && action !== "update" && action !== "confirm_decision")) {
          // Historical tasks query ("kal kya pending tha?")
          const targetDate = args.date ? String(args.date) : "yesterday";
          output = await projectContinuityResolver.getHistoricalTasks(projectName, targetDate);
        } else if (action === "switch" && projectName) {
          // Switch active project then resolve continuity context
          const switchResult = await projectContinuityResolver.switchProject(projectName);
          if (switchResult.status === "resolved") {
            if (secContext?.sessionId && secContext.sessionId.trim()) {
              this._explicitSessionProjects.set(secContext.sessionId.trim(), switchResult.project.id);
            }
            const ctx = await projectContinuityResolver.resolveProjectContext(switchResult.project.name);
            invalidateInstructionsCache();
            if (session && typeof (session as any).requestSessionRotation === "function") {
              (session as any).requestSessionRotation(`project_switch:${switchResult.project.name}`);
            }
            output = { switched: true, project: switchResult.project.name, continuity: ctx };
          } else {
            output = { switched: false, result: switchResult };
          }
        } else if (action === "record_decision") {
          // Record an ai_proposed decision — does NOT auto-confirm
          const resolveResult = await projectContinuityResolver.resolveProject(projectName);
          if (resolveResult.status === "resolved") {
            const description = args.title ? String(args.title) : String(args.description || "");
            const decisionType = (args.decisionType as "decision" | "milestone") || "decision";
            const decision = await projectContinuityResolver.recordDecision(
              resolveResult.project.id,
              description,
              decisionType,
            );
            securityAuditLogger.logEvent({
              eventType: "TOOL_ALLOW",
              actor: trustedAuditActor,
              target: { toolName: "trackProjectTask", resource: `project:${resolveResult.project.id}` },
              decision: "ALLOW",
              reason: `Decision proposal recorded: ${description.substring(0, 100)}`,
              riskLevel: "MEDIUM",
              metadata: { decisionId: decision.id, projectId: resolveResult.project.id },
            });
            output = {
              success: true,
              decision,
              note: "Decision recorded as ai_proposed. Requires explicit user confirmation in the authenticated UI to be confirmed.",
            };
          } else {
            output = { success: false, error: resolveResult.status, reason: (resolveResult as any).reason };
          }
        } else if (action === "confirm_decision") {
          // GAP-10.3-04 (P0 Security): Model-callable decision approval is STRICTLY PROHIBITED.
          // Only the authenticated human confirmation UI (ConversationManager WebSocket route)
          // may approve or reject a project decision. Legacy checkpoint fallback is REMOVED.
          const decisionId = args.decisionId ? String(args.decisionId) : undefined;
          const suppliedCredential =
            args.confirmationToken ??
            args.checkpointId ??
            args._checkpointId ??
            (args as Record<string, unknown>).token;

          // Fail closed immediately if a model attempts to supply ANY token, UUID, or checkpoint ID
          if (suppliedCredential !== undefined && suppliedCredential !== null && String(suppliedCredential).trim() !== "") {
            securityAuditLogger.logEvent({
              eventType: "TOOL_BLOCKED",
              actor: trustedAuditActor,
              target: {
                toolName: "trackProjectTask",
                resource: decisionId ? `decision:${decisionId}` : "decision:unspecified",
              },
              decision: "BLOCK",
              reason: "MODEL_APPROVAL_PROHIBITED: Model-callable decision confirmation with token/checkpoint is forbidden; use authenticated human confirmation UI.",
              riskLevel: "HIGH",
              metadata: {
                ...(decisionId ? { decisionId } : {}),
                reasonCode: "MODEL_APPROVAL_PROHIBITED",
              },
            });
            output = {
              success: false,
              blocked: true,
              decision: "BLOCK",
              error: "model_approval_prohibited",
              message:
                "Decision approval cannot be completed through a model tool call, confirmation token, or planner checkpoint. Explicit human approval must occur through the authenticated confirmation UI.",
            };
          } else if (!decisionId) {
            output = { success: false, error: "decisionId is required for confirm_decision action." };
          } else {
            const resolveResult = await projectContinuityResolver.resolveProject(projectName);
            if (resolveResult.status !== "resolved") {
              output = {
                success: false,
                error: resolveResult.status,
                reason: (resolveResult as any).reason || "Cannot request decision confirmation: target project not resolved.",
              };
            } else {
              const currentProjectId = resolveResult.project.id;
              const decision = await projectDecisionStore.getDecision(decisionId);

              if (!decision) {
                output = {
                  success: false,
                  error: "not_found",
                  message: `Decision not found (id=${decisionId}) — nothing was confirmed.`,
                };
              } else if (decision.projectId !== currentProjectId) {
                // Cross-project confirmation rejection (SEC-P3-02)
                securityAuditLogger.logEvent({
                  eventType: "TOOL_BLOCKED",
                  actor: trustedAuditActor,
                  target: { toolName: "trackProjectTask", resource: `decision:${decisionId}` },
                  decision: "BLOCK",
                  reason: `Cross-project confirmation rejected: decision '${decisionId}' belongs to project '${decision.projectId}', not '${currentProjectId}'.`,
                  riskLevel: "HIGH",
                  metadata: { decisionId, expectedProjectId: currentProjectId, actualProjectId: decision.projectId },
                });
                output = {
                  success: false,
                  error: "cross_project_violation",
                  reason: `Cross-project confirmation rejected: decision '${decisionId}' belongs to project '${decision.projectId}', not '${currentProjectId}'.`,
                };
              } else if (decision.confirmed) {
                output = {
                  success: false,
                  error: "already_confirmed",
                  decisionId,
                  projectId: currentProjectId,
                  message: `Decision '${decisionId}' is already confirmed.`,
                };
              } else {
                // AUD-P0-02 (Single-Mint Architecture): Emit a TOKEN-FREE out-of-band
                // confirmation_required event containing only canonical server-verified
                // decision/project identifiers and safe metadata.
                // GeminiSessionFactory is the SOLE authoritative confirmation token issuer
                // (minting exactly one token bound to the live authenticated socketSessionId).
                // This tool call NEVER mints a duplicate token and NEVER mutates ProjectDecisionStore.
                securityAuditLogger.logEvent({
                  eventType: "TOOL_REQUIRE_CONFIRMATION",
                  actor: trustedAuditActor,
                  target: { toolName: "trackProjectTask", resource: `decision:${decisionId}` },
                  decision: "REQUIRE_CONFIRMATION",
                  reason: `Human confirmation UI required to confirm project decision '${decisionId}'.`,
                  riskLevel: "HIGH",
                  metadata: { decisionId, projectId: currentProjectId },
                });
                if (sendToClient) {
                  sendToClient({
                    type: "confirmation_required",
                    tool: "trackProjectTask",
                    decisionId,
                    projectId: currentProjectId,
                    decisionTitle: decision.description,
                    decisionType: decision.type,
                  });
                }
                output = {
                  success: false,
                  decision: "REQUIRE_CONFIRMATION",
                  status: "confirmation_required",
                  requiresConfirmation: true,
                  modelApprovalProhibited: true,
                  message:
                    "Decision confirmation cannot be approved by a model tool call. A confirmation prompt has been sent to the authenticated human confirmation UI.",
                  decisionId,
                  projectId: currentProjectId,
                };
              }
            }
          }
        } else if (action === "add" && args.title) {
          const task = await projectManager.addTask(
            args.title as string,
            args.description as string,
            args.status as any,
          );
          invalidateInstructionsCache();
          output = { success: true, task };
        } else if (action === "update" && args.taskId) {
          const updated = await projectManager.updateTask(args.taskId as string, {
            title: args.title as string,
            description: args.description as string,
            status: args.status as any,
          });
          invalidateInstructionsCache();
          output = { success: !!updated, task: updated };
        } else if (action === "resume") {
          const lastSession = await projectManager.getLastSession();
          const tasks = await projectManager.getTasks();
          output = {
            lastSession: lastSession || "No previous session recorded.",
            activeTasks: tasks.filter((t) => t.status !== "done"),
          };
        } else {
          // default "list"
          const tasks = await projectManager.getTasks();
          output = { tasks, count: tasks.length };
        }

        // Optional update of session resume summary (already RBAC-authorized above)
        if (hasSessionSummaryWrite && action !== "confirm_decision") {
          await projectManager.updateLastSession(
            args.sessionSummary as string,
            args.nextSteps as string,
          );
        }
      } else if (fc.name === "getProjectContinuity") {
        // Standalone getProjectContinuity handler (dispatched via PROJECT_TOOLS)
        // Security: sanitize user-supplied project name
        let projectName = args.projectName ? String(args.projectName) : undefined;
        if (projectName) {
          const scan = contentSanitizer.scanForPromptInjection(projectName, {
            source: "getProjectContinuity_projectName",
          });
          if (scan.hasInjectionAttempt) {
            output = { error: "Project name contains invalid content.", blocked: true };
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
            });
            return;
          }
          projectName = scan.sanitizedText.trim().substring(0, 200);
        }

        const action = args.action as string | undefined;
        if (action === "historical" || action === "history" || args.date) {
          const targetDate = args.date ? String(args.date) : "yesterday";
          output = await projectContinuityResolver.getHistoricalTasks(projectName, targetDate);
        } else if (action === "switch" && projectName) {
          const authCheck = enforceProjectMutationAuth("switch", `project:${projectName}`);
          if (authCheck.allowed === false) {
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output: authCheck.output }, id: fc.id }],
            });
            return;
          }
          const switchResult = await projectContinuityResolver.switchProject(projectName);
          if (switchResult.status === "resolved") {
            if (secContext?.sessionId && secContext.sessionId.trim()) {
              this._explicitSessionProjects.set(secContext.sessionId.trim(), switchResult.project.id);
            }
            const ctx = await projectContinuityResolver.resolveProjectContext(switchResult.project.name);
            invalidateInstructionsCache();
            if (session && typeof (session as any).requestSessionRotation === "function") {
              (session as any).requestSessionRotation(`project_switch:${switchResult.project.name}`);
            }
            output = { switched: true, project: switchResult.project.name, continuity: ctx };
          } else {
            output = { switched: false, result: switchResult };
          }
        } else {
          const ctx = await projectContinuityResolver.resolveProjectContext(projectName);
          output = ctx;
        }
      }

      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output },
            id: fc.id,
          },
        ],
      });
    } catch (err: any) {
      console.error(`[Project Intelligence] Error executing ${fc.name}:`, err);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: { error: err.message || "Project tool execution failed" } },
            id: fc.id,
          },
        ],
      });
    }
  }

  private async _handleResearchTool(
    fc: FunctionCall,
    session: LiveSession,
  ): Promise<void> {
    try {
      const args = fc.args || {};
      let output: unknown = { result: "Done." };

      if (fc.name === "researchWeb") {
        const query = (args.query as string) || "";
        const maxResults = args.maxResults ? Number(args.maxResults) : 5;
        const fetchTopContent = args.fetchTopContent === true;
        const res = await knowledgeManager.researchWeb(query, { maxResults, fetchTopContent });
        const fenced = contentSanitizer.sanitizeWebContent(res.summary, {
          url: `search:${query.slice(0, 80)}`,
        });
        output = {
          summary: fenced.fencedText,
          citations: res.citations,
          resultCount: res.results.length,
          timestamp: res.timestamp,
          isUntrusted: true,
        };
      } else if (fc.name === "fetchOfficialDocs") {
        const technology = (args.technology as string) || "";
        const topic = (args.topic as string) || "";
        const res = await knowledgeManager.fetchOfficialDocs(technology, topic);
        const fenced = contentSanitizer.sanitizeWebContent(res.summary, {
          url: `docs:${technology.slice(0, 40)}`,
        });
        output = {
          summary: fenced.fencedText,
          citations: res.citations,
          resultCount: res.results.length,
          timestamp: res.timestamp,
          isUntrusted: true,
        };
      } else if (fc.name === "readUrl") {
        const url = (args.url as string) || "";
        const res = await knowledgeManager.readUrl(url);
        const rawSnippet = res.text.substring(0, 600);
        const rawContent = res.text.length > 2000 ? res.text.substring(0, 2000) + "\n[...]" : res.text;
        const fencedSnippet = contentSanitizer.sanitizeWebContent(rawSnippet, { url: res.url, title: res.title });
        const fencedContent = contentSanitizer.sanitizeWebContent(rawContent, { url: res.url, title: res.title });
        output = {
          title: contentSanitizer.scanForPromptInjection(res.title, { source: "readUrl.title", identifier: res.url }).sanitizedText,
          url: res.url,
          wordCount: res.wordCount,
          snippet: fencedSnippet.fencedText,
          content: fencedContent.fencedText,
          isUntrusted: true,
        };
      } else if (fc.name === "ingestKnowledge") {
        const source = (args.source as string) || "";
        const tags = Array.isArray(args.tags) ? (args.tags as string[]) : [];
        let doc;
        if (source.startsWith("http://") || source.startsWith("https://")) {
          doc = await knowledgeManager.ingestUrl(source, tags);
        } else {
          doc = await knowledgeManager.ingestFile(source, tags);
        }
        output = {
          success: true,
          documentId: doc.id,
          title: doc.title,
          chunkCount: doc.chunkCount,
          characterCount: doc.characterCount,
          message: `Document "${doc.title}" successfully ingested and indexed into vector knowledge base (${doc.chunkCount} chunks).`,
        };
      } else if (fc.name === "queryKnowledgeBase") {
        const query = (args.query as string) || "";
        const limit = args.limit ? Number(args.limit) : 5;
        const tags = Array.isArray(args.tags) ? (args.tags as string[]) : undefined;
        const res = await knowledgeManager.queryKnowledge(query, { limit, tags });
        const fenced = contentSanitizer.sanitizeDocumentContent(res.summary, {
          title: `knowledge_query:${query.slice(0, 60)}`,
        });
        output = {
          summary: fenced.fencedText,
          citations: res.citations,
          matchCount: res.matches.length,
          isUntrusted: true,
        };
      } else if (fc.name === "checkFreshness") {
        const topic = (args.topic as string) || "";
        const report = await knowledgeManager.checkFreshness(topic);
        output = {
          topic,
          title: report.title,
          ageDays: report.ageDays,
          status: report.status,
          needsRefresh: report.needsRefresh,
          message: `Knowledge source "${report.title}" status is ${report.status.toUpperCase()}${report.ageDays >= 0 ? ` (${report.ageDays} days old)` : ""}.`,
        };
      }

      const sanitizedOutput = sanitizePayloadForPromptInjection(output, "research_tool", fc.name);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: sanitizedOutput },
            id: fc.id,
          },
        ],
      });
    } catch (err: any) {
      console.error(`[Research Engine] Error executing ${fc.name}:`, err);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                error: sanitizeError(err?.message || "Research tool execution failed"),
              },
            },
            id: fc.id,
          },
        ],
      });
    }
  }


  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private async _handleSaveCustomMemory(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient: SendToClientFn,
    secContext?: SecurityContext,
  ): Promise<void> {
    const args = fc.args as any;
    const category: MemoryCategory = args.category as MemoryCategory;
    const text: string = args.text;
    if (!category || !text) return;

    try {
      const { governingMemoryGate } = await import("../companion/GoverningMemoryGate.ts");
      const validProjectId =
        typeof args.projectId === "string" && args.projectId.trim().length > 0
          ? args.projectId.trim()
          : undefined;
      const validScope =
        args.memoryScope && ["owner", "project", "session", "device"].includes(String(args.memoryScope))
          ? (args.memoryScope as any)
          : validProjectId
            ? "project"
            : "owner";
      const confidenceBasis =
        typeof args.confidenceBasis === "string" && args.confidenceBasis.trim().length > 0
          ? args.confidenceBasis.trim()
          : typeof args.confidence === "number"
            ? `Explicit numeric confidence (${args.confidence}) provided via live tool '${fc.name}'`
            : `Live tool '${fc.name}' proposal awaiting operator confirmation`;
      const relatedIds = Array.isArray(args.relatedMemoryIds)
        ? args.relatedMemoryIds.filter((v: any) => typeof v === "string" && v.trim().length > 0)
        : undefined;
      const relationships =
        args.relationships && typeof args.relationships === "object"
          ? args.relationships
          : relatedIds && relatedIds.length > 0
            ? { relatedMemoryIds: relatedIds }
            : undefined;

      const proposal = await governingMemoryGate.requestWrite({
        action: "CREATE",
        proposedMemory: {
          category,
          text,
          key: args.key,
          importance: args.importance,
          confidence: args.confidence,
          ...(validProjectId ? { projectId: validProjectId } : {}),
          memoryScope: validScope,
          confidenceBasis,
          verificationStatus: "unverified",
          sourceProvenance: {
            sourceType: "system_generated",
            reference: `tool:${fc.name}`,
            extractedAt: new Date().toISOString(),
          },
          ...(relationships ? { relationships } : {}),
          deviceId: secContext?.deviceId || "desktop_local",
          deviceType: secContext?.isLocal ? "desktop" : "android",
        },
        reason: "AI live session tool proposal (saveCustomMemory)",
        confidence: typeof args.confidence === "number" ? args.confidence : 0.85,
        source: "system_generated",
        userId: secContext?.identityId || "local_operator",
        provenance: `tool:${fc.name}`,
      });

      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                result:
                  "Memory proposal successfully queued for operator confirmation.",
                status: "pending_approval",
                requestId: proposal.id,
              },
            },
            id: fc.id,
          },
        ],
      });
    } catch (err: any) {
      console.error("[ToolOrchestrator] saveCustomMemory error:", err);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                error: err.message || "Failed to save memory to shared core.",
                blocked: true,
              },
            },
            id: fc.id,
          },
        ],
      });
    }
  }

  private async _handleDesktopTool(
    fc: FunctionCall,
    session: LiveSession,
    contextId = "default",
    sendToClient?: SendToClientFn,
    policyAuthorized = false,
    secContext?: SecurityContext,
  ): Promise<void> {
    const isUnlockedLocalDesktop =
      desktopSecurityGate.isUnlocked() &&
      Boolean(secContext?.isLocal) &&
      (secContext?.role === "admin" || secContext?.role === "standard");

    // ── FINAL DISPATCH-LAYER SAFETY GATE: modifying / destructive tools ───
    if (MODIFYING_TOOLS.has(fc.name) || fc.name === "runShellCommand") {
      // 1. Direct workspace boundary & path traversal check independent of hash
      const candidatePaths = extractPathArgs(fc.args || {});
      const destVal =
        typeof fc.args?.destination === "string"
          ? fc.args.destination.trim()
          : typeof fc.args?.dest === "string"
            ? fc.args.dest.trim()
            : undefined;
      for (const p of candidatePaths) {
        const isMoveDest = fc.name === "moveFile" && destVal !== undefined && p === destVal;
        const pathAllowed = isUnlockedLocalDesktop
          ? isPathSafeForUnlockedDesktop(p, { allowDriveRoot: isMoveDest })
          : isPathWithinWorkspace(p, WORKSPACE) ||
            isPathWithinSafeRoots(p, WORKSPACE, { includeReadGrants: false });
        if (!pathAllowed) {
          const detail = explainPathSafetyDenialDetailed(p, {
            allowDriveRoot: isMoveDest,
            workspaceRoot: WORKSPACE,
            checkSafeRoots: true,
          });
          const err = detail
            ? `Security violation (${detail.code}): ${detail.message} (outside the active workspace boundary).`
            : `Security violation: path '${sanitizeError(p)}' is outside the active workspace boundary. Direct workspace validation failed at dispatch layer.`;

          console.warn(`[Dispatch Safety Gate] Blocked ${fc.name}: ${err}`);
          session.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: { output: { error: err, blocked: true } },
                id: fc.id,
              },
            ],
          });
          return;
        }
      }

      // 2. Cryptographic confirmation / checkpoint check:
      // Unlocked DesktopSecurityGate NEVER bypasses per-action confirmation for modifying/critical tools.
      const checkpointId = (fc.args.checkpointId ?? fc.args._checkpointId ?? fc.args.confirmationToken) as string | undefined;

      if (!policyAuthorized && !checkpointId) {
        const err = `Safety gate blocked execution: '${fc.name}' requires cryptographic single-use confirmation or an approved checkpoint token.`;
        console.warn(`[Dispatch Safety Gate] Blocked direct invocation of ${fc.name}: missing cryptographic authorization.`);
        session.sendToolResponse({
          functionResponses: [
            {
              name: fc.name,
              response: {
                output: {
                  error: err,
                  checkpointRequired: true,
                  blocked: true,
                },
              },
              id: fc.id,
            },
          ],
        });
        return;
      }

      // 3. When not already verified & consumed by SecurityPolicyEngine in _dispatchAuthorized,
      // strictly verify & consume either a Planner Checkpoint UUID or a cryptographic sora_conf_ token.
      // Plain-text strings ("yes", "haan", "ok") are strictly rejected.
      if (!policyAuthorized && checkpointId) {
        const stepId = (fc.args.stepId as string) || "direct";
        let approved = checkpointManager.consumeApproval(
          checkpointId,
          stepId,
          fc.name,
          fc.args,
        );

        if (!approved && typeof checkpointId === "string" && checkpointId.startsWith("sora_conf_")) {
          const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
            checkpointId,
            fc.name,
            fc.args || {},
          );
          approved = verifyRes.valid;
        }

        if (!approved) {
          const err = `Safety gate blocked execution: checkpoint '${checkpointId}' for '${fc.name}' failed validation (missing, expired, already consumed, or arguments tampered). Execution refused.`;
          console.warn(`[Dispatch Safety Gate] Blocked ${fc.name}: invalid checkpoint approval.`);
          session.sendToolResponse({
            functionResponses: [
              {
                name: fc.name,
                response: { output: { error: err, blocked: true } },
                id: fc.id,
              },
            ],
          });
          return;
        }
      }
    }

    console.log(`[Desktop Agent] Routing ${fc.name} to Python backend...`);
    const agentResult = await callDesktopAgent(
      fc.name,
      fc.args as Record<string, unknown>,
      { unlockedDesktop: isUnlockedLocalDesktop },
    );

    if (agentResult.ok) {
      const baseOutput =
        agentResult.result && typeof agentResult.result === "object"
          ? (agentResult.result as Record<string, unknown>)
          : { result: agentResult.result ?? "Done." };

      if (fc.name.startsWith("desktopBrowser")) {
        this._browserFailureTracker.delete(`${contextId}:browser`);
      }

      let enrichedOutput: Record<string, unknown> = { ...baseOutput, verified: true };

      if (fc.name === "openApplication") {
        const appName = String(fc.args?.name || fc.args?.app || "application").toLowerCase();
        const targetPath = fc.args?.path as string | undefined;
        const verifiedApp = actionVerifier.verifyOpenApplication(
          appName,
          agentResult,
          "DESKTOP",
          targetPath,
        );
        actionContextManager.recordApplicationOpened(contextId, appName, "DESKTOP", targetPath);
        enrichedOutput = { ...baseOutput, ...verifiedApp };
      } else if (fc.name === "openInVsCode" || fc.name === "openFile") {
        const rawTargetPath = String(
          baseOutput.path ||
            fc.args?.path ||
            fc.args?.filePath ||
            fc.args?.folderPath ||
            fc.args?.directory ||
            fc.args?.folder ||
            fc.args?.name ||
            WORKSPACE,
        );
        const editor = fc.name === "openInVsCode" ? "vscode" : "default";
        const verifiedFile = actionVerifier.verifyOpenFile(rawTargetPath, editor, agentResult, "DESKTOP");
        actionContextManager.recordFileOpened(contextId, rawTargetPath, editor);
        enrichedOutput = { ...baseOutput, ...verifiedFile };
      } else if (fc.name === "openFolder") {
        const folderPath = String(
          baseOutput.path ||
            fc.args?.path ||
            fc.args?.folderPath ||
            fc.args?.directory ||
            fc.args?.folder ||
            fc.args?.name ||
            WORKSPACE,
        );
        actionContextManager.recordFileOpened(contextId, folderPath, "explorer", folderPath);
        enrichedOutput = { ...baseOutput, opened: true, folderPath, verified: true };
      } else if (fc.name === "openWebsite") {
        const url = String(fc.args?.url || fc.args?.name || "");
        const verifiedUrl = actionVerifier.verifyBrowserOpenUrl(url, agentResult, "BROWSER");
        actionContextManager.recordWebsiteOpened(contextId, verifiedUrl.url, "BROWSER");
        enrichedOutput = { ...baseOutput, ...verifiedUrl };
      } else if (
        fc.name === "desktopBrowserOpen" ||
        fc.name === "desktopBrowserNavigate" ||
        fc.name === "desktopBrowserOpenTab" ||
        fc.name === "desktopBrowserSearch"
      ) {
        const finalUrl = String(baseOutput.url || fc.args?.url || "");
        if (finalUrl) {
          actionContextManager.recordWebsiteOpened(contextId, finalUrl, "BROWSER");
        }
        enrichedOutput = {
          ...baseOutput,
          opened: baseOutput.opened !== false,
          verified: true,
        };
      } else if (fc.name === "searchYouTube") {
        const query = String(fc.args?.query || "");
        const ctx = actionContextManager.getContext(contextId);
        const verifiedYt = actionVerifier.verifyYouTubeSearch(query, ctx.searchResults, "BROWSER");
        enrichedOutput = { ...baseOutput, ...verifiedYt };
      }

      actionContextManager.recordToolSuccess(contextId, fc.name, enrichedOutput);

      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: enrichedOutput },
            id: fc.id,
          },
        ],
      });

      // Code change real-time notification — sent to client for line-by-line / visual feedback
      if (
        (fc.name === "modifyFile" || fc.name === "writeCodeFile" || fc.name === "createFile") &&
        sendToClient
      ) {
        const filePath = String(fc.args?.path || fc.args?.filename || fc.args?.file || "unknown");
        const content = String(fc.args?.content || "");
        const mode = String(fc.args?.mode || "overwrite");
        const linesChanged = content ? content.split("\n").length : 0;
        const lineSnippet = content ? content.split("\n").slice(0, 5).join("\n") : "";
        sendToClient({
          type: "code_change",
          tool: fc.name,
          filePath,
          mode,
          linesChanged,
          previewSnippet: lineSnippet,
          timestamp: new Date().toISOString(),
          summary: `${fc.name === "createFile" ? "📄 Created" : "✏️ Modified"}: ${filePath.split(/[\\/]/).pop() || filePath} (${linesChanged} lines)`,
        });
      }
    } else {
      const errMsg = agentResult.error || "Desktop agent error.";
      const isInternalAuthErr = errMsg.startsWith("DESKTOP_AGENT_AUTH_ERROR");
      const isLocationAuthErr =
        /LOCATION_NOT_AUTHORIZED|Location not yet authorized|Access grant required/i.test(errMsg);
      const isPermissionErr =
        isLocationAuthErr ||
        /Windows OS permission denied|Protected system location|Protected secret path|Path traversal or junction escape blocked|Access denied|READ_ONLY_GRANT/i.test(
          errMsg,
        );

      let browserErrorCode: string | undefined;
      let stopRetrying = false;
      let browserDirective: string | undefined;
      if (fc.name.startsWith("desktopBrowser")) {
        if (/BROWSER_DEPENDENCY_MISSING|No module named 'playwright'/i.test(errMsg)) {
          browserErrorCode = "BROWSER_DEPENDENCY_MISSING";
        } else if (/BROWSER_BINARY_MISSING|Executable doesn't exist/i.test(errMsg)) {
          browserErrorCode = "BROWSER_BINARY_MISSING";
        } else if (/BROWSER_TIMEOUT|timed out/i.test(errMsg)) {
          browserErrorCode = "BROWSER_TIMEOUT";
        } else if (/BROWSER_PROCESS_EXITED/i.test(errMsg)) {
          browserErrorCode = "BROWSER_PROCESS_EXITED";
        } else if (/BROWSER_LAUNCH_FAILED/i.test(errMsg)) {
          browserErrorCode = "BROWSER_LAUNCH_FAILED";
        } else if (/Navigation blocked/i.test(errMsg)) {
          browserErrorCode = "SSRF_BLOCKED";
        } else if (/DESKTOP_AGENT_UNAVAILABLE/i.test(errMsg)) {
          browserErrorCode = "DESKTOP_AGENT_UNAVAILABLE";
        } else {
          browserErrorCode = "BROWSER_NAVIGATION_FAILED";
        }

        const trackKey = `${contextId}:browser`;
        const now = Date.now();
        const prev = this._browserFailureTracker.get(trackKey);
        const nextCount =
          prev && prev.code === browserErrorCode && now - prev.lastAt < 60_000 ? prev.count + 1 : 1;
        this._browserFailureTracker.set(trackKey, { code: browserErrorCode, count: nextCount, lastAt: now });

        const nonRecoverable =
          browserErrorCode === "BROWSER_DEPENDENCY_MISSING" ||
          browserErrorCode === "BROWSER_BINARY_MISSING" ||
          browserErrorCode === "SSRF_BLOCKED" ||
          browserErrorCode === "DESKTOP_AGENT_UNAVAILABLE";
        if (nonRecoverable || nextCount >= 2) {
          stopRetrying = true;
          browserDirective =
            "Browser automation failed. NEVER claim the website opened, NEVER retry in an automatic loop, and NEVER run shell install commands automatically. Report the exact diagnostic and next step clearly.";
        }
      }

      console.error(`[Desktop Agent] Error for ${fc.name}:`, errMsg);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: {
              output: {
                result: isInternalAuthErr
                  ? "Desktop agent internal authorization sync failed. Tell the user gently to click Retry Desktop Agent in Runtime Diagnostics or restart MYRAA. NEVER ask the user for an authorization token, Bearer token, or secret."
                  : errMsg,
                error: errMsg,
                ...(browserErrorCode ? { errorCode: browserErrorCode, opened: false } : {}),
                ...(stopRetrying ? { stopRetrying: true, directive: browserDirective } : {}),
                verified: false,
                isPermissionDenied: isPermissionErr,
                ...(isLocationAuthErr ? { requiresLocationGrant: true, code: "LOCATION_NOT_AUTHORIZED" } : {}),
                ...(isInternalAuthErr ? { requiresUserToken: false } : {}),
              },
            },
            id: fc.id,
          },
        ],
      });
    }
  }

  private async _handlePlannerTool(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient: SendToClientFn,
    secContext?: SecurityContext,
  ): Promise<void> {
    try {
      const args = fc.args || {};
      let output: unknown = { result: "Done." };

      const hasValidSecContext = Boolean(
        secContext &&
          typeof secContext.identityId === "string" &&
          secContext.identityId.trim().length > 0 &&
          typeof secContext.role === "string",
      );
      const trustedActor =
        hasValidSecContext && secContext
          ? {
              identityId: secContext.identityId.trim(),
              role: secContext.role,
              ipAddress: secContext.ipAddress || "unknown",
              ...(secContext.sessionId ? { sessionId: secContext.sessionId } : {}),
              ...(secContext.deviceId ? { deviceId: secContext.deviceId } : {}),
            }
          : { identityId: "missing_security_context", role: "guest" as const, ipAddress: "unknown" };

      if (!hasValidSecContext || !secContext) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: trustedActor,
          target: { toolName: fc.name, resource: "planner:plan" },
          decision: "BLOCK",
          reason: `MISSING_SECURITY_CONTEXT: ${fc.name} requires a valid server-side security context.`,
          riskLevel: "HIGH",
        });
        output = {
          success: false,
          approved: false,
          blocked: true,
          error: "MISSING_SECURITY_CONTEXT",
          reason: "Missing or invalid trusted server-side security context.",
        };
        session.sendToolResponse({
          functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
        });
        return;
      }

      const isReadOnlyPlannerCall = fc.name === "getTaskPlanStatus";
      if (
        secContext.role === "guest" ||
        (!isReadOnlyPlannerCall && secContext.role === "read_only")
      ) {
        securityAuditLogger.logEvent({
          eventType: "TOOL_BLOCKED",
          actor: trustedActor,
          target: { toolName: fc.name, resource: "planner:plan" },
          decision: "BLOCK",
          reason: `PERMISSION_DENIED: Role '${secContext.role}' is not permitted to invoke '${fc.name}'.`,
          riskLevel: "HIGH",
        });
        output = {
          success: false,
          approved: false,
          blocked: true,
          error: "PERMISSION_DENIED",
          reason: `Role '${secContext.role}' is not permitted to invoke '${fc.name}'.`,
        };
        session.sendToolResponse({
          functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
        });
        return;
      }

      const sessionKey = secContext.sessionId ? secContext.sessionId.trim() : "";
      const boundProjectId = sessionKey ? this._explicitSessionProjects.get(sessionKey) : undefined;
      let resolvedProjectId: string | undefined;
      if (boundProjectId) {
        const resolution = await resolveCanonicalProjectId(boundProjectId, {
          secContext,
          requireAuthorizedContext: true,
        });
        if (resolution.status === "resolved") {
          resolvedProjectId = resolution.projectId;
        } else if (sessionKey) {
          this._explicitSessionProjects.delete(sessionKey);
        }
      }

      if (fc.name === "planTask") {
        // Stage 10.3 P2: Resolve project ONLY from trusted server-side session binding.
        // NEVER trust model-supplied projectId/projectName args, and NEVER infer
        // ownership from global ProjectStore.activeProjectId or arbitrary project ordering.
        if (
          args.projectId !== undefined ||
          args.projectName !== undefined ||
          (args as Record<string, unknown>).project !== undefined
        ) {
          securityAuditLogger.logEvent({
            eventType: "SUSPICIOUS_TOOL_CALL",
            actor: trustedActor,
            target: { toolName: "planTask", resource: "planner:plan" },
            decision: "AUDIT",
            reason: "Ignored untrusted model-supplied project identifier argument on planTask; using trusted server-side session context only.",
            riskLevel: "MEDIUM",
          });
        }

        const goal = (args.goal as string) || "";
        const plan = await plannerCoordinator.createPlan(goal, {
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ownerId: secContext.identityId,
          ownerRole: secContext.role,
        });
        output = {
          planId: plan.id,
          status: plan.status,
          stepCount: plan.steps.length,
          phases: [...new Set(plan.steps.map((s) => s.phase))],
          requiresModification: plan.goal.requiresModification,
          ...(plan.projectId ? { projectId: plan.projectId } : {}),
          message: `Plan created with ${plan.steps.length} steps for goal: "${plan.goal.objective}". ` +
            (plan.goal.requiresModification
              ? "This plan includes file-modifying steps that will require out-of-band human confirmation before execution."
              : "This is a read-only research/exploration plan."),
        };

        // Emit plan event to client UI
        sendToClient({ type: "planner_event", event: "plan_created", planId: plan.id, data: output });

      } else if (fc.name === "executeTaskPlan") {
        const planId = (args.planId as string) || "";
        const plan = await plannerCoordinator.executePlan(planId, {
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ownerId: secContext.identityId,
          callerRole: secContext.role,
        });

        // Never expose pendingCheckpointId directly in LLM tool output (prevents AI self-approval).
        // Send checkpoint UI prompt out-of-band to authenticated UI channel only.
        if (plan.status === "waiting_for_approval" && plan.pendingCheckpointId) {
          sendToClient({
            type: "planner_event",
            event: "checkpoint_required",
            planId: plan.id,
            checkpointId: plan.pendingCheckpointId,
            message: "Human approval required for modifying plan step.",
          });
        }

        output = {
          planId: plan.id,
          status: plan.status,
          activeStepId: plan.activeStepId,
          completedSteps: plan.steps.filter((s) => s.status === "completed").length,
          totalSteps: plan.steps.length,
          checkpointPending: Boolean(plan.pendingCheckpointId),
          requiresHumanApproval: plan.status === "waiting_for_approval",
          message: plan.status === "waiting_for_approval"
            ? "Plan paused at a confirmation checkpoint. Out-of-band human confirmation via the authenticated UI or HTTP endpoint is required before continuing."
            : plan.status === "completed"
            ? "Plan completed successfully! All steps executed and verified."
            : plan.status === "failed"
            ? "Plan encountered an error. Check the execution log for details."
            : `Plan is ${plan.status}. ${plan.steps.filter((s) => s.status === "completed").length}/${plan.steps.length} steps completed.`,
        };
        sendToClient({ type: "planner_event", event: "plan_status", planId: plan.id, data: output });

      } else if (fc.name === "pauseTaskPlan") {
        const planId = (args.planId as string) || "";
        const plan = await plannerCoordinator.pausePlan(planId, {
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ownerId: secContext.identityId,
          callerRole: secContext.role,
        });
        output = { planId: plan.id, status: plan.status, message: "Plan paused successfully." };
        sendToClient({ type: "planner_event", event: "plan_paused", planId: plan.id });

      } else if (fc.name === "resumeTaskPlan") {
        const planId = (args.planId as string) || "";
        const plan = await plannerCoordinator.resumePlan(planId, {
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          ownerId: secContext.identityId,
          callerRole: secContext.role,
        });
        output = {
          planId: plan.id,
          status: plan.status,
          message: plan.status === "waiting_for_approval"
            ? "Plan is waiting for out-of-band human checkpoint approval."
            : "Plan resumed successfully.",
        };
        sendToClient({ type: "planner_event", event: "plan_resumed", planId: plan.id });

      } else if (fc.name === "confirmCheckpoint") {
        const planId = typeof args.planId === "string" ? args.planId.trim() : "";
        const tokenInput =
          (typeof args.checkpointId === "string" ? args.checkpointId.trim() : "") ||
          (typeof args.confirmationToken === "string" ? args.confirmationToken.trim() : "");
        const approved = args.approved !== false;
        const userFeedback = args.userFeedback as string | undefined;

        // Phase 17.2: Strictly prohibit AI self-approval.
        // Model-provided approved: true, omitted IDs, or bare planner UUIDs NEVER authorize execution.
        if (!tokenInput || !tokenInput.startsWith("sora_conf_")) {
          securityAuditLogger.logEvent({
            eventType: "TOOL_BLOCKED",
            actor: trustedActor,
            target: { toolName: "confirmCheckpoint", resource: planId ? `planner:plan:${planId}` : "planner:checkpoint" },
            decision: "BLOCK",
            reason: "AI_SELF_APPROVAL_BLOCKED: confirmCheckpoint requires an out-of-band cryptographic sora_conf_ token.",
            riskLevel: "HIGH",
          });
          output = {
            approved: false,
            blocked: true,
            error: "AI_SELF_APPROVAL_BLOCKED: Bare checkpoint UUIDs and model-provided approved=true cannot authorize execution. An out-of-band cryptographic sora_conf_ confirmation token is required.",
          };
          session.sendToolResponse({
            functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
          });
          return;
        }

        if (planId) {
          const currentPlan = await plannerCoordinator.getPlan(planId);
          if (!currentPlan) {
            output = { approved: false, blocked: true, error: `Plan '${planId}' not found.` };
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
            });
            return;
          }

          if (
            (currentPlan.ownerId && secContext.role !== "admin" && currentPlan.ownerId !== secContext.identityId) ||
            (resolvedProjectId && currentPlan.projectId !== resolvedProjectId)
          ) {
            securityAuditLogger.logEvent({
              eventType: "TOOL_BLOCKED",
              actor: trustedActor,
              target: { toolName: "confirmCheckpoint", resource: `planner:plan:${planId}` },
              decision: "BLOCK",
              reason: "PLAN_ACCESS_DENIED: Caller does not own plan or project scope mismatch.",
              riskLevel: "HIGH",
            });
            output = {
              approved: false,
              blocked: true,
              error: "PERMISSION_DENIED: Caller is not authorized for this plan or project.",
            };
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
            });
            return;
          }

          const pendingCpId = currentPlan.pendingCheckpointId;
          if (!pendingCpId) {
            output = {
              approved: false,
              blocked: true,
              error: "NO_PENDING_CHECKPOINT: Plan does not have an active pending checkpoint.",
            };
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
            });
            return;
          }

          const pendingCp = checkpointManager.get(pendingCpId);
          const targetStep =
            (pendingCp ? currentPlan.steps.find((s) => s.id === pendingCp.stepId) : undefined) ||
            currentPlan.steps.find((s) => s.phase === "modify" && s.checkpointId === pendingCpId);

          if (!pendingCp || !targetStep) {
            output = {
              approved: false,
              blocked: true,
              error: "CHECKPOINT_NOT_FOUND: Pending checkpoint record unavailable.",
            };
            session.sendToolResponse({
              functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
            });
            return;
          }

          if (approved) {
            const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
              tokenInput,
              "confirmCheckpoint",
              args as Record<string, unknown>,
              secContext.sessionId,
              {
                requireSessionMatch: Boolean(secContext.sessionId),
                expectedIdentityId: secContext.identityId,
                expectedPlanId: currentPlan.id,
                expectedStepId: targetStep.id,
                expectedCheckpointId: pendingCpId,
                expectedTargetToolName: targetStep.toolName,
                expectedToolArgs: targetStep.toolArgs,
              },
            );
            if (!verifyRes.valid) {
              securityAuditLogger.logEvent({
                eventType: "TOOL_BLOCKED",
                actor: trustedActor,
                target: { toolName: "confirmCheckpoint", resource: `planner:plan:${planId}` },
                decision: "BLOCK",
                reason: verifyRes.reason || "CONFIRMATION_INVALID",
                riskLevel: "HIGH",
              });
              output = {
                approved: false,
                blocked: true,
                error: verifyRes.reason || "CONFIRMATION_INVALID",
              };
              session.sendToolResponse({
                functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
              });
              return;
            }
          } else if (secContext.sessionId) {
            const revokeRes = securityPolicyEngine.revokeConfirmationToken(
              tokenInput,
              "confirmCheckpoint",
              args as Record<string, unknown>,
              secContext.sessionId,
              {
                requireSessionMatch: Boolean(secContext.sessionId),
                expectedIdentityId: secContext.identityId,
                expectedPlanId: currentPlan.id,
                expectedStepId: targetStep.id,
                expectedCheckpointId: pendingCpId,
                expectedTargetToolName: targetStep.toolName,
                expectedToolArgs: targetStep.toolArgs,
              },
            );
            if (!revokeRes.revoked && revokeRes.reason !== "ALREADY_CONSUMED") {
              output = {
                approved: false,
                blocked: true,
                error: revokeRes.reason || "CONFIRMATION_INVALID",
              };
              session.sendToolResponse({
                functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
              });
              return;
            }
          }

          const plan = await plannerCoordinator.confirmCheckpoint(
            currentPlan.id,
            pendingCpId,
            approved,
            userFeedback,
            {
              ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
              ownerId: secContext.identityId,
              callerRole: secContext.role,
            },
          );
          output = {
            planId: plan.id,
            approved,
            newStatus: plan.status,
            message: approved
              ? `Checkpoint approved! Proceeding with the planned action. Plan is now ${plan.status}.`
              : "Checkpoint rejected. The modifying step has been skipped and the plan has been cancelled.",
          };
          sendToClient({
            type: "planner_event",
            event: "checkpoint_resolved",
            planId: plan.id,
            approved,
            checkpointId: pendingCpId,
          });
        } else {
          // Standalone sora_conf_ token confirmation (no TaskPlan targeted)
          let verifiedSoraToken = false;
          if (approved) {
            const verifyRes = securityPolicyEngine.verifyAndConsumeConfirmation(
              tokenInput,
              "confirmCheckpoint",
              args as Record<string, unknown>,
              secContext.sessionId,
              { expectedIdentityId: secContext.identityId },
            );
            if (!verifyRes.valid) {
              output = {
                approved: false,
                blocked: true,
                error: verifyRes.reason || "CONFIRMATION_INVALID",
              };
              session.sendToolResponse({
                functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
              });
              return;
            }
            verifiedSoraToken = true;
          } else if (secContext.sessionId) {
            const revokeRes = securityPolicyEngine.revokeConfirmationToken(
              tokenInput,
              "confirmCheckpoint",
              args as Record<string, unknown>,
              secContext.sessionId,
              { expectedIdentityId: secContext.identityId },
            );
            if (!revokeRes.revoked) {
              output = {
                approved: false,
                blocked: true,
                error: revokeRes.reason || "CONFIRMATION_INVALID",
              };
              session.sendToolResponse({
                functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
              });
              return;
            }
            verifiedSoraToken = true;
          }

          if (verifiedSoraToken) {
            let targetTool = "action";
            try {
              const parts = tokenInput.slice("sora_conf_".length).split(".");
              const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf-8"));
              if (payload?.toolName) targetTool = payload.toolName;
            } catch {}
            output = {
              approved,
              toolName: targetTool,
              message: approved
                ? `Confirmation for '${targetTool}' approved successfully! Pre-approval registered. You can now execute the action.`
                : `Confirmation for '${targetTool}' rejected. Action cancelled.`,
            };
          } else {
            output = {
              approved: false,
              blocked: true,
              error: "CONFIRMATION_TOKEN_REQUIRED: Valid cryptographic confirmationToken is required.",
            };
          }
        }

      } else if (fc.name === "getTaskPlanStatus") {
        const planId = (args.planId as string) || "";
        const plan = await plannerCoordinator.getPlan(planId);
        if (!plan) {
          output = { error: `Plan '${planId}' not found.` };
        } else if (
          (plan.ownerId && secContext.role !== "admin" && plan.ownerId !== secContext.identityId) ||
          (resolvedProjectId && plan.projectId !== resolvedProjectId)
        ) {
          output = { blocked: true, error: "PERMISSION_DENIED: Not authorized to inspect this plan." };
        } else {
          output = {
            planId: plan.id,
            status: plan.status,
            goal: plan.goal.objective,
            category: plan.goal.category,
            steps: plan.steps.map((s) => ({
              id: s.id,
              phase: s.phase,
              status: s.status,
              description: s.description,
              isDestructive: s.isDestructive,
              retryCount: s.retryCount,
            })),
            completedSteps: plan.steps.filter((s) => s.status === "completed").length,
            totalSteps: plan.steps.length,
            checkpointPending: Boolean(plan.pendingCheckpointId),
            artifacts: plan.artifacts,
            verificationReport: plan.verificationReport
              ? { verified: plan.verificationReport.verified, score: plan.verificationReport.score, summary: plan.verificationReport.summary }
              : null,
            recentLog: plan.executionLog.slice(-5),
          };
        }
      }

      session.sendToolResponse({
        functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
      });
    } catch (err: any) {
      const errMsg = sanitizeError(err?.message || "Planner tool execution failed.");
      console.error(`[Planner] Error executing ${fc.name}:`, errMsg);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: { error: errMsg } },
            id: fc.id,
          },
        ],
      });
    }
  }

  private async _handleCompanionTool(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient: SendToClientFn,
  ): Promise<void> {
    try {
      const args = fc.args || {};
      let output: unknown = { result: "Done." };

      if (fc.name === "scheduleTask") {
        const task = await companionCoordinator.scheduleTask({
          name: (args.name as string) || "Background Task",
          type: args.type as any,
          intervalMs: args.intervalMs ? Number(args.intervalMs) : undefined,
          maxIterations: args.maxIterations ? Number(args.maxIterations) : undefined,
          params: { targetUrl: args.targetUrl },
        });
        output = {
          taskId: task.id,
          name: task.name,
          type: task.type,
          status: task.status,
          intervalMs: task.schedule.intervalMs,
          nextRunAt: task.nextRunAt,
          message: `Proactive background task '${task.name}' scheduled successfully. Running every ${task.schedule.intervalMs / 1000}s.`,
        };
        sendToClient({ type: "companion_event", event: "task_scheduled", data: output });

      } else if (fc.name === "listBackgroundTasks") {
        const tasks = await companionCoordinator.listTasks();
        output = {
          tasks: tasks.map((t) => ({
            id: t.id,
            name: t.name,
            type: t.type,
            status: t.status,
            intervalMs: t.schedule.intervalMs,
            iterations: t.iterationCount,
            lastRunAt: t.lastRunAt,
            nextRunAt: t.nextRunAt,
            lastResult: t.lastResult,
          })),
          count: tasks.length,
        };

      } else if (fc.name === "cancelBackgroundTask") {
        const taskId = (args.taskId as string) || "";
        const task = await companionCoordinator.cancelTask(taskId);
        if (!task) {
          output = { error: `Task '${taskId}' not found.` };
        } else {
          output = {
            taskId: task.id,
            status: task.status,
            message: `Background task '${task.name}' cancelled successfully.`,
          };
          sendToClient({ type: "companion_event", event: "task_cancelled", data: output });
        }

      } else if (fc.name === "getCompanionNotifications") {
        const limit = args.limit ? Number(args.limit) : 10;
        const all = await companionCoordinator.listNotifications();
        output = {
          notifications: all.slice(0, limit),
          totalCount: all.length,
        };

      } else if (fc.name === "updateCompanionPreferences") {
        const patch: any = {};
        if (args.voiceNotificationsEnabled !== undefined) patch.voiceNotificationsEnabled = Boolean(args.voiceNotificationsEnabled);
        if (args.soundEnabled !== undefined) patch.soundEnabled = Boolean(args.soundEnabled);
        if (args.quietHoursStart || args.quietHoursEnd || args.quietHoursEnabled !== undefined) {
          patch.quietHours = {
            enabled: args.quietHoursEnabled !== undefined ? Boolean(args.quietHoursEnabled) : false,
            start: (args.quietHoursStart as string) || "22:00",
            end: (args.quietHoursEnd as string) || "08:00",
          };
        }
        const updated = await companionCoordinator.updatePreferences(patch);
        output = {
          preferences: updated,
          message: "Companion preferences updated successfully.",
        };
        sendToClient({ type: "companion_event", event: "preferences_updated", data: output });

      } else if (fc.name === "triggerProjectCheck") {
        const checkType = (args.type as any) || "build";
        const targetUrl = args.targetUrl as string | undefined;
        const result = await companionCoordinator.triggerCheck(checkType, targetUrl);
        output = {
          checkType,
          result,
          message: `Immediate proactive check for '${checkType}' completed.`,
        };
      }

      session.sendToolResponse({
        functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
      });
    } catch (err: any) {
      const errMsg = sanitizeError(err?.message || "Companion tool execution failed.");
      console.error(`[Companion] Error executing ${fc.name}:`, errMsg);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: { error: errMsg } },
            id: fc.id,
          },
        ],
      });
    }
  }

  private async _handleRemoteTool(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient: SendToClientFn,
  ): Promise<void> {
    try {
      const args = fc.args || {};
      let output: unknown = { result: "Done." };

      if (
        fc.name === "generateDevicePairCode" ||
        fc.name === "listRemoteDevices" ||
        fc.name === "revokeRemoteDevice"
      ) {
        output = {
          ok: false,
          retired: true,
          blocked: true,
          errorCode: "REMOTE_FEATURE_RETIRED",
          error:
            "REMOTE_FEATURE_RETIRED: Remote device pairing and management have been retired in desktop-only mode.",
        };
      } else if (fc.name === "triggerEmergencyStop") {
        const reason = (args.reason as string) || "Emergency stop triggered via voice/tool command";
        const state = await emergencyStopCoordinator.trigger({
          source: "tool",
          reason,
        });
        output = {
          active: state.active,
          triggeredAt: state.triggeredAt,
          reason: state.reason,
          message: "EMERGENCY STOP ACTIVATED. All executing tasks, plans, and background jobs have been terminated.",
        };
        sendToClient({ type: "emergency_stop", active: true, data: output });
      }

      session.sendToolResponse({
        functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
      });
    } catch (err: any) {
      const errMsg = sanitizeError(err?.message || "Remote tool execution failed.");
      console.error(`[Remote Tool] Error executing ${fc.name}:`, errMsg);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: { error: errMsg } },
            id: fc.id,
          },
        ],
      });
    }
  }

  private async _handleMultimodalTool(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient: SendToClientFn,
  ): Promise<void> {
    try {
      const args = fc.args || {};
      let output: unknown = { result: "Done." };

      if (fc.name === "captureScreenContext") {
        const force = args.force === true;
        try {
          const snapshot = await screenContextManager.captureOnDemand(force);
          output = {
            captured: true,
            activeWindow: {
              title: snapshot.activeWindow.title,
              processName: snapshot.activeWindow.processName,
              category: snapshot.activeWindow.category,
            },
            ocrSnippetCount: snapshot.ocrResult?.segments?.length || 0,
            summary: snapshot.ocrResult?.sanitizedText
              ? snapshot.ocrResult.sanitizedText.slice(0, 300)
              : "No text detected.",
          };
        } catch (err: any) {
          output = {
            captured: false,
            privacyShieldActive: err?.message?.includes("PRIVACY_SHIELD_ACTIVE") ?? false,
            message: sanitizeError(err?.message || "Screen capture unavailable."),
          };
        }
        sendToClient({ type: "multimodal_event", event: "screen_captured", data: output });

      } else if (fc.name === "analyzeVisualCode") {
        let snapshot = screenContextManager.getLatestSnapshot();
        if (!snapshot || !snapshot.base64) {
          try {
            snapshot = await screenContextManager.captureOnDemand(true);
          } catch {
            snapshot = null;
          }
        }

        if (!snapshot || !snapshot.base64) {
          output = {
            analyzed: false,
            message: "Cannot analyze visual code: Screen frame unavailable or shielded.",
          };
        } else {
          const analysis = await codeScreenshotAnalyzer.analyzeScreenshot(
            snapshot.base64,
            args.language as string,
            snapshot.activeWindow,
          );
          output = {
            analyzed: true,
            language: analysis.language,
            codeLinesCount: analysis.code.split("\n").length,
            compilerDiagnostics: analysis.errors,
            redSquiggleCount: analysis.redSquiggleCount,
            potentialFix: analysis.suggestedFix,
            codeSnippet: analysis.code.slice(0, 500),
          };
        }
        sendToClient({ type: "multimodal_event", event: "code_analyzed", data: output });

      } else if (fc.name === "extractDocumentContent") {
        const docPath = (args.path as string) || "";
        const result = await documentUnderstanding.analyzeDocument(docPath);
        output = {
          title: result.title,
          documentType: result.fileType,
          characterCount: result.characterCount,
          headingsCount: result.headings.length,
          codeBlocksCount: result.codeBlocks.length,
          actionItemsCount: result.actionItems.length,
          headings: result.headings.slice(0, 10),
          actionItems: result.actionItems,
        };
        sendToClient({ type: "multimodal_event", event: "document_analyzed", data: output });

      } else if (fc.name === "getContextAwareSuggestions") {
        const limit = args.limit ? Number(args.limit) : 5;
        const suggestions = contextSuggestionEngine.generateSuggestions(undefined, { limit });
        output = {
          count: suggestions.length,
          suggestions: suggestions.map((s) => ({
            id: s.id,
            title: s.title,
            description: s.description,
            category: s.category,
            confidence: s.confidence,
            isModifying: s.isModifying,
            actionTool: s.actionTool,
            actionArgs: s.actionArgs,
          })),
        };
        sendToClient({ type: "multimodal_event", event: "suggestions_generated", data: output });

      } else if (fc.name === "toggleContinuousScreenContext") {
        let action = ((args.action as string) || "").toLowerCase();
        if (!action && args.enabled !== undefined) {
          action = args.enabled ? "start" : "stop";
        }
        if (!action) {
          action = "status";
        }
        if (action === "start") {
          if (args.intervalMs) {
            screenContextManager.setConfig({ intervalMs: Number(args.intervalMs) });
          }
          screenContextManager.start();
        } else if (action === "stop") {
          screenContextManager.stop();
        } else if (action === "pause") {
          screenContextManager.pause();
        } else if (action === "resume") {
          screenContextManager.resume();
        }
        const status = screenContextManager.getStatus();
        output = {
          action,
          status,
          message: `Continuous screen perception state: ${status.enabled ? (status.isPaused ? "paused" : "running") : "disabled"}.`,
        };
        sendToClient({ type: "multimodal_event", event: "screen_context_status", data: status });

      } else if (fc.name === "getActiveWindowContext") {
        const activeWindow = await activeWindowTracker.getActiveWindow();
        const history = activeWindowTracker.getHistory();
        output = {
          activeWindow: {
            title: activeWindow.title,
            processName: activeWindow.processName,
            category: activeWindow.category,
            isUncertain: activeWindow.isUncertain,
            isShielded: activeWindow.category === "sensitive" || activeWindow.isUncertain,
          },
          recentTransitions: history.slice(0, 10),
        };
        sendToClient({ type: "multimodal_event", event: "active_window_updated", data: output });
      }

      session.sendToolResponse({
        functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
      });
    } catch (err: any) {
      const errMsg = sanitizeError(err?.message || "Multimodal tool execution failed.");
      console.error(`[Multimodal Tool] Error executing ${fc.name}:`, errMsg);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: { error: errMsg } },
            id: fc.id,
          },
        ],
      });
    }
  }

  private async _handleStudyTool(
    fc: FunctionCall,
    session: LiveSession,
    sendToClient: SendToClientFn,
  ): Promise<void> {
    try {
      const args = fc.args || {};
      let output: unknown = { result: "Done." };

      if (fc.name === "loadStudyDocument") {
        const docPath = (args.path as string) || "";
        const doc = await studySessionManager.loadDocument(docPath);
        output = {
          loaded: true,
          id: doc.id,
          title: doc.title,
          fileType: doc.fileType,
          pageCount: doc.pageCount,
          totalQuestions: doc.totalQuestions,
          totalDiagrams: doc.totalDiagrams,
          currentPage: 1,
          message: `Study document "${doc.title}" loaded successfully (${doc.pageCount} pages, ${doc.totalQuestions} questions detected). Page 1 is active.`,
        };
        sendToClient({ type: "study_event", event: "document_loaded", data: output });

      } else if (fc.name === "trackStudyPage") {
        const direction = args.direction as string | undefined;
        let page;
        if (direction === "next") {
          page = studySessionManager.nextPage();
        } else if (direction === "prev") {
          page = studySessionManager.prevPage();
        } else {
          const pageNum = Number(args.pageNumber) || 1;
          page = studySessionManager.setCurrentPage(pageNum);
        }
        const doc = studySessionManager.getActiveDocument();
        output = {
          currentPage: page.pageNumber,
          totalPages: doc?.pageCount || 1,
          lineCount: page.lineCount,
          questionsCount: page.questions.length,
          diagramsCount: page.diagrams.length,
          firstQuestionOnPage: page.questions[0]?.prompt || null,
          message: `Now viewing Page ${page.pageNumber} of ${doc?.pageCount || 1}.`,
        };
        sendToClient({ type: "study_event", event: "page_changed", data: output });

      } else if (fc.name === "detectStudyQuestions") {
        const activeDoc = studySessionManager.getActiveDocument();
        if (!activeDoc) {
          output = { error: "NO_ACTIVE_DOCUMENT: Please load a study document first." };
        } else {
          const targetPageNum = args.pageNumber
            ? Number(args.pageNumber)
            : studySessionManager.getSessionContext().currentPageNumber;
          const page =
            activeDoc.pages.find((p) => p.pageNumber === targetPageNum) ||
            studySessionManager.getCurrentPage();
          if (!page) {
            output = { error: `PAGE_NOT_FOUND: Page ${targetPageNum} does not exist in document.` };
          } else {
            output = {
              pageNumber: page.pageNumber,
              count: page.questions.length,
              questions: page.questions.map((q) => ({
                id: q.id,
                questionNumber: q.questionNumber,
                prompt: q.prompt,
                isMultipleChoice: q.isMultipleChoice,
                options: q.options,
                isDocumentProvided: q.answerMapping?.isDocumentProvided || false,
                answerSource: q.answerMapping?.source || "unanswered",
                documentAnswer: q.answerMapping?.documentAnswerText || null,
                attributionNote: q.answerMapping?.explanationNote || "No answer key found in document.",
              })),
            };
          }
        }
        sendToClient({ type: "study_event", event: "questions_detected", data: output });

      } else if (fc.name === "analyzeStudyDiagram") {
        const page = studySessionManager.getCurrentPage();
        if (!page) {
          output = { error: "NO_ACTIVE_PAGE: No study page is currently open." };
        } else {
          const diagramId = args.diagramId as string | undefined;
          const targetDiagram = diagramId
            ? page.diagrams.find((d) => d.id === diagramId)
            : page.diagrams[0];

          if (!targetDiagram) {
            output = {
              analyzed: false,
              message: `No diagrams detected on Page ${page.pageNumber}.`,
            };
          } else {
            const explanation = await DiagramAnalyzer.explainDiagram(
              targetDiagram,
              Boolean(args.forceVisualCapture),
            );
            output = {
              analyzed: true,
              explanation,
            };
          }
        }
        sendToClient({ type: "study_event", event: "diagram_analyzed", data: output });

      } else if (fc.name === "explainStudySection") {
        const page = studySessionManager.getCurrentPage();
        const doc = studySessionManager.getActiveDocument();
        if (!page || !doc) {
          output = { error: "NO_ACTIVE_PAGE: Please load a study document first." };
        } else {
          const mode = (args.mode as string) || "line";
          if (mode === "line") {
            const lineNum = args.lineNumber ? Number(args.lineNumber) : 1;
            const res = TeachingEngine.explainLine(page, lineNum, doc.id);
            output = { mode: "line", result: res };
          } else {
            const secId = (args.sectionId as string) || 0;
            const res = TeachingEngine.explainSection(page, secId, doc.id);
            output = { mode: "section", result: res };
          }
        }
        sendToClient({ type: "study_event", event: "section_explained", data: output });

      } else if (fc.name === "toggleTeachingMode") {
        const enabled = Boolean(args.enabled);
        const style = (args.style as any) || "step_by_step";
        const config = studySessionManager.toggleTeachingMode(enabled, style);
        output = {
          enabled: config.enabled,
          style: config.style,
          interactiveCheckins: config.interactiveCheckins,
          message: enabled
            ? `Voice Teaching Mode is now ACTIVE (${config.style} style). Myraa will explain concepts patiently and check in on understanding.`
            : "Voice Teaching Mode is now DEACTIVATED. Standard companion conversation resumed.",
        };
        sendToClient({ type: "study_event", event: "teaching_mode_toggled", data: output });

      } else if (fc.name === "getStudySessionStatus") {
        const sessionContext = studySessionManager.getSessionContext();
        output = {
          active: sessionContext.isStudyModeActive,
          context: sessionContext,
        };
        sendToClient({ type: "study_event", event: "session_status", data: output });

      } else if (fc.name === "setInteractiveTutorMode") {
        const mode = (args.mode as any) || "off";
        const examConfig =
          args.examDurationMinutes || args.totalMarks
            ? {
                durationMinutes: Number(args.examDurationMinutes) || 15,
                totalMarks: Number(args.totalMarks) || 20,
              }
            : undefined;
        const vivaConfig =
          args.vivaDifficulty || args.vivaFocusTopic
            ? {
                difficulty: (args.vivaDifficulty as any) || "medium",
                focusTopic: args.vivaFocusTopic as string | undefined,
              }
            : undefined;
        const targetQuestions = Array.isArray(args.targetQuestions)
          ? (args.targetQuestions as string[])
          : undefined;

        const state = interactiveTutor.setMode(mode, {
          examConfig,
          vivaConfig,
          targetQuestions,
        });

        output = {
          mode: state.mode,
          state,
          message: `Interactive Tutor mode switched to '${mode.toUpperCase()}'.`,
        };
        sendToClient({ type: "study_event", event: "tutor_mode_changed", data: output });

      } else if (fc.name === "submitStudentAnswer") {
        const questionId = String(args.questionId || "");
        const studentAnswer = String(args.studentAnswer || "");
        const timeTakenSeconds = args.timeTakenSeconds ? Number(args.timeTakenSeconds) : undefined;

        const evalResult = await interactiveTutor.evaluateStudentAnswer({
          questionId,
          studentAnswer,
          timeTakenSeconds,
        });

        output = evalResult;
        sendToClient({ type: "study_event", event: "answer_submitted", data: evalResult });

      } else if (fc.name === "getStudyProgress") {
        const topic = args.topic as string | undefined;
        if (topic) {
          const topicProg = studyProgressTracker.getTopicProgress(topic);
          output = {
            topic,
            progress: topicProg,
          };
        } else {
          const overall = studyProgressTracker.getOverallProgress();
          output = {
            overall,
            weakTopics: overall.weakTopics,
            summary: `Total attempted: ${overall.totalAttempted}, Correct: ${overall.totalCorrect}, Accuracy: ${overall.overallAccuracyRate}% across ${overall.topicsCovered.length} topics.`,
          };
        }
        sendToClient({ type: "study_event", event: "progress_retrieved", data: output });

      } else if (fc.name === "startRevisionSession") {
        const topic = args.topic as string | undefined;
        const maxQuestions = args.maxQuestions ? Number(args.maxQuestions) : 5;
        const revResult = interactiveTutor.startRevisionSession(topic, maxQuestions);

        output = revResult;
        sendToClient({ type: "study_event", event: "revision_started", data: revResult });

      } else if (fc.name === "navigateToStudyItem") {
        const targetType = (args.targetType as any) || "page";
        const targetId = args.targetId ? String(args.targetId) : undefined;
        const pageNumber = args.pageNumber !== undefined ? Number(args.pageNumber) : undefined;

        const navResult = interactiveTutor.navigateToItem({
          targetType,
          targetId,
          pageNumber,
        });

        output = navResult;
        sendToClient({ type: "study_nav_event", ...navResult });
        sendToClient({ type: "study_event", event: "item_navigated", data: navResult });

      } else if (fc.name === "explainRelevantDiagram") {
        const questionId = args.questionId ? String(args.questionId) : undefined;
        const topic = args.topic as string | undefined;
        const forceVisualCapture = Boolean(args.forceVisualCapture);

        const explanation = await interactiveTutor.explainRelevantDiagram({
          questionId,
          topic,
          forceVisualCapture,
        });

        output = {
          explained: true,
          diagram: explanation,
        };
        sendToClient({ type: "study_event", event: "diagram_explained", data: output });

      } else if (fc.name === "configureCourseProfile") {
        const hasData =
          args.courseName ||
          args.currentSemester ||
          args.targetExam ||
          args.targetExamDate ||
          args.subjects;
        let profile;
        if (hasData) {
          profile = courseProfileManager.setProfile({
            courseName: args.courseName as string | undefined,
            currentSemester: args.currentSemester as string | undefined,
            targetExam: args.targetExam as string | undefined,
            targetExamDate: args.targetExamDate as string | undefined,
            subjects: args.subjects as any,
          });
          output = {
            configured: true,
            profile,
            message: `Course profile updated for "${profile.courseName}".`,
          };
        } else {
          profile = courseProfileManager.getProfile();
          output = {
            configured: true,
            profile,
            message: "Active course profile retrieved.",
          };
        }
        sendToClient({ type: "study_event", event: "course_profile_configured", data: output });

      } else if (fc.name === "manageSyllabus") {
        const action = (args.action as string) || "get";
        const subjectId = (args.subjectId as string) || "core-subject";
        const subjectName = (args.subjectName as string) || "Core Subject";

        if (action === "map") {
          const chapters = Array.isArray(args.chapters) ? (args.chapters as any) : [];
          const syllabus = courseProfileManager.mapSyllabus(subjectId, subjectName, chapters);
          output = {
            mapped: true,
            syllabus,
            message: `Syllabus mapped with ${syllabus.chapters.length} chapters (${syllabus.totalTopics} topics).`,
          };
        } else if (action === "update_status") {
          const topicId = String(args.topicId || "");
          const status = (args.status as any) || "completed";
          const updated = courseProfileManager.updateTopicStatus(subjectId, topicId, status);
          output = {
            updated,
            subjectId,
            topicId,
            status,
            message: updated
              ? `Topic ${topicId} marked as '${status}'.`
              : `Failed to update topic ${topicId}. Subject or topic not found.`,
          };
        } else {
          const syllabi = courseProfileManager.getSyllabus(
            args.subjectId ? String(args.subjectId) : undefined,
          );
          output = { count: syllabi.length, syllabi, message: "Syllabus retrieved." };
        }
        sendToClient({ type: "study_event", event: "syllabus_managed", data: output });

      } else if (fc.name === "researchStudyTopic") {
        const topic = String(args.topic || "");
        const subject = args.subject as string | undefined;
        const maxResults = args.maxResults ? Number(args.maxResults) : 4;
        const result = await studyResearchEngine.researchStudyTopic(topic, { subject, maxResults });
        output = result;
        sendToClient({ type: "study_event", event: "study_topic_researched", data: output });

      } else if (fc.name === "discoverStudyVideos") {
        const topic = String(args.topic || "");
        const subject = args.subject as string | undefined;
        const maxResults = args.maxResults ? Number(args.maxResults) : 4;
        const result = await studyResearchEngine.discoverStudyVideos(topic, { subject, maxResults });
        output = result;
        sendToClient({ type: "study_event", event: "study_videos_discovered", data: output });

      } else if (fc.name === "analyzePreviousQuestions") {
        const paperTitle = args.paperTitle as string | undefined;
        const rawText = args.rawText as string | undefined;
        const analysis = await studyResearchEngine.analyzePreviousQuestions({ paperTitle, rawText });
        output = analysis;
        sendToClient({ type: "study_event", event: "previous_questions_analyzed", data: output });

      } else if (fc.name === "generatePersonalizedStudyPlan") {
        const dailyHours = args.dailyHours ? Number(args.dailyHours) : 3;
        const targetExamDate = args.targetExamDate as string | undefined;
        const planName = args.planName as string | undefined;
        const plan = courseProfileManager.generateStudyPlan({
          dailyHours,
          targetExamDate,
          planName,
        });
        output = plan;
        sendToClient({ type: "study_event", event: "study_plan_generated", data: output });

      } else if (fc.name === "getStudyRecommendations") {
        let recommendations = studyResearchEngine.getWeakTopicRecommendations();
        if (args.topic) {
          const filterTopic = String(args.topic).toLowerCase();
          recommendations = recommendations.filter((r) =>
            r.topic.toLowerCase().includes(filterTopic),
          );
        }
        output = { count: recommendations.length, recommendations };
        sendToClient({
          type: "study_event",
          event: "study_recommendations_retrieved",
          data: output,
        });

      } else if (fc.name === "manageDailyStudySession") {
        const action = (args.action as string) || "get";
        const date = args.date as string | undefined;

        if (action === "create") {
          const session = courseProfileManager.createOrGetDailySession(date);
          output = {
            session,
            message: `Daily study session initialized with ${session.targets.length} targets.`,
          };
        } else if (action === "update_target") {
          const targetId = String(args.targetId || "");
          const completed = Boolean(args.completed);
          const session = courseProfileManager.updateDailyTarget(targetId, completed, date);
          output = { session, message: `Target '${targetId}' updated.` };
        } else if (action === "complete") {
          const notes = args.notes as string | undefined;
          const session = courseProfileManager.completeDailySession(notes, date);
          output = { session, message: "Daily study session marked as completed!" };
        } else {
          const session =
            courseProfileManager.getDailySession(date) ||
            courseProfileManager.createOrGetDailySession(date);
          output = { session, message: "Daily study session retrieved." };
        }
        sendToClient({ type: "study_event", event: "daily_session_managed", data: output });

      } else if (fc.name === "getAcademicProgress") {
        const summary = courseProfileManager.calculateAcademicProgress();
        output = summary;
        sendToClient({ type: "study_event", event: "academic_progress_retrieved", data: output });
      }

      session.sendToolResponse({
        functionResponses: [{ name: fc.name, response: { output }, id: fc.id }],
      });
    } catch (err: any) {
      const errMsg = sanitizeError(err?.message || "Study tool execution failed.");
      console.error(`[Study Tool] Error executing ${fc.name}:`, errMsg);
      session.sendToolResponse({
        functionResponses: [
          {
            name: fc.name,
            response: { output: { error: errMsg } },
            id: fc.id,
          },
        ],
      });
    }
  }
}


