/**
 * MYRAA — Canonical Intent Resolver
 *
 * Resolves user utterances (English, Hindi, Hinglish) and incoming tool calls
 * into the Canonical Intent Model before any tool execution:
 *   {
 *     intent,
 *     targetDevice,
 *     capability,
 *     entity,
 *     arguments,
 *     contextId,
 *     conversationState,
 *     requiresConfirmation
 *   }
 *
 * Strictly enforces:
 *   1. PLAY_MEDIA never becomes SEARCH_MEDIA or "trending songs".
 *   2. Contextual references ("ye app", "isko", "that one", "first one", "current project")
 *      resolve against ActionContext.
 *   3. Explicit target device cues ("phone par", "laptop par", "PC par", "VS Code me")
 *      bind deterministically to PHONE | DESKTOP | BROWSER | REMOTE_DESKTOP.
 */

import type { SecurityContext } from "../security/SecurityTypes.ts";
import { actionContextManager, parseOrdinalOrIndex } from "./ActionContext.ts";
import { capabilityRegistry } from "./CapabilityRegistry.ts";
import type {
  CanonicalIntent,
  ExecutionContext,
  IntentType,
  SmartTargetMode,
  TargetDevice,
} from "./OrchestratorTypes.ts";

// Generic placeholder queries that must never overwrite an active specific search result on PLAY
const GENERIC_PLACEHOLDER_QUERIES = new Set([
  "trending",
  "trending song",
  "trending songs",
  "trending music",
  "trending video",
  "trending videos",
  "popular songs",
  "top songs",
  "latest songs",
  "music",
  "songs",
  "song",
  "video",
  "youtube",
]);

export class IntentResolver {
  /**
   * Detect whether the user explicitly specified a target device in the utterance or arguments.
   * Returns the explicit target ("PHONE" | "DESKTOP" | "REMOTE_DESKTOP" | "BROWSER") or null if implicit.
   */
  detectExplicitTargetCue(
    text: string,
    explicitArgDevice?: string,
  ): "PHONE" | "DESKTOP" | "REMOTE_DESKTOP" | "BROWSER" | null {
    if (explicitArgDevice) {
      const upper = explicitArgDevice.trim().toUpperCase();
      if (upper === "PHONE" || upper === "MOBILE" || upper === "ANDROID") return "PHONE";
      if (upper === "REMOTE_DESKTOP") return "REMOTE_DESKTOP";
      if (upper === "BROWSER" || upper === "WEB") return "BROWSER";
      if (upper === "DESKTOP" || upper === "PC" || upper === "LAPTOP") return "DESKTOP";
    }

    const lower = (text || "").toLowerCase();

    if (
      /\b(phone\s+par|phone\s+me|phone\s+mein|phone\s+pe|mere\s+mobile|mere\s+phone|mobile\s+me|mobile\s+mein|mobile\s+par|mobile\s+pe|on\s+my\s+phone|on\s+phone|in\s+my\s+phone|in\s+phone|on\s+mobile|in\s+mobile|android\s+par|android\s+me|android\s+mein)\b/i.test(
        lower,
      )
    ) {
      return "PHONE";
    }

    if (/\b(remote\s+desktop|remote\s+pc)\b/i.test(lower)) {
      return "REMOTE_DESKTOP";
    }

    if (
      /\b(laptop\s+par|laptop\s+me|laptop\s+mein|laptop\s+pe|pc\s+par|pc\s+me|pc\s+mein|pc\s+pe|desktop\s+par|desktop\s+me|desktop\s+mein|desktop\s+pe|computer\s+par|computer\s+me|computer\s+mein|on\s+laptop|in\s+laptop|on\s+pc|on\s+desktop|in\s+desktop|vs\s*code\s+me|vs\s*code\s+mein|vscode\s+me|vscode\s+mein|in\s+vs\s*code|in\s+vscode)\b/i.test(
        lower,
      )
    ) {
      return "DESKTOP";
    }

    if (/\b(browser\s+me|browser\s+mein|browser\s+par|in\s+browser|youtube\s+par|youtube\s+pe|on\s+youtube)\b/i.test(lower)) {
      return "BROWSER";
    }

    return null;
  }

  /**
   * Detect explicit target device from natural language utterance or arguments.
   */
  resolveTargetDevice(
    text: string,
    defaultDevice: TargetDevice = "DESKTOP",
    secContext?: SecurityContext,
    explicitArgDevice?: string,
  ): TargetDevice {
    if (explicitArgDevice && explicitArgDevice.trim().toUpperCase() === "CURRENT_DEVICE") {
      return "CURRENT_DEVICE";
    }

    const explicitCue = this.detectExplicitTargetCue(text, explicitArgDevice);
    if (explicitCue) {
      return explicitCue;
    }

    const lower = (text || "").toLowerCase();
    if (/\b(file\s+explorer)\b/i.test(lower)) {
      return secContext && !secContext.isLocal ? "DESKTOP" : "DESKTOP";
    }

    return defaultDevice;
  }

  /**
   * Phase 5 — Smart Target Mode resolver:
   * Resolves every request into PHONE | DESKTOP | CURRENT_DEVICE | REMOTE_DESKTOP.
   *   - "Phone mein WhatsApp kholo" -> "PHONE"
   *   - "Laptop par VS Code kholo"  -> "DESKTOP"
   *   - "Remote desktop par..."     -> "REMOTE_DESKTOP"
   *   - "YouTube kholo" / "VS Code kholo" -> "CURRENT_DEVICE"
   */
  resolveSmartTargetMode(
    text: string,
    explicitArgDevice?: string,
  ): SmartTargetMode {
    if (explicitArgDevice) {
      const upper = explicitArgDevice.trim().toUpperCase();
      if (upper === "CURRENT_DEVICE") return "CURRENT_DEVICE";
      if (upper === "PHONE" || upper === "MOBILE" || upper === "ANDROID") return "PHONE";
      if (upper === "REMOTE_DESKTOP") return "REMOTE_DESKTOP";
      if (upper === "DESKTOP" || upper === "PC" || upper === "LAPTOP") return "DESKTOP";
    }

    const explicitCue = this.detectExplicitTargetCue(text, explicitArgDevice);
    if (explicitCue === "PHONE") return "PHONE";
    if (explicitCue === "REMOTE_DESKTOP") return "REMOTE_DESKTOP";
    if (explicitCue === "DESKTOP") return "DESKTOP";

    return "CURRENT_DEVICE";
  }

  /**
   * Check if a query is a generic placeholder like "trending songs".
   */
  isGenericPlaceholderQuery(query: string | undefined | null): boolean {
    if (!query) return true;
    const clean = query.trim().toLowerCase().replace(/\s+/g, " ");
    return GENERIC_PLACEHOLDER_QUERIES.has(clean);
  }

  /**
   * Parse a natural language utterance (English / Hindi / Hinglish) into a CanonicalIntent.
   */
  resolveFromUtterance(
    utterance: string,
    contextId = "default",
    secContext?: SecurityContext,
  ): CanonicalIntent {
    const raw = (utterance || "").trim();
    const lower = raw.toLowerCase().replace(/\s+/g, " ");
    const ctx = actionContextManager.getContext(contextId);
    const snapshot = actionContextManager.getConversationSnapshot(contextId);

    // -------------------------------------------------------------------------
    // A. Multi-Step Desktop Code Workflow Detection
    //    e.g. "VS Code me ye file open karo, code check karo, net par best approach search karo, compare karke batao..."
    // -------------------------------------------------------------------------
    const hasInspectCue = /\b(code\s+check|inspect\s+code|analyze\s+code|code\s+verify|verify\s+it|check\s+karo)\b/i.test(lower);
    const hasCompareOrResearchCue =
      /\b(best\s+approach|best\s+practice|compare|net\s+par|web\s+research|search\s+karo.*compare)\b/i.test(lower);
    if (hasInspectCue && hasCompareOrResearchCue) {
      const targetDevice = this.resolveTargetDevice(raw, "DESKTOP", secContext);
      const fileMatch = raw.match(/(?:file\s+|open\s+)((?:[a-zA-Z]:[\\/])?[a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]+)/i);
      const targetFile = fileMatch?.[1] || ctx.currentFile || "src/App.tsx";
      const wantsUpdate = /\b(update\s+kar\s+do|modify|apply|update\s+it|fix\s+kar\s+do)\b/i.test(lower);
      return {
        intent: wantsUpdate ? "MODIFY_FILE" : "COMPARE_IMPLEMENTATION",
        targetDevice,
        capability: wantsUpdate ? "desktop.modifyFile" : "code.inspect",
        entity: targetFile,
        arguments: {
          filePath: targetFile,
          workflow: "DESKTOP_CODE_WORKFLOW",
          includeResearch: true,
          includeComparison: true,
          proposeModification: wantsUpdate,
          rawRequest: raw,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: wantsUpdate,
      };
    }

    // -------------------------------------------------------------------------
    // B. Media Playback Controls (PAUSE / RESUME / STOP / NEXT / PREVIOUS)
    // -------------------------------------------------------------------------
    if (/^(pause|pause\s+karo|pause\s+kar\s+do|isko\s+pause\s+karo|gaana\s+roko|rok\s+do|pause\s+video|pause\s+music|pause\s+song)$/i.test(lower)) {
      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      return {
        intent: "PAUSE_MEDIA",
        targetDevice,
        capability: "youtube.pause",
        entity: ctx.currentMedia?.title || ctx.selectedResult?.title || null,
        arguments: {
          action: "pause",
          videoId: ctx.currentMedia?.videoId || ctx.selectedResult?.videoId,
          title: ctx.currentMedia?.title || ctx.selectedResult?.title,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    if (/^(resume|resume\s+karo|resume\s+kar\s+do|continue\s+playing|wapas\s+chala\s+do|phir\s+se\s+chalao|unpause)$/i.test(lower)) {
      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      const targetItem = ctx.selectedResult || ctx.searchResults[0] || null;
      return {
        intent: "RESUME_MEDIA",
        targetDevice,
        capability: "youtube.resume",
        entity: ctx.currentMedia?.title || targetItem?.title || null,
        arguments: {
          action: "resume",
          videoId: ctx.currentMedia?.videoId || targetItem?.videoId,
          title: ctx.currentMedia?.title || targetItem?.title,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    if (/^(stop|stop\s+karo|stop\s+playing|gaana\s+band\s+karo|music\s+band\s+karo|video\s+band\s+karo|stop\s+media|stop\s+song)$/i.test(lower)) {
      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      return {
        intent: "STOP_MEDIA",
        targetDevice,
        capability: "youtube.stop",
        entity: ctx.currentMedia?.title || ctx.selectedResult?.title || null,
        arguments: {
          action: "stop",
          videoId: ctx.currentMedia?.videoId || ctx.selectedResult?.videoId,
          title: ctx.currentMedia?.title || ctx.selectedResult?.title,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    if (/^(next|next\s+song|next\s+video|next\s+track|next\s+karo|agla\s+gaana|agla\s+song|agla\s+lagao|skip|skip\s+song)$/i.test(lower)) {
      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      return {
        intent: "NEXT_MEDIA",
        targetDevice,
        capability: "youtube.next",
        entity: ctx.selectedResult?.title || null,
        arguments: {
          action: "next",
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    if (/^(previous|previous\s+song|previous\s+video|previous\s+track|previous\s+karo|pichla\s+gaana|pichla\s+song|prev\s+song)$/i.test(lower)) {
      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      return {
        intent: "PREVIOUS_MEDIA",
        targetDevice,
        capability: "youtube.previous",
        entity: ctx.selectedResult?.title || null,
        arguments: {
          action: "previous",
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // -------------------------------------------------------------------------
    // C. YouTube / Media SEARCH
    //    e.g. "YouTube par [song] search karo", "search [song] on YouTube"
    // -------------------------------------------------------------------------
    const ytSearchMatch =
      raw.match(/^(?:youtube\s+(?:par|pe|mein|me|on)\s+)(.+?)(?:\s+search\s+karo|\s+search\s+kar\s+do|\s+dhundo|\s+search)$/i) ||
      raw.match(/^(?:search\s+(?:for\s+)?)(.+?)(?:\s+on\s+youtube|\s+in\s+youtube|\s+youtube\s+par|\s+youtube\s+pe)$/i) ||
      raw.match(/^(?:youtube\s+search\s+)(.+)$/i);

    if (ytSearchMatch) {
      const query = ytSearchMatch[1]
        .replace(/\b(search\s+karo|search|youtube\s+par|youtube\s+pe|on\s+youtube)\b/gi, "")
        .trim();
      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      return {
        intent: "SEARCH_MEDIA",
        targetDevice,
        capability: "youtube.search",
        entity: query,
        arguments: {
          query,
          engine: "youtube",
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // -------------------------------------------------------------------------
    // D. YouTube / Media PLAY ("Play karo", "isko play karo", "play the first one",
    //    "play that one", "play [song]")
    //    RULE: PLAY must NEVER degrade into "trending songs" or a generic search!
    // -------------------------------------------------------------------------
    const barePlayMatch =
      /^(play|play\s+karo|play\s+kar\s+do|isko\s+play\s+karo|ise\s+play\s+karo|ye\s+play\s+karo|chala\s+do|chalao|isko\s+chalao|bajao|isko\s+bajao|play\s+it|play\s+this|play\s+that|play\s+that\s+one|play\s+this\s+one|wo\s+wala\s+play\s+karo|ye\s+wala\s+play\s+karo)$/i.test(
        lower,
      );

    if (barePlayMatch) {
      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      const selected = ctx.selectedResult || ctx.searchResults[0] || null;
      return {
        intent: "PLAY_MEDIA",
        targetDevice,
        capability: "youtube.play",
        entity: selected?.title || ctx.currentMedia?.title || ctx.currentSearchQuery || null,
        arguments: {
          action: "play",
          videoId: selected?.videoId || ctx.currentMedia?.videoId || null,
          title: selected?.title || ctx.currentMedia?.title || ctx.currentSearchQuery || null,
          url: selected?.url || ctx.currentMedia?.url || null,
          index: selected?.index ?? 0,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // Ordinal / Numeric play: "play the first one", "4th no wala song play karo", "tum 4th no wala sonng play karo", "chautha gaana play karo", "play #4"
    const ordinalPlayMatch =
      lower.match(
        /\b(?:play\s+(?:the\s+)?(\d+(?:st|nd|rd|th)?|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|pehla|doosra|dusra|teesra|tisra|chautha|paanchwa|panchwa|#\d+)(?:\s+no\.?|\s+number)?(?:\s+one|\s+result|\s+video|\s+song|\s+wala|\s+wali)?)\b/i,
      ) ||
      lower.match(
        /\b(\d+(?:st|nd|rd|th)?|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|pehla|doosra|dusra|teesra|tisra|chautha|paanchwa|panchwa|#\d+)\s*(?:no\.?|number)?\s+(?:wala|wali|one|song|gaana|gana|video|result)\s*(?:play\s+karo|play\s+kar\s+do|chalao|chala\s+do|bajao|baja\s+do|lagao|laga\s+do|play)\b/i,
      ) ||
      (parseOrdinalOrIndex(lower) !== null &&
        /\b(play|chalao|chala\s+do|bajao|baja\s+do|lagao|laga\s+do|start)\b/i.test(lower)
        ? [lower, String(parseOrdinalOrIndex(lower)! + 1)]
        : null);

    if (ordinalPlayMatch) {
      const ordToken = ordinalPlayMatch[1].toLowerCase();
      const chosen = actionContextManager.selectMediaResult(contextId, ordToken);
      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      return {
        intent: "PLAY_MEDIA",
        targetDevice,
        capability: "youtube.play",
        entity: chosen?.title || null,
        arguments: {
          action: "play",
          selector: ordToken,
          index: chosen?.index ?? (parseOrdinalOrIndex(ordToken) ?? 0),
          videoId: chosen?.videoId || null,
          title: chosen?.title || null,
          url: chosen?.url || null,
        },
        contextId: ctx.contextId,
        conversationState: actionContextManager.getConversationSnapshot(contextId),
        requiresConfirmation: false,
      };
    }

    // Specific song play: "play [song]" or "[song] play karo" / "YouTube par [song] play karo"
    const specificPlayMatch =
      raw.match(/^(?:youtube\s+(?:par|pe)\s+)?play\s+(.+)$/i) ||
      raw.match(/^(?:youtube\s+(?:par|pe)\s+)?(.+?)\s+(?:play\s+karo|play\s+kar\s+do|bajao|chala\s+do)$/i);

    if (
      specificPlayMatch &&
      !/\b(open\s+karo|kholo|vs\s*code|file|folder|app)\b/i.test(specificPlayMatch[1])
    ) {
      const requestedSong = specificPlayMatch[1]
        .replace(/\b(on\s+youtube|in\s+youtube|youtube\s+par|youtube\s+pe|song|video)\b/gi, "")
        .trim();

      const targetDevice = this.resolveTargetDevice(raw, "BROWSER", secContext);
      // Check if requestedSong matches an existing search result in context
      const existingMatch = actionContextManager.findMatchingMediaResult(contextId, requestedSong);

      if (existingMatch) {
        actionContextManager.selectMediaResult(contextId, existingMatch.index);
        return {
          intent: "PLAY_MEDIA",
          targetDevice,
          capability: "youtube.play",
          entity: existingMatch.title,
          arguments: {
            action: "play",
            index: existingMatch.index,
            videoId: existingMatch.videoId,
            title: existingMatch.title,
            url: existingMatch.url,
            query: requestedSong,
            autoSearchAndPlay: false,
          },
          contextId: ctx.contextId,
          conversationState: actionContextManager.getConversationSnapshot(contextId),
          requiresConfirmation: false,
        };
      }

      // Not in current results -> search [song] and play first result deterministically
      return {
        intent: "PLAY_MEDIA",
        targetDevice,
        capability: "youtube.play",
        entity: requestedSong,
        arguments: {
          action: "play",
          query: requestedSong,
          autoSearchAndPlay: true,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // -------------------------------------------------------------------------
    // E. Open File / Open Project in VS Code
    //    e.g. "VS Code me current project open karo", "isme current project open karo",
    //         "VS Code me ye file open karo", "VS Code me server.ts open karo"
    // -------------------------------------------------------------------------
    if (
      /\b(current\s+project|ye\s+project|this\s+project|workspace)\b/i.test(lower) &&
      /\b(open|kholo|vs\s*code|vscode|isme)\b/i.test(lower)
    ) {
      const targetDevice = this.resolveTargetDevice(raw, "DESKTOP", secContext);
      const projectPath = ctx.currentProject || ctx.currentWorkspace || process.cwd();
      return {
        intent: "OPEN_FOLDER",
        targetDevice,
        capability: "desktop.openApplication",
        entity: projectPath,
        arguments: {
          name: "vscode",
          path: projectPath,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    if (
      (/\b(vs\s*code|vscode)\b/i.test(lower) && /\b(file|open|kholo)\b/i.test(lower)) ||
      /\b(ye\s+file\s+open\s+karo|open\s+this\s+file)\b/i.test(lower)
    ) {
      const targetDevice = this.resolveTargetDevice(raw, "DESKTOP", secContext);
      const explicitFileMatch = raw.match(/((?:[a-zA-Z]:[\\/])?[a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,8})/);
      const resolvedFile = explicitFileMatch?.[1] || ctx.currentFile;
      if (resolvedFile) {
        return {
          intent: "OPEN_FILE",
          targetDevice,
          capability: "desktop.openFile",
          entity: resolvedFile,
          arguments: {
            path: resolvedFile,
            editor: "vscode",
          },
          contextId: ctx.contextId,
          conversationState: snapshot,
          requiresConfirmation: false,
        };
      }
    }

    // -------------------------------------------------------------------------
    // F. Open Application ("VS Code open karo", "File Explorer open karo",
    //    "Chrome open karo", "YouTube open karo", "ye app open karo", "laptop par VS Code kholo")
    // -------------------------------------------------------------------------
    const openAppMatch =
      raw.match(
        /^(?:(?:laptop|pc|desktop|computer|phone|mobile|android|mere\s+mobile|mere\s+phone|remote\s+desktop|remote\s+pc)\s+(?:par|pe|me|mein)\s+)?(.+?)\s+(?:open\s+karo|open\s+kar\s+do|kholo|khol\s+do|chalu\s+karo|launch\s+karo)$/i,
      ) ||
      raw.match(
        /^(?:open|launch|start)\s+(.+?)(?:\s+(?:on|in)\s+(?:my\s+)?(?:laptop|pc|desktop|phone|mobile|remote\s+desktop))?$/i,
      );

    if (openAppMatch) {
      const rawTarget = openAppMatch[1].trim();
      const aliasRes = capabilityRegistry.resolveApplicationAlias(rawTarget, ctx);
      const defaultDev: TargetDevice =
        aliasRes.isWebsiteApp || (aliasRes.canonicalApp && ["youtube", "gmail", "maps", "calendar"].includes(aliasRes.canonicalApp))
          ? "BROWSER"
          : "DESKTOP";
      const targetDevice = this.resolveTargetDevice(raw, defaultDev, secContext);

      return {
        intent: "OPEN_APPLICATION",
        targetDevice,
        capability: "desktop.openApplication",
        entity: aliasRes.canonicalApp || rawTarget,
        arguments: {
          name: aliasRes.canonicalApp || rawTarget,
          rawName: rawTarget,
          fromContext: aliasRes.fromContext,
          isWebsiteApp: aliasRes.isWebsiteApp,
          websiteUrl: aliasRes.websiteUrl,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // -------------------------------------------------------------------------
    // G. Natural-Language Web / Documentation Research Classification
    //    Strictly guarded against false-positives on casual conversation,
    //    greetings, personal questions, jokes, or simple chit-chat.
    // -------------------------------------------------------------------------
    const researchClassification = this._detectNaturalResearchIntent(raw, lower);
    if (researchClassification) {
      return {
        intent: "WEB_RESEARCH",
        targetDevice: "BROWSER",
        capability: "code.research",
        entity: raw,
        arguments: researchClassification,
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // Fallback general intent
    const fallbackDevice = this.resolveTargetDevice(raw, "DESKTOP", secContext);
    return {
      intent: "GENERAL_TOOL",
      targetDevice: fallbackDevice,
      capability: "tool.general",
      entity: raw || null,
      arguments: { rawUtterance: raw },
      contextId: ctx.contextId,
      conversationState: snapshot,
      requiresConfirmation: false,
    };
  }

  /**
   * Detect genuine natural-language research requests while protecting
   * normal conversation / casual chat from unnecessary web research.
   */
  private _detectNaturalResearchIntent(
    raw: string,
    lower: string,
  ): Record<string, unknown> | null {
    if (!raw || raw.trim().length < 6) return null;

    // 1. Explicit exclusion of casual chat, greetings, personal queries, creative writing
    const isCasualChat =
      /^(?:hi|hello|hey|namaste|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you|kya\s+haal|kaise\s+ho|thanks|thank\s+you|bye|ok|okay|nice|cool|lol|haha)[.!?\s]*$/i.test(
        lower,
      ) ||
      /\b(?:tell\s+me\s+a\s+joke|joke\s+sunao|write\s+a\s+poem|my\s+name\s+is|what\s+is\s+my\s+name|remember\s+that\s+i|how\s+was\s+your\s+day|who\s+are\s+you)\b/i.test(
        lower,
      );

    if (isCasualChat) {
      return null;
    }

    // 2. Explicit research signals (EN + Hinglish)
    const hasResearchVerbOrCue =
      /\b(?:research|investigate|look\s+up|fact[\s-]check|verify\s+from|find\s+(?:verified|official)\s+(?:info|docs?|documentation|benchmarks?|evidence|sources?)|compare\s+.+\s+(?:vs\.?|versus|against|with)|official\s+docs?\s+(?:check|dekho|par|me|mein)|docs?\s+check\s+karo|research\s+karo|web\s+par\s+(?:research|verify|check)|cite\s+sources)\b/i.test(
        lower,
      ) ||
      /^(?:research|investigate|benchmark|fact-check)\s+/i.test(lower);

    if (!hasResearchVerbOrCue) {
      return null;
    }

    const depth =
      /\b(?:deep|thorough|comprehensive|detailed|exhaustive|in-depth|full\s+analysis)\b/i.test(lower)
        ? "deep"
        : /\b(?:quick|brief|short|summary|fast)\b/i.test(lower)
          ? "quick"
          : "standard";

    const requireOfficial =
      /\b(?:official\s+docs?|official\s+documentation|official\s+source|primary\s+source|vendor\s+docs?)\b/i.test(
        lower,
      );

    return {
      question: raw.trim(),
      depth,
      requireOfficial,
      scope: requireOfficial ? "official_only" : "web_and_docs",
      maxSources: depth === "deep" ? 8 : depth === "quick" ? 3 : 5,
    };
  }

  /**
   * Resolve and normalize a direct tool call (from Gemini Live, HTTP, or WS) into a CanonicalIntent.
   *
   * Protects against:
   *   1. Gemini calling searchYouTube / browserSearch with "trending songs" when user asked to PLAY
   *      the current search result.
   *   2. Unresolved application aliases or contextual app names ("ye app", "VS Code", "File Explorer")
   *      in openApplication.
   *   3. Missing media item context when browserMediaControl({ action: "play" }) is called.
   */
  resolveFromToolCall(
    toolName: string,
    args: Record<string, unknown> = {},
    contextId = "default",
    secContext?: SecurityContext,
  ): CanonicalIntent {
    const ctx = actionContextManager.getContext(contextId);
    const snapshot = actionContextManager.getConversationSnapshot(contextId);
    const explicitDevice = (args.targetDevice || args.device) as string | undefined;

    // -------------------------------------------------------------------------
    // 1. Application Open (`openApplication`, `openInVsCode`)
    // -------------------------------------------------------------------------
    if (toolName === "openApplication" || toolName === "openInVsCode") {
      const rawAppName =
        toolName === "openInVsCode"
          ? "vscode"
          : String(args.name || args.app || args.app_name || args.appName || "").trim();

      const aliasRes = capabilityRegistry.resolveApplicationAlias(rawAppName, ctx);
      const resolvedApp = aliasRes.canonicalApp || rawAppName.toLowerCase();

      // Determine if opening a file/folder in VS Code
      const targetPath =
        (args.path as string | undefined) ||
        (toolName === "openInVsCode" ? ctx.currentFile || ctx.currentProject || undefined : undefined);

      const targetDevice = this.resolveTargetDevice(
        `${rawAppName} ${String(args.utterance || "")}`,
        "DESKTOP",
        secContext,
        explicitDevice,
      );

      return {
        intent: toolName === "openInVsCode" && targetPath ? "OPEN_FILE" : "OPEN_APPLICATION",
        targetDevice,
        capability: toolName === "openInVsCode" && targetPath ? "desktop.openFile" : "desktop.openApplication",
        entity: resolvedApp || null,
        arguments: {
          ...args,
          name: resolvedApp,
          rawName: rawAppName,
          ...(targetPath ? { path: targetPath } : {}),
          isWebsiteApp: aliasRes.isWebsiteApp,
          websiteUrl: aliasRes.websiteUrl,
          aliasResolved: aliasRes.resolved,
          aliasReason: aliasRes.reason,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // -------------------------------------------------------------------------
    // 2. Open File / Open Folder (`openFile`, `openFolder`)
    // -------------------------------------------------------------------------
    if (toolName === "openFile") {
      const rawPath = String(args.path || args.name || ctx.currentFile || "").trim();
      const targetDevice = this.resolveTargetDevice(rawPath, "DESKTOP", secContext, explicitDevice);
      return {
        intent: "OPEN_FILE",
        targetDevice,
        capability: "desktop.openFile",
        entity: rawPath || null,
        arguments: {
          ...args,
          path: rawPath,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    if (toolName === "openFolder") {
      const rawPath = String(args.path || args.name || ctx.currentProject || ctx.currentWorkspace || "").trim();
      const targetDevice = this.resolveTargetDevice(rawPath, "DESKTOP", secContext, explicitDevice);
      return {
        intent: "OPEN_FOLDER",
        targetDevice,
        capability: "desktop.openFolder",
        entity: rawPath || null,
        arguments: {
          ...args,
          path: rawPath,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // -------------------------------------------------------------------------
    // 3. YouTube & Media Search (`searchYouTube`, `browserSearch`)
    //    CRITICAL GUARD: If Gemini tries to search "trending songs" while
    //    context ALREADY has searchResults from a user query, intercept it as PLAY_MEDIA!
    // -------------------------------------------------------------------------
    if (toolName === "searchYouTube" || toolName === "browserSearch") {
      const rawQuery = String(args.query || args.q || "").trim();
      const targetDevice = this.resolveTargetDevice(rawQuery, "BROWSER", secContext, explicitDevice);

      if (this.isGenericPlaceholderQuery(rawQuery) && ctx.searchResults.length > 0) {
        const selected = ctx.selectedResult || ctx.searchResults[0];
        return {
          intent: "PLAY_MEDIA",
          targetDevice,
          capability: "youtube.play",
          entity: selected.title,
          arguments: {
            action: "play",
            videoId: selected.videoId,
            title: selected.title,
            url: selected.url,
            index: selected.index,
            interceptedGenericSearch: rawQuery,
          },
          contextId: ctx.contextId,
          conversationState: snapshot,
          requiresConfirmation: false,
        };
      }

      return {
        intent: "SEARCH_MEDIA",
        targetDevice,
        capability: "youtube.search",
        entity: rawQuery || null,
        arguments: {
          ...args,
          query: rawQuery,
          engine: "youtube",
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // -------------------------------------------------------------------------
    // 4. Media Playback Controls (`browserMediaControl`, `browserClick` on video)
    // -------------------------------------------------------------------------
    if (toolName === "browserMediaControl" || toolName === "desktopBrowserMediaControl") {
      const rawAction = String(args.action || "play").toLowerCase().trim();
      const targetDevice = this.resolveTargetDevice(rawAction, "BROWSER", secContext, explicitDevice);

      // Map action to canonical IntentType & capability
      let intent: IntentType = "PLAY_MEDIA";
      let capability = "youtube.play";
      if (rawAction === "pause") {
        intent = "PAUSE_MEDIA";
        capability = "youtube.pause";
      } else if (rawAction === "resume") {
        intent = "RESUME_MEDIA";
        capability = "youtube.resume";
      } else if (rawAction === "stop") {
        intent = "STOP_MEDIA";
        capability = "youtube.stop";
      } else if (rawAction === "next" || rawAction === "skip") {
        intent = "NEXT_MEDIA";
        capability = "youtube.next";
      } else if (rawAction === "previous" || rawAction === "prev") {
        intent = "PREVIOUS_MEDIA";
        capability = "youtube.previous";
      }

      // Check user's latest spoken utterance for ordinal ("3 wala play karo", "9th no pe jo song")
      const recentUtterance = (args._userUtterance as string) || actionContextManager.getLastUserUtterance(contextId);
      const utteranceIdx = recentUtterance ? parseOrdinalOrIndex(recentUtterance) : null;

      // Determine requested selector or index
      let requestedSelector: string | number | undefined = undefined;
      if (args.songNumber !== undefined && args.songNumber !== null) {
        const sNum = parseInt(String(args.songNumber), 10);
        if (!isNaN(sNum) && sNum >= 1) {
          requestedSelector = sNum - 1; // 1-based songNumber to 0-based index
        }
      } else if (args.selector !== undefined && args.selector !== null && String(args.selector).trim()) {
        requestedSelector = String(args.selector).trim();
      } else if (typeof args.index === "number" && !isNaN(args.index)) {
        // If Gemini passed index: 0 but user explicitly said e.g. "3 wala" or "9th no", prefer utteranceIdx!
        if (args.index === 0 && utteranceIdx !== null && utteranceIdx > 0) {
          requestedSelector = utteranceIdx;
        } else {
          requestedSelector = args.index;
        }
      } else if (rawAction === "play" && typeof args.value === "number" && args.value >= 1 && args.value <= 50) {
        // Fallback when old schema passed song number in value
        requestedSelector = args.value - 1;
      } else if (utteranceIdx !== null) {
        requestedSelector = utteranceIdx;
      }

      // Resolve target media item from context or selector
      let targetItem = ctx.selectedResult || ctx.searchResults[0] || null;
      let effectiveIndex: number | undefined = undefined;

      if (requestedSelector !== undefined) {
        const parsed = parseOrdinalOrIndex(requestedSelector);
        if (parsed !== null) {
          effectiveIndex = parsed;
        }
        targetItem =
          actionContextManager.selectMediaResult(
            contextId,
            requestedSelector,
          ) || targetItem;
      } else if (typeof args.query === "string" && args.query.trim()) {
        const matched = actionContextManager.findMatchingMediaResult(contextId, args.query);
        if (matched) {
          targetItem = matched;
        }
      }

      const finalIndex =
        effectiveIndex !== undefined
          ? effectiveIndex
          : (typeof args.index === "number"
            ? args.index
            : (targetItem?.index ?? 0));

      // Ensure targetItem truly matches finalIndex if a specific ordinal/index was requested
      if (effectiveIndex !== undefined) {
        if (!targetItem || targetItem.index !== finalIndex) {
          if (ctx.searchResults && ctx.searchResults[finalIndex]) {
            targetItem = ctx.searchResults[finalIndex];
          } else {
            targetItem = null;
          }
        }
      }

      const resolvedVideoId = (args.videoId as string) || targetItem?.videoId || (effectiveIndex === undefined ? ctx.currentMedia?.videoId : null) || null;
      const resolvedTitle = (args.title as string) || targetItem?.title || (effectiveIndex === undefined ? ctx.currentMedia?.title : null) || null;
      const resolvedUrl = (args.url as string) || targetItem?.url || (effectiveIndex === undefined ? ctx.currentMedia?.url : null) || null;

      return {
        intent,
        targetDevice,
        capability,
        entity:
          (args.title as string) ||
          targetItem?.title ||
          ctx.currentMedia?.title ||
          (args.query as string) ||
          null,
        arguments: {
          ...args,
          action: rawAction === "skip" ? "next" : rawAction,
          selector: effectiveIndex !== undefined ? `${finalIndex + 1}th` : (args.selector ? String(args.selector) : undefined),
          songNumber: finalIndex + 1,
          videoId: resolvedVideoId,
          title: resolvedTitle,
          url: resolvedUrl,
          index: finalIndex,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    if (toolName === "browserClick" || toolName === "desktopBrowserClick") {
      const selector = String(args.selector || "").trim();
      const targetDevice = this.resolveTargetDevice(selector, "BROWSER", secContext, explicitDevice);

      // Check user's latest spoken utterance for ordinal override
      const recentUtterance = (args._userUtterance as string) || actionContextManager.getLastUserUtterance(contextId);
      const utteranceIdx = recentUtterance ? parseOrdinalOrIndex(recentUtterance) : null;

      const isMediaClick =
        selector.startsWith("video-") ||
        selector.startsWith("search-result-") ||
        selector === "play-button" ||
        selector === "pause-button" ||
        parseOrdinalOrIndex(selector) !== null ||
        (utteranceIdx !== null && (selector === "play-button" || selector === "video-0" || selector === "1st")) ||
        /^(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|pehla|dusra|teesra|chautha|paanchwa|\d+(?:st|nd|rd|th)?|#\d+|\d+)$/i.test(selector);

      if (isMediaClick) {
        if (selector === "pause-button") {
          return {
            intent: "PAUSE_MEDIA",
            targetDevice,
            capability: "youtube.pause",
            entity: ctx.currentMedia?.title || ctx.selectedResult?.title || null,
            arguments: { ...args, action: "pause" },
            contextId: ctx.contextId,
            conversationState: snapshot,
            requiresConfirmation: false,
          };
        }

        // If selector was generic but user said "3 wala" or "9th no", use utteranceIdx
        const effectiveSelector =
          (utteranceIdx !== null && (selector === "play-button" || selector === "video-0" || selector === "1st"))
            ? utteranceIdx
            : selector;

        const parsedSel = parseOrdinalOrIndex(effectiveSelector);
        const chosen = actionContextManager.selectMediaResult(contextId, effectiveSelector);
        const chosenIdx = parsedSel !== null ? parsedSel : (chosen?.index ?? 0);

        return {
          intent: "PLAY_MEDIA",
          targetDevice,
          capability: "youtube.play",
          entity: chosen?.title || (args.description as string) || selector,
          arguments: {
            ...args,
            action: "play",
            selector: String(effectiveSelector),
            videoId: chosen?.videoId || (selector.startsWith("video-") ? selector.slice(6) : null),
            title: chosen?.title || (args.description as string) || null,
            url: chosen?.url || null,
            index: chosenIdx,
          },
          contextId: ctx.contextId,
          conversationState: actionContextManager.getConversationSnapshot(contextId),
          requiresConfirmation: false,
        };
      }
    }

    // -------------------------------------------------------------------------
    // 5. Open Website / Browser Open (`browserOpen`, `openWebsite`)
    // -------------------------------------------------------------------------
    if (toolName === "browserOpen" || toolName === "openWebsite" || toolName === "desktopBrowserOpen") {
      const rawUrl = String(args.url || args.name || "").trim();
      const targetDevice = this.resolveTargetDevice(rawUrl, "BROWSER", secContext, explicitDevice);
      return {
        intent: "OPEN_WEBSITE",
        targetDevice,
        capability: "browser.openUrl",
        entity: rawUrl || null,
        arguments: {
          ...args,
          url: rawUrl,
        },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    // -------------------------------------------------------------------------
    // 6. Code Inspection, Research, and File Modification
    // -------------------------------------------------------------------------
    if (toolName === "readFile" || toolName === "read_file") {
      const filePath = String(args.path || ctx.currentFile || "").trim();
      const targetDevice = this.resolveTargetDevice(filePath, "DESKTOP", secContext, explicitDevice);
      return {
        intent: "INSPECT_CODE",
        targetDevice,
        capability: "desktop.readFile",
        entity: filePath || null,
        arguments: { ...args, path: filePath },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    if (
      toolName === "researchWeb" ||
      toolName === "fetchOfficialDocs" ||
      toolName === "readUrl" ||
      toolName === "queryKnowledgeBase" ||
      toolName === "checkFreshness"
    ) {
      const query = String(args.query || args.topic || args.technology || args.url || "").trim();
      const targetDevice = this.resolveTargetDevice(query, "BROWSER", secContext, explicitDevice);
      return {
        intent: "WEB_RESEARCH",
        targetDevice,
        capability: "code.research",
        entity: query || null,
        arguments: { ...args },
        contextId: ctx.contextId,
        conversationState: snapshot,
        requiresConfirmation: false,
      };
    }

    const meta = capabilityRegistry.getCapabilityMetadata(toolName);
    const resolvedTarget = this.resolveTargetDevice(
      toolName,
      meta.target,
      secContext,
      explicitDevice,
    );

    return {
      intent: meta.confirmationRequired ? "MODIFY_FILE" : "GENERAL_TOOL",
      targetDevice: resolvedTarget,
      capability: meta.capability,
      entity: (args.path || args.name || args.query || args.app || null) as string | null,
      arguments: { ...args },
      contextId: ctx.contextId,
      conversationState: snapshot,
      requiresConfirmation: meta.confirmationRequired,
    };
  }
}

export const intentResolver = new IntentResolver();
