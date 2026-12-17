export interface TranscriptMessageLike {
  role: "user" | "model";
  content: string;
  timestamp?: number;
  status?: string;
}

export type ClipboardCopyResult =
  | { ok: true; method: "clipboard-api" | "execCommand"; text: string }
  | { ok: false; error: string };

/**
 * Strip internal tool-call markup, hidden system prompts, private runtime
 * blocks, and accidental secret/credential tokens from copied transcripts,
 * while preserving readable punctuation, paragraphs, and line breaks.
 */
export function sanitizeTranscriptText(raw: string): string {
  if (!raw || typeof raw !== "string") return "";

  let text = raw.replace(/\r\n?/g, "\n");

  // Remove paired internal XML-like blocks
  text = text.replace(
    /<(tool_call|function_call|function_response|tool_response|system_instruction|hidden_prompt|internal_state|thinking)>[\s\S]*?<\/\1>/gi,
    "",
  );
  // Remove incomplete/unclosed trailing internal tags (e.g. during live streaming)
  text = text.replace(
    /<(tool_call|function_call|function_response|tool_response|system_instruction|hidden_prompt|internal_state)[\s\S]*$/gi,
    "",
  );

  // Remove single-line or fenced internal invocation/system markers
  text = text.replace(
    /^\s*\[(?:Function Call|Function Response|System Instruction|Internal State|Desktop Agent)\][^\n]*$/gim,
    "",
  );

  // Redact private keys and common secret/token formats
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  );
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]");
  text = text.replace(/\b(AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,})\b/g, "[REDACTED]");
  text = text.replace(
    /\b((?:api[_-]?key|secret|password|passcode|token)\s*[:=]\s*)(?:"[^"\n]+"|'[^'\n]+'|[^\s,;]+)/gi,
    "$1[REDACTED]",
  );

  // Preserve line breaks & paragraphs; trim only horizontal trailing spaces per line
  const cleanedLines = text.split("\n").map((line) => line.replace(/[ \t]+$/g, ""));
  let result = cleanedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  return result;
}

/**
 * Format a single assistant response cleanly for clipboard copy.
 */
export function formatAssistantTranscript(text: string): string {
  return sanitizeTranscriptText(text);
}

/**
 * Format a complete voice exchange (`You:` then `MYRAA:`) preserving order,
 * punctuation, and multiline paragraph formatting.
 */
export function formatVoiceExchange(input: {
  userText?: string | null;
  assistantText?: string | null;
}): string {
  const userClean = sanitizeTranscriptText(input.userText || "");
  const assistantClean = sanitizeTranscriptText(input.assistantText || "");

  const parts: string[] = [];
  if (userClean) {
    parts.push(`You: ${userClean}`);
  }
  if (assistantClean) {
    parts.push(`MYRAA: ${assistantClean}`);
  }
  return parts.join("\n\n");
}

/**
 * Format an ordered list of conversation messages into a clean transcript.
 */
export function formatConversationTranscript(
  messages: TranscriptMessageLike[],
  options: { includeTimestamps?: boolean } = {},
): string {
  const includeTimestamps = options.includeTimestamps ?? false;
  const blocks: string[] = [];

  for (const msg of messages) {
    const clean = sanitizeTranscriptText(msg.content);
    if (!clean) continue;
    const speaker = msg.role === "user" ? "User" : "MYRAA";
    if (includeTimestamps && typeof msg.timestamp === "number" && Number.isFinite(msg.timestamp)) {
      const timeLabel = new Date(msg.timestamp).toLocaleTimeString();
      blocks.push(`[${timeLabel}] ${speaker}: ${clean}`);
    } else {
      blocks.push(`${speaker}: ${clean}`);
    }
  }

  return blocks.join("\n\n");
}

/**
 * Copy text to the system clipboard using the async Clipboard API when
 * available, falling back cleanly to a hidden textarea + `document.execCommand("copy")`.
 * Reports accurate `{ ok: false, error }` when neither mechanism succeeds.
 */
export async function copyTextToClipboard(
  text: string,
  env: {
    navigatorObj?: Partial<Navigator> | null;
    documentObj?: Document | null;
  } = {},
): Promise<ClipboardCopyResult> {
  const cleanText = sanitizeTranscriptText(text);
  if (!cleanText) {
    return {
      ok: false,
      error: "Nothing to copy — the transcript is empty.",
    };
  }

  const nav = env.navigatorObj !== undefined ? env.navigatorObj : typeof navigator !== "undefined" ? navigator : null;
  const doc = env.documentObj !== undefined ? env.documentObj : typeof document !== "undefined" ? document : null;

  // 1. Primary path: Async Clipboard API
  let clipboardErr: string | null = null;
  if (nav && nav.clipboard && typeof nav.clipboard.writeText === "function") {
    try {
      await nav.clipboard.writeText(cleanText);
      return { ok: true, method: "clipboard-api", text: cleanText };
    } catch (err: any) {
      clipboardErr = err?.message ? String(err.message) : "Clipboard permission denied.";
    }
  }

  // 2. Fallback path: off-screen readonly textarea + execCommand("copy")
  if (doc && typeof doc.createElement === "function" && doc.body && typeof doc.execCommand === "function") {
    const textarea = doc.createElement("textarea");
    try {
      textarea.value = cleanText;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.top = "-9999px";
      textarea.style.left = "-9999px";
      textarea.style.opacity = "0";
      textarea.style.pointerEvents = "none";
      doc.body.appendChild(textarea);

      const active = doc.activeElement as HTMLElement | null;
      textarea.focus();
      textarea.select();
      if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(0, cleanText.length);
      }

      const copied = doc.execCommand("copy");
      if (active && typeof active.focus === "function") {
        try {
          active.focus();
        } catch {}
      }

      if (copied) {
        return { ok: true, method: "execCommand", text: cleanText };
      }
      return {
        ok: false,
        error: clipboardErr
          ? `Clipboard unavailable (${clipboardErr}) and fallback copy failed.`
          : "Fallback copy command was rejected by the browser.",
      };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message
          ? `Copy failed: ${err.message}`
          : clipboardErr || "Clipboard access failed.",
      };
    } finally {
      try {
        if (textarea.parentNode) {
          textarea.parentNode.removeChild(textarea);
        }
      } catch {}
    }
  }

  return {
    ok: false,
    error: clipboardErr
      ? `Clipboard access failed: ${clipboardErr}. Select the transcript text to copy manually.`
      : "Clipboard API is unavailable in this window.",
  };
}
