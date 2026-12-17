import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, Copy, MessageSquareText, X } from "lucide-react";
import {
  copyTextToClipboard,
  formatAssistantTranscript,
  formatVoiceExchange,
  type ClipboardCopyResult,
} from "../lib/transcriptClipboard";

export interface VoiceTranscriptBarProps {
  userText?: string;
  assistantText?: string;
  isStreaming?: boolean;
  onDismiss?: () => void;
  /** Optional override used in unit/integration tests for clipboard injection. */
  copyHandler?: (text: string) => Promise<ClipboardCopyResult>;
}

type CopyMode = "assistant" | "exchange";

export const VoiceTranscriptBar: React.FC<VoiceTranscriptBarProps> = ({
  userText = "",
  assistantText = "",
  isStreaming = false,
  onDismiss,
  copyHandler,
}) => {
  const cleanUser = formatAssistantTranscript(userText);
  const cleanAssistant = formatAssistantTranscript(assistantText);

  const [copyStatus, setCopyStatus] = useState<{
    mode?: CopyMode;
    kind: "success" | "error";
    message: string;
  } | null>(null);
  const isCopyingRef = useRef<boolean>(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!cleanUser && !cleanAssistant) {
    return null;
  }

  const performCopy = async (mode: CopyMode) => {
    // Prevent duplicate concurrent clicks / interleaved clipboard writes
    if (isCopyingRef.current) return;
    isCopyingRef.current = true;

    try {
      // Snapshot sanitized text synchronously at click time so continued
      // streaming deltas never corrupt or splice into what is being copied.
      const payload =
        mode === "exchange"
          ? formatVoiceExchange({ userText: cleanUser, assistantText: cleanAssistant })
          : formatAssistantTranscript(cleanAssistant);

      const result = copyHandler
        ? await copyHandler(payload)
        : await copyTextToClipboard(payload);

      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }

      if (result.ok) {
        setCopyStatus({
          mode,
          kind: "success",
          message:
            mode === "exchange"
              ? isStreaming
                ? "Exchange snapshot copied"
                : "Exchange copied"
              : isStreaming
              ? "Transcript snapshot copied"
              : "Transcript copied",
        });
        timerRef.current = setTimeout(() => setCopyStatus(null), 2600);
      } else {
        const errMsg = "error" in result && result.error ? result.error : "Unable to copy transcript.";
        setCopyStatus({
          mode,
          kind: "error",
          message: errMsg,
        });
        timerRef.current = setTimeout(() => setCopyStatus(null), 4500);
      }
    } finally {
      isCopyingRef.current = false;
    }
  };

  return (
    <section
      aria-label="Voice response transcript"
      data-testid="voice-transcript-bar"
      className="pointer-events-auto w-full max-w-lg sm:max-w-xl neural-glass-elevated rounded-2xl border border-[#00F0FF]/25 bg-slate-950/85 backdrop-blur-md shadow-2xl px-3.5 py-2.5 sm:px-4 sm:py-3 text-left"
    >
      {/* Top Bar: Label + Responsive Copy Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 mb-2 border-b border-slate-800/80">
        <div className="flex items-center gap-1.5 min-w-0">
          <MessageSquareText size={13} className="text-[#00F0FF] shrink-0" />
          <span className="text-[10px] font-mono font-semibold uppercase tracking-wider text-[#00F0FF] truncate">
            Voice Transcript
          </span>
          {isStreaming && (
            <span
              data-testid="voice-transcript-streaming-badge"
              className="text-[10px] font-mono text-amber-300 bg-amber-500/15 border border-amber-400/30 px-1.5 py-0.5 rounded-full shrink-0"
            >
              Streaming...
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          {cleanAssistant && (
            <button
              type="button"
              onClick={() => performCopy("assistant")}
              data-testid="voice-copy-transcript-btn"
              title="Copy MYRAA's spoken transcript"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-mono font-medium bg-[#00F0FF]/10 hover:bg-[#00F0FF]/20 text-[#F4F7FB] border border-[#00F0FF]/35 transition cursor-pointer shrink-0 whitespace-nowrap"
            >
              {copyStatus?.kind === "success" && copyStatus.mode === "assistant" ? (
                <Check size={12} className="text-emerald-400 shrink-0" />
              ) : (
                <Copy size={12} className="text-[#00F0FF] shrink-0" />
              )}
              <span>
                {copyStatus?.kind === "success" && copyStatus.mode === "assistant"
                  ? "Copied!"
                  : "Copy Transcript"}
              </span>
            </button>
          )}

          {cleanUser && cleanAssistant && (
            <button
              type="button"
              onClick={() => performCopy("exchange")}
              data-testid="voice-copy-exchange-btn"
              title="Copy your voice prompt and MYRAA's response in order"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-mono font-medium bg-slate-800/80 hover:bg-slate-700/80 text-slate-200 border border-slate-700 transition cursor-pointer shrink-0 whitespace-nowrap"
            >
              {copyStatus?.kind === "success" && copyStatus.mode === "exchange" ? (
                <Check size={12} className="text-emerald-400 shrink-0" />
              ) : (
                <Copy size={12} className="text-slate-300 shrink-0" />
              )}
              <span>
                {copyStatus?.kind === "success" && copyStatus.mode === "exchange"
                  ? "Copied!"
                  : "Copy Exchange"}
              </span>
            </button>
          )}

          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              data-testid="voice-transcript-dismiss-btn"
              title="Hide voice transcript"
              className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800/80 transition cursor-pointer shrink-0"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Transcript Content (Preserves whitespace/paragraphs & text selection) */}
      <div className="max-h-32 sm:max-h-40 overflow-y-auto space-y-1.5 text-xs font-sans leading-relaxed select-text">
        {cleanUser && (
          <div data-testid="voice-transcript-user" className="text-slate-300 whitespace-pre-wrap break-words">
            <span className="text-[10px] font-mono uppercase font-semibold text-slate-400 mr-1.5">
              You:
            </span>
            {cleanUser}
          </div>
        )}
        {cleanAssistant && (
          <div data-testid="voice-transcript-assistant" className="text-[#F4F7FB] whitespace-pre-wrap break-words">
            <span className="text-[10px] font-mono uppercase font-semibold text-[#00F0FF] mr-1.5">
              MYRAA:
            </span>
            {cleanAssistant}
          </div>
        )}
      </div>

      {/* Explicit Status / Failure Notification (only shown after actual clipboard outcome) */}
      {copyStatus && (
        <div
          role={copyStatus.kind === "error" ? "alert" : "status"}
          aria-live="polite"
          data-testid="voice-copy-notification"
          className={`mt-2 px-2.5 py-1.5 rounded-lg text-[11px] font-mono flex items-center gap-1.5 ${
            copyStatus.kind === "success"
              ? "bg-emerald-500/15 border border-emerald-400/35 text-emerald-300"
              : "bg-rose-500/15 border border-rose-400/40 text-rose-300"
          }`}
        >
          {copyStatus.kind === "success" ? (
            <Check size={12} className="shrink-0" />
          ) : (
            <AlertCircle size={12} className="shrink-0" />
          )}
          <span className="break-words">{copyStatus.message}</span>
        </div>
      )}
    </section>
  );
};
