/**
 * MYRAA — Phase 18: Adaptive Personal Brain
 * Learning Signal Detector
 *
 * Detects implicit and explicit learning signals from user input across
 * English, Hindi, and Hinglish. Identifies corrections, preference statements,
 * communication style adjustments, coding preferences, UI choices, and temporary TTL qualifiers.
 *
 * Enforces Rule: "Never silently invent memories."
 * Only authentic signals matching verified patterns will produce a LearningSignal.
 */

import type {
  CognitiveCategory,
  LearningIntentClassification,
  LearningSignal,
} from "./CognitiveTypes.ts";

const UNTRUSTED_BLOCK_RE =
  /<<<\s*UNTRUSTED[^>]*>>>[\s\S]*?(?:<<<\s*\/\s*UNTRUSTED[^>]*>>>|$)/gi;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const BLOCKQUOTE_LINE_RE = /^\s*>.*$/gm;
const DOUBLE_QUOTED_RE = /"[^"\n]{2,}"|“[^”\n]{2,}”/g;
const SINGLE_QUOTED_RE = /(?:^|(?<=[\s(]))(?:'[^'\n]{3,}'|‘[^’\n]{3,}’)(?=$|[\s.,!?;:)])/g;
const INLINE_BACKTICK_RE = /`[^`\n]{2,}`/g;

const NEGATED_LEARNING_RE =
  /(?:\b(?:don't|do not|never|avoid|skip|not)\s+(?:remember|learn|save|store|persist|add\s+(?:this|that|it)\s+to\s+(?:my\s+)?(?:memory|preferences|rules|knowledge))\b|\b(?:yaad|save|learn|store|add)\s+mat\s+(?:rakh(?:na|o|lo)?|kar(?:na|o|lo)?)\b|\bmat\s+(?:yaad\s+rakh|learn\s+kar|save\s+kar|store\s+kar)\b|(?:याद\s+मत\s+रख|सेव\s+मत\s+कर|मत\s+सीख))/iu;

const AMBIGUOUS_LEARNING_HEDGE_RE =
  /\b(?:maybe|perhaps|possibly|probably|might(?:\s+want\s+to)?|could\s+possibly|not\s+sure\s+(?:if|whether)|shayad|ho\s+sakta(?:\s+hai)?)\b|शायद/iu;

const LEARNING_HISTORY_RE =
  /(?:\b(?:learning|learned|knowledge|memory)\s+(?:history|audit|log|logs|timeline)\b|\bwhat\s+(?:have|did)\s+you\s+(?:learn(?:ed)?|remember(?:ed)?)\s+(?:about\s+me|so\s+far|from\s+me|for\s+(?:this\s+project|my\s+preferences|me))\b|\b(?:show|view|list|display|get|inspect)\s+(?:me\s+)?(?:my\s+|all\s+)?(?:learned\s+(?:rules|preferences|facts|decisions|instructions|knowledge)|what\s+you\s+(?:remember|learned))\b|(?:learning|memory|learned)\s+history\s+(?:dikhao|batao|dekho|show\s+karo)|(?:tumne|aapne|myra+?)\s+kya(?:\s+kya)?\s+(?:seekha|learn\s+kiya|yaad\s+rakha)|(?:mere|meri)\s+(?:learned|seekhi\s+hui|yaad\s+rakhi\s+hui)\s+(?:rules|preferences|baatein|knowledge|memories)\s+(?:dikhao|batao|list\s+karo)|(?:लर्निंग\s+हिस्ट्री|मेमोरी\s+हिस्ट्री|सीखी\s+हुई\s+बातें|क्या\s+याद\s+रखा))/iu;

const KNOWLEDGE_ROLLBACK_RE =
  /(?:\b(?:rollback|roll\s+back|revert|undo|restore\s+(?:the\s+)?(?:previous|prior|earlier)\s+version\s+of)\s+(?:(?:my|the|this|that)\s+)?(?:(?:last|latest|previous|prior|recent)\s+)?(?:learned\s+(?:knowledge|rules?|preferences?|facts?|decisions?)|knowledge|memory|memories|preferences?|rules?|decisions?|updates?)\b|\bundo\s+(?:what\s+you\s+(?:just\s+)?(?:learned|remembered)|that\s+learning)\b|(?:knowledge|memory|memories|preferences?|rules?|decisions?|learned(?:\s+rule)?|update)\s+(?:ko\s+)?(?:rollback|revert|undo|wapas\s+purane?\s+version\s+pe\s+lao|pichhle?\s+version\s+(?:pe\s+lao|wapas\s+karo))|(?:pichhla|purana)\s+version\s+(?:wapas|restore)\s+(?:lao|karo).*(?:memory|knowledge|rule|preference)|(?:(?:जो\s+(?:अभी\s+)?सीखा|मेमोरी|नियम|प्रिफरेंस).*(?:रोलबैक|वापस|रिवर्ट|अंडू)|(?:रोलबैक|रिवर्ट).*(?:मेमोरी|नियम|ज्ञान|लर्निंग)))/iu;

const KNOWLEDGE_UPDATE_RE =
  /(?:\b(?:update|change|modify|replace|revise|correct)\s+(?:what\s+you\s+(?:know|learned|remember)|(?:(?:my|the|this|that)\s+)?(?:stored\s+|existing\s+|saved\s+|learned\s+|current\s+)?(?:\w+\s+)?(?:preference|preferences|rule|rules|knowledge|decision|decisions|architecture\s+decision|fact|facts|instruction|instructions|workflow|workflows|memory|memories))\b|(?:purana|purani|existing|saved|mera|meri)\s+(?:\w+\s+)?(?:rule|preference|knowledge|decision|memory|baat|workflow)\s+(?:ko\s+)?(?:update|change|badal|modify)\s*(?:karo|kardo|kar\s+do|karna)|(?:jo\s+(?:yaad|seekha|save)\s+(?:hai|rakha\s+hai))\s+(?:use|usse)\s+(?:update|badal|change)\s*(?:karo|do)|(?:नियम|प्रिफरेंस|मेमोरी|जानकारी|फैसले)\s+को\s+(?:अपडेट|बदल|संशोधित)\s*(?:करो|कर\s+दो|करें))/iu;

const EXPLICIT_PERSISTENT_LEARNING_RE =
  /(?:\b(?:learn|save|store|persist)\s+(?:this|that|these|those|the\s+following)\s*(?:rules?|preferences?|facts?|concepts?|decisions?|architecture\s+decisions?|workflows?|procedures?|patterns?|conventions?|instructions?|knowledge)?\b|\bremember\s+(?:this|that|these|those)\s*(?:rules?|preferences?|facts?|concepts?|decisions?|architecture\s+decisions?|workflows?|procedures?|instructions?|knowledge|permanently|always|forever)?(?=\s*:|\s+permanently|\s+always|\s+forever|\s+that\b|\s*[-–—])|\bremember\s+(?:this|that|these|those)\s+(?:rules?|preferences?|facts?|concepts?|decisions?|architecture\s+decisions?|workflows?|procedures?|instructions?|knowledge)\b|\b(?:remember\s+permanently|permanently\s+remember|always\s+remember\s+that|never\s+forget\s+that|make\s+a\s+permanent\s+note)\b|\badd\s+(?:this|that|these|those)\s+to\s+my\s+(?:coding\s+)?(?:preferences|rules|knowledge(?:\s+base)?|memory|brain|notes)\b|\bsave\s+(?:this|that|these|those)\s+(?:to|in)\s+(?:my\s+)?(?:memory|preferences|knowledge|brain)\b|\bkeep\s+(?:this|that|these|those)\s+in\s+mind\s+(?:permanently|always|for\s+(?:the\s+)?future)\b|(?:ye|yeh|ise|isse|is\s+(?:rule|preference|decision|architecture\s+decision|workflow|fact|baat|niyam)\s+ko)\s*(?:hamesha|permanently|future\s+ke\s+liye)?\s*(?:yaad\s+rakh(?:na|o|lo)|learn\s+kar(?:o|lo)|save\s+kar(?:o|lo)|add\s+kar(?:o|lo)|note\s+kar(?:o|lo))|(?:hamesha|permanently)\s+yaad\s+rakh(?:na|o|lo)|(?:apni\s+)?(?:coding\s+)?(?:preferences|memory|rules|brain)\s+me\s+(?:add|save)\s+kar(?:o|lo)|(?:इसे|यह\s+(?:नियम|बात|फैसला|प्रिफरेंस)|इस\s+नियम\s+को)\s*(?:हमेशा\s*(?:के\s+लिए\s*)?)?(?:याद\s+रख(?:ो|ना|ें)|सीख(?:ो|ें)|सेव\s+कर(?:ो|ें)))/iu;

const TEMP_LEARNING_ACTION_OR_RULE_RE =
  /(?:\b(?:remember|follow|apply|use|treat|keep|prefer|speak|respond|output|set|enable|disable|skip|ignore|yaad|karo|rakh|rakho|bolo|maano|लगू|याद|रखो|बोलो|मानो)\b)/iu;

const TASK_INSTRUCTION_RE =
  /^\s*(?:please\s+)?(?:write|fix|refactor|debug|create|generate|run|execute|check|open|close|search|find|convert|format|translate|list|review|audit|test|build|deploy|analyze|compare|sort|extract|read|explain|summarize|samjhao|likho|banao|dikhao|nikalo|check\s+karo|open\s+karo|band\s+karo|refactor\s+karo|fix\s+karo)\b/i;

const QUESTION_START_RE =
  /^\s*(?:what|why|how|when|where|who|which|whose|whom|should\s+i|could\s+i|would\s+i|can\s+you|could\s+you|would\s+you|do\s+you|did\s+you|does|is\s+there|is\s+it|are\s+we|are\s+you|kya|kaise|kab|kahan|kaun|kyun|क्या|कैसे|कब|क्यों|कौन)\b/iu;

export class LearningSignalDetector {
  /**
   * Removes quoted passages, markdown blockquotes/code blocks, and untrusted delimiters
   * so embedded learning text inside pasted docs or quotes never self-triggers learning.
   */
  private _stripQuotedAndUntrustedSegments(raw: string): {
    outsideQuotes: string;
    hadQuotedText: boolean;
    hadUntrustedDelimiter: boolean;
  } {
    let hadUntrustedDelimiter = false;
    let hadQuotedText = false;

    let clean = raw;
    const afterUntrustedBlock = clean.replace(UNTRUSTED_BLOCK_RE, " ");
    if (afterUntrustedBlock !== clean) {
      hadUntrustedDelimiter = true;
      clean = afterUntrustedBlock;
    }
    if (/<<<\s*\/?\s*UNTRUSTED[^>]*>>>/i.test(raw)) {
      hadUntrustedDelimiter = true;
      clean = clean.replace(/<<<\s*\/?\s*UNTRUSTED[^>]*>>>/gi, " ");
    }
    const stripQuoted = (re: RegExp) => {
      const next = clean.replace(re, " ");
      if (next !== clean) {
        hadQuotedText = true;
        clean = next;
      }
    };
    stripQuoted(FENCED_CODE_RE);
    stripQuoted(BLOCKQUOTE_LINE_RE);
    stripQuoted(DOUBLE_QUOTED_RE);
    stripQuoted(SINGLE_QUOTED_RE);
    stripQuoted(INLINE_BACKTICK_RE);

    return {
      outsideQuotes: clean.replace(/\s+/g, " ").trim(),
      hadQuotedText,
      hadUntrustedDelimiter,
    };
  }

  private _extractStatementPayload(raw: string): string {
    const colonIdx = raw.indexOf(":");
    if (colonIdx >= 0 && colonIdx < raw.length - 2) {
      const prefix = raw.slice(0, colonIdx);
      const rest = raw.slice(colonIdx + 1).trim();
      if (
        rest.length >= 3 &&
        /(?:learn|remember|rule|preference|decision|session|temporarily|update|change|yaad|add|save|नियम|याद)/iu.test(
          prefix,
        )
      ) {
        return rest;
      }
    }
    const commaMatch = raw.match(
      /^(?:for this session(?: only)?|until this task ends|for this task only|temporarily(?:\s+follow\s+this\s+rule)?|sirf is session ke liye|is session ke liye|abhi ke liye|sirf aaj ke liye)\s*[,:-]\s*(.+)$/iu,
    );
    if (commaMatch && commaMatch[1] && commaMatch[1].trim().length >= 3) {
      return commaMatch[1].trim();
    }
    return raw.trim();
  }

  /**
   * Classifies an utterance deterministically into one of the 7 Phase 14.2 learning intents.
   * Never invokes an LLM and never allows quoted/untrusted text to trigger learning.
   */
  public classifyLearningIntent(utterance: string): LearningIntentClassification {
    if (!utterance || typeof utterance !== "string" || utterance.trim().length < 3) {
      return {
        intent: "normal_chat",
        confidence: 1.0,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: false,
        ambiguous: false,
        matchedTriggers: [],
        signal: null,
        reason: "Empty or too-short utterance treated as normal chat.",
      };
    }

    const trimmed = utterance.trim();
    const { outsideQuotes, hadQuotedText, hadUntrustedDelimiter } =
      this._stripQuotedAndUntrustedSegments(trimmed);
    const outsideLower = outsideQuotes.toLowerCase();

    const rawHadLearningWords =
      EXPLICIT_PERSISTENT_LEARNING_RE.test(trimmed) ||
      KNOWLEDGE_UPDATE_RE.test(trimmed) ||
      this._detectSignalUnchecked(trimmed.toLowerCase(), trimmed) !== null;

    if (outsideLower.length < 3) {
      return {
        intent: "normal_chat",
        confidence: 0.95,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: (hadQuotedText || hadUntrustedDelimiter) && rawHadLearningWords,
        ambiguous: false,
        matchedTriggers: [],
        signal: null,
        reason: "Utterance contained only quoted or untrusted text outside active commands.",
      };
    }

    // Guard 1: Explicitly negated learning ("don't remember this", "yaad mat rakhna")
    if (NEGATED_LEARNING_RE.test(outsideLower)) {
      return {
        intent: "normal_chat",
        confidence: 0.95,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: false,
        ambiguous: false,
        matchedTriggers: ["negated_learning"],
        signal: null,
        reason: "User explicitly negated saving or remembering this statement.",
      };
    }

    // Guard 2: Ambiguous / hedged learning statements ("maybe remember this later")
    if (
      AMBIGUOUS_LEARNING_HEDGE_RE.test(outsideLower) &&
      (EXPLICIT_PERSISTENT_LEARNING_RE.test(outsideLower) ||
        KNOWLEDGE_UPDATE_RE.test(outsideLower) ||
        /\b(?:remember|learn|save|update|yaad|seekh)\b/i.test(outsideLower))
    ) {
      return {
        intent: "normal_chat",
        confidence: 0.4,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: false,
        ambiguous: true,
        matchedTriggers: ["ambiguous_hedge"],
        signal: null,
        reason: "Learning language was hedged/ambiguous; conservatively treated as normal chat.",
      };
    }

    // 1. Read-only Learning History requests
    if (LEARNING_HISTORY_RE.test(outsideLower)) {
      return {
        intent: "learning_history",
        confidence: 0.95,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: false,
        ambiguous: false,
        matchedTriggers: ["learning_history"],
        signal: null,
        reason: "User requested read-only learning or memory history.",
      };
    }

    // 2. Knowledge Rollback requests (recognized, deferred to Phase 14.5)
    if (KNOWLEDGE_ROLLBACK_RE.test(outsideLower)) {
      return {
        intent: "knowledge_rollback",
        confidence: 0.95,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: false,
        ambiguous: false,
        matchedTriggers: ["knowledge_rollback"],
        signal: null,
        reason: "User requested knowledge/memory rollback (deferred to Phase 14.5).",
      };
    }

    const ttlInfo = this._detectTtl(outsideLower);
    const outsideSignal = this._detectSignalUnchecked(outsideLower, trimmed);
    const isInterrogative =
      QUESTION_START_RE.test(outsideLower) && trimmed.endsWith("?") && !outsideLower.includes(":");
    const isPlainQuestion =
      isInterrogative ||
      (trimmed.endsWith("?") &&
        !outsideSignal &&
        !EXPLICIT_PERSISTENT_LEARNING_RE.test(outsideLower) &&
        !KNOWLEDGE_UPDATE_RE.test(outsideLower));

    if (isPlainQuestion) {
      return {
        intent: "normal_chat",
        confidence: 0.92,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: (hadQuotedText || hadUntrustedDelimiter) && rawHadLearningWords,
        ambiguous: false,
        matchedTriggers: ["question"],
        signal: null,
        reason: "Normal question creates zero learning proposals.",
      };
    }

    // 3. Temporary session-only learning
    if (
      ttlInfo.isTemporary &&
      (outsideSignal !== null ||
        ttlInfo.isExplicitSessionScope === true ||
        EXPLICIT_PERSISTENT_LEARNING_RE.test(outsideLower) ||
        TEMP_LEARNING_ACTION_OR_RULE_RE.test(outsideLower)) &&
      !trimmed.endsWith("?")
    ) {
      const effectiveTtl = ttlInfo.ttlMs ?? 60 * 60 * 1000;
      const statement = this._extractStatementPayload(trimmed);
      return {
        intent: "temporary_learning",
        confidence: 0.94,
        isExplicitLearningRequest: true,
        isTemporary: true,
        ttlMs: effectiveTtl,
        quotedOrUntrustedSuppressed: false,
        ambiguous: false,
        matchedTriggers: ["temporary_learning", ttlInfo.matchedQualifier || "ttl"],
        signal: outsideSignal
          ? { ...outsideSignal, isTemporary: true, ttlMs: effectiveTtl }
          : null,
        extractedStatement: statement,
        reason: "Explicit session-only or temporary learning routed to RAM-only storage.",
      };
    }

    // 4. Knowledge Update requests
    if (KNOWLEDGE_UPDATE_RE.test(outsideLower)) {
      return {
        intent: "knowledge_update",
        confidence: 0.92,
        isExplicitLearningRequest: true,
        isTemporary: false,
        quotedOrUntrustedSuppressed: false,
        ambiguous: false,
        matchedTriggers: ["knowledge_update"],
        signal: outsideSignal,
        extractedStatement: this._extractStatementPayload(trimmed),
        reason: outsideSignal
          ? "Explicit update matched supported preference rule."
          : "Explicit knowledge update classified without arbitrary unsupported mutation.",
      };
    }

    // 5. Explicit Persistent Learning requests (Phase 14 triggers OR Phase 18 deterministic patterns)
    if (EXPLICIT_PERSISTENT_LEARNING_RE.test(outsideLower) || outsideSignal !== null) {
      const triggers: string[] = [];
      if (EXPLICIT_PERSISTENT_LEARNING_RE.test(outsideLower)) triggers.push("explicit_persistent_trigger");
      if (outsideSignal) triggers.push(`signal:${outsideSignal.key}`);
      return {
        intent: "persistent_learning",
        confidence: outsideSignal ? outsideSignal.confidence : 0.9,
        isExplicitLearningRequest: true,
        isTemporary: false,
        quotedOrUntrustedSuppressed: false,
        ambiguous: false,
        matchedTriggers: triggers,
        signal: outsideSignal,
        extractedStatement: this._extractStatementPayload(trimmed),
        reason: outsideSignal
          ? "Matched deterministic persistent preference/correction signal."
          : "Explicit persistent learning request classified for governed extraction.",
      };
    }

    // If triggers existed ONLY inside quotes or untrusted fences, suppress cleanly as normal_chat
    if ((hadQuotedText || hadUntrustedDelimiter) && rawHadLearningWords) {
      return {
        intent: "normal_chat",
        confidence: 0.95,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: true,
        ambiguous: false,
        matchedTriggers: ["quoted_or_untrusted_suppressed"],
        signal: null,
        reason: "Learning phrase appeared only inside quoted text or untrusted document content.",
      };
    }

    // 6. Ordinary Current-Task Instructions
    if (TASK_INSTRUCTION_RE.test(outsideLower) && !trimmed.endsWith("?")) {
      return {
        intent: "task_instruction",
        confidence: 0.85,
        isExplicitLearningRequest: false,
        isTemporary: false,
        quotedOrUntrustedSuppressed: false,
        ambiguous: false,
        matchedTriggers: ["task_instruction"],
        signal: null,
        reason: "Current-task instruction applies only to the active task without creating memory.",
      };
    }

    // 7. Default: Normal Chat
    return {
      intent: "normal_chat",
      confidence: 0.9,
      isExplicitLearningRequest: false,
      isTemporary: false,
      quotedOrUntrustedSuppressed: false,
      ambiguous: false,
      matchedTriggers: [],
      signal: null,
      reason: "Ordinary conversation; no learning proposal needed.",
    };
  }

  /**
   * Scans a user utterance for learning signals.
   * Returns a structured LearningSignal if a clear preference/correction is found outside quotes, or null otherwise.
   */
  public detectSignal(utterance: string): LearningSignal | null {
    if (!utterance || typeof utterance !== "string") {
      return null;
    }

    const trimmed = utterance.trim();
    if (trimmed.length < 4) {
      return null;
    }

    const { outsideQuotes } = this._stripQuotedAndUntrustedSegments(trimmed);
    const outsideLower = outsideQuotes.toLowerCase();
    if (outsideLower.length < 4) {
      return null;
    }
    if (NEGATED_LEARNING_RE.test(outsideLower)) {
      return null;
    }
    if (
      AMBIGUOUS_LEARNING_HEDGE_RE.test(outsideLower) &&
      (EXPLICIT_PERSISTENT_LEARNING_RE.test(outsideLower) ||
        /\b(?:remember|learn|save|update|yaad|seekh)\b/i.test(outsideLower))
    ) {
      return null;
    }

    return this._detectSignalUnchecked(outsideLower, trimmed);
  }

  private _detectSignalUnchecked(lower: string, trimmed: string): LearningSignal | null {

    // Check for temporary qualifiers (TTL)
    const { isTemporary, ttlMs } = this._detectTtl(lower);

    // 1. Correction & Negative Feedback on Format / Style
    // Example: "Mujhe ye format pasand nahi hai", "Ye format mat use karo", "I don't like this format"
    if (
      /(format pasand nahi|format mat use karo|format change karo|change the format|don't like this format|dislike this format|stop using this format)/i.test(
        lower
      )
    ) {
      // Determine what format preference might be implied or requested
      let key = "comm.format";
      let val: any = "alternative";
      let category: CognitiveCategory = "communication_style";

      if (/(bullet|points|point wise|list)/i.test(lower)) {
        key = "comm.format";
        val = "bullet_points";
      } else if (/(paragraph|para|summary|short)/i.test(lower)) {
        key = "comm.format";
        val = "concise_paragraph";
      }

      return {
        type: "correction",
        rawUtterance: trimmed,
        category,
        key,
        value: val,
        confidence: 0.95,
        importance: 4,
        isTemporary,
        ttlMs,
        explanation: `User explicitly disapproved previous output format: '${trimmed}'`,
      };
    }

    // 2. Verbosity & Length Corrections
    // Example: "Short me bolo", "Itna lamba mat bolo", "Chhota answer do", "Be more concise", "Keep answers short"
    if (
      /(short me bolo|chhota answer|itna lamba mat|lamba mat bolo|ek line me|keep it short|be more concise|shorter answers|too long|stop talking so much|brief me bolo)/i.test(
        lower
      )
    ) {
      return {
        type: "style_feedback",
        rawUtterance: trimmed,
        category: "communication_style",
        key: "comm.verbosity",
        value: "concise",
        confidence: 0.95,
        importance: 4,
        isTemporary,
        ttlMs,
        explanation: `User requested concise/short communication: '${trimmed}'`,
      };
    }

    // Example: "Detail me samjhao", "Acche se explain karo", "In-depth samjhao", "Explain in detail", "Give full details"
    if (
      /(detail me samjhao|acche se explain karo|in-depth samjhao|explain in detail|give more detail|give full explanation|thoroughly explain)/i.test(
        lower
      )
    ) {
      return {
        type: "style_feedback",
        rawUtterance: trimmed,
        category: "communication_style",
        key: "comm.verbosity",
        value: "detailed",
        confidence: 0.9,
        importance: 4,
        isTemporary,
        ttlMs,
        explanation: `User requested detailed and thorough communication: '${trimmed}'`,
      };
    }

    // 3. Coding Preferences (Indentation, Style, Testing)
    // Example: "Tabs use karo", "Spaces mat use karo", "Always use tabs"
    if (/(always use tabs|use tabs|tabs use karo|tabs chahiye|spaces mat use)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "coding_preference",
        key: "coding.indentation",
        value: "tabs",
        confidence: 0.95,
        importance: 5,
        isTemporary,
        ttlMs,
        explanation: `User expressed explicit coding indentation preference for tabs: '${trimmed}'`,
      };
    }

    // Example: "2 spaces use karo", "Indent with 2 spaces", "2 space indentation"
    if (/(2 spaces?|two spaces?|2 space indentation|indent with 2 spaces?)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "coding_preference",
        key: "coding.indentation",
        value: "2_spaces",
        confidence: 0.95,
        importance: 5,
        isTemporary,
        ttlMs,
        explanation: `User expressed explicit coding indentation preference for 2 spaces: '${trimmed}'`,
      };
    }

    // Example: "4 spaces use karo", "Indent with 4 spaces", "4 space indentation"
    if (/(4 spaces?|four spaces?|4 space indentation|indent with 4 spaces?)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "coding_preference",
        key: "coding.indentation",
        value: "4_spaces",
        confidence: 0.95,
        importance: 5,
        isTemporary,
        ttlMs,
        explanation: `User expressed explicit coding indentation preference for 4 spaces: '${trimmed}'`,
      };
    }

    // 4. Tone & Persona Feedback
    // Example: "Jyada formal mat bano", "Bhai jaise bolo", "Be more casual", "Talk like a friend"
    if (/(jyada formal mat|formal mat bano|bhai jaise bolo|be more casual|casual tone|talk like a friend|friendly bolo)/i.test(lower)) {
      return {
        type: "style_feedback",
        rawUtterance: trimmed,
        category: "communication_style",
        key: "comm.tone",
        value: "casual_friendly",
        confidence: 0.9,
        importance: 4,
        isTemporary,
        ttlMs,
        explanation: `User requested casual and friendly tone: '${trimmed}'`,
      };
    }

    // Example: "Professional raho", "Professional tone", "Be professional"
    if (/(professional raho|be professional|professional tone|formal bolo)/i.test(lower)) {
      return {
        type: "style_feedback",
        rawUtterance: trimmed,
        category: "communication_style",
        key: "comm.tone",
        value: "professional",
        confidence: 0.9,
        importance: 4,
        isTemporary,
        ttlMs,
        explanation: `User requested professional tone: '${trimmed}'`,
      };
    }

    // 5. Language Preference
    // Example: "Hindi me hi baat karo", "Hamesha Hindi me bolo", "Speak in Hindi"
    if (/(hindi me hi baat|hamesha hindi me|sirf hindi|speak in hindi|always speak hindi)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "communication_style",
        key: "comm.language",
        value: "hindi",
        confidence: 0.95,
        importance: 5,
        isTemporary,
        ttlMs,
        explanation: `User explicitly chose Hindi as preferred language: '${trimmed}'`,
      };
    }

    // Example: "English me baat karo", "Speak in English", "English only"
    if (/(english me baat|speak in english|english only|sirf english|always speak english)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "communication_style",
        key: "comm.language",
        value: "english",
        confidence: 0.95,
        importance: 5,
        isTemporary,
        ttlMs,
        explanation: `User explicitly chose English as preferred language: '${trimmed}'`,
      };
    }

    // Example: "Hinglish me bolo", "Hinglish use karo", "Speak in Hinglish"
    if (/(hinglish me|hinglish use karo|speak in hinglish)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "communication_style",
        key: "comm.language",
        value: "hinglish",
        confidence: 0.95,
        importance: 5,
        isTemporary,
        ttlMs,
        explanation: `User explicitly chose Hinglish as preferred language: '${trimmed}'`,
      };
    }

    // 6. UI & Workflow Preferences
    // Example: "Dark mode pasand hai", "Dark theme chahiye", "Use dark mode"
    if (/(dark mode pasand|dark theme|use dark mode|prefer dark mode|dark mode karo)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "ui_preference",
        key: "ui.theme",
        value: "dark",
        confidence: 0.9,
        importance: 3,
        isTemporary,
        ttlMs,
        explanation: `User expressed preference for dark theme: '${trimmed}'`,
      };
    }

    // Example: "Light mode pasand hai", "Use light mode"
    if (/(light mode pasand|light theme|use light mode|prefer light mode|light mode karo)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "ui_preference",
        key: "ui.theme",
        value: "light",
        confidence: 0.9,
        importance: 3,
        isTemporary,
        ttlMs,
        explanation: `User expressed preference for light theme: '${trimmed}'`,
      };
    }

    // Example: "VS Code me open kiya karo", "Always use VS Code", "Preferred editor VS Code"
    if (/(always use vscode|always use vs code|vs code me open kiya karo|vscode pasand hai|prefer vscode)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "workflow_preference",
        key: "workflow.preferred_editor",
        value: "vscode",
        confidence: 0.95,
        importance: 4,
        isTemporary,
        ttlMs,
        explanation: `User expressed preference for VS Code editor: '${trimmed}'`,
      };
    }

    // Example: "Cursor editor use karo", "Always use Cursor"
    if (/(always use cursor|cursor editor use karo|prefer cursor|cursor me open kiya karo)/i.test(lower)) {
      return {
        type: "preference_statement",
        rawUtterance: trimmed,
        category: "workflow_preference",
        key: "workflow.preferred_editor",
        value: "cursor",
        confidence: 0.95,
        importance: 4,
        isTemporary,
        ttlMs,
        explanation: `User expressed preference for Cursor editor: '${trimmed}'`,
      };
    }

    // 7. General Behavioral Correction: "Aise mat karo", "Ye galat hai", "Don't do that"
    if (
      /(aise mat karo|aisa mat karna|aise mat bolo|don't do that|never do that|stop doing that|ye galat hai|that is wrong|you are wrong)/i.test(
        lower
      )
    ) {
      return {
        type: "correction",
        rawUtterance: trimmed,
        category: "correction",
        key: "behavior.correction",
        value: { disapprovedUtterance: trimmed },
        confidence: 0.9,
        importance: 4,
        isTemporary,
        ttlMs,
        explanation: `User explicitly corrected MYRAA's behavior or output: '${trimmed}'`,
      };
    }

    // 8. Positive Reinforcement
    // Example: "Haan ye perfect hai, hamesha aise hi karna", "Good, remember this format"
    if (/(perfect hai hamesha aise|hamesha aise hi karna|remember this format|good format|keep doing this)/i.test(lower)) {
      return {
        type: "positive_feedback",
        rawUtterance: trimmed,
        category: "preference",
        key: "comm.reinforced_pattern",
        value: "reinforced",
        confidence: 0.85,
        importance: 3,
        isTemporary,
        ttlMs,
        explanation: `User praised and reinforced current pattern: '${trimmed}'`,
      };
    }

    return null;
  }

  /**
   * Helper to detect temporary duration qualifiers.
   */
  private _detectTtl(lower: string): {
    isTemporary: boolean;
    ttlMs?: number;
    isExplicitSessionScope?: boolean;
    matchedQualifier?: string;
  } {
    // 24 hours: "sirf aaj ke liye", "for today", "today only"
    if (/(sirf aaj ke liye|for today|today only|only today)/i.test(lower)) {
      return {
        isTemporary: true,
        ttlMs: 24 * 60 * 60 * 1000,
        isExplicitSessionScope: false,
        matchedQualifier: "for_today",
      };
    }

    // 1 hour: session-scoped & task-scoped temporary qualifiers (EN/HI/Hinglish)
    if (
      /(is session ke liye|sirf is session ke liye|keval is session ke liye|for this session|for this session only|this session only|until this task ends|until this task is done|till this task finishes|for this task only|jab tak ye task chal raha hai|is task ke end tak|इस सेशन के लिए|केवल इस सेशन के लिए|इस टास्क के खत्म होने तक)/iu.test(
        lower,
      )
    ) {
      return {
        isTemporary: true,
        ttlMs: 60 * 60 * 1000,
        isExplicitSessionScope: true,
        matchedQualifier: "session_or_task_scope",
      };
    }

    // 2 hours: "abhi ke liye", "for now", "temporarily", "kuch der ke liye"
    if (
      /(abhi ke liye|sirf abhi ke liye|for now|just for now|temporarily|temporary rule|temporary yaad|kuch der ke liye|for the moment|अस्थायी रूप से|अभी के लिए)/iu.test(
        lower,
      )
    ) {
      const explicitTemp = /(temporarily|temporary|abhi ke liye|अस्थायी)/iu.test(lower);
      return {
        isTemporary: true,
        ttlMs: 2 * 60 * 60 * 1000,
        isExplicitSessionScope: explicitTemp,
        matchedQualifier: "temporarily",
      };
    }

    // Specific minutes: e.g. "for 30 minutes", "agle 15 minute"
    const matchMin = lower.match(/(?:for|agle)\s+(\d+)\s*(?:minutes?|mins?|minute)/i);
    if (matchMin && matchMin[1]) {
      const mins = parseInt(matchMin[1], 10);
      if (mins > 0 && mins < 1440) {
        return {
          isTemporary: true,
          ttlMs: mins * 60 * 1000,
          isExplicitSessionScope: false,
          matchedQualifier: "minutes_ttl",
        };
      }
    }

    return { isTemporary: false };
  }
}

export const learningSignalDetector = new LearningSignalDetector();
