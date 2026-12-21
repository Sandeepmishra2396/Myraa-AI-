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
    if (isCopyingRef.current) return;
    isCopyingRef.current = true;

    try {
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
      className="pointer-events-auto w-full max-w-lg sm:max-w-xl myraa-surface-elevated rounded-2xl px-4 py-3 text-left"
    >
      {/* Top Bar: Label + Responsive Copy Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 mb-2 border-b border-[var(--myraa-border-subtle)]">
        <div className="flex items-center gap-2 min-w-0">
          <MessageSquareText size={15} strokeWidth={1.5} className="text-[var(--myraa-accent)] shrink-0" />
          <span className="text-xs font-medium text-[var(--myraa-text-primary)] truncate">
            Voice transcript
          </span>
          {isStreaming && (
            <span
              data-testid="voice-transcript-streaming-badge"
              className="text-xs font-mono text-[var(--myraa-warning)] bg-[var(--myraa-warning)]/10 border border-[var(--myraa-warning)]/25 px-2 py-0.5 rounded-md shrink-0"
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
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg text-xs font-medium myraa-control text-[var(--myraa-text-primary)] cursor-pointer shrink-0 whitespace-nowrap"
            >
              {copyStatus?.kind === "success" && copyStatus.mode === "assistant" ? (
                <Check size={13} strokeWidth={1.5} className="text-[var(--myraa-positive)] shrink-0" />
              ) : (
                <Copy size={13} strokeWidth={1.5} className="text-[var(--myraa-accent)] shrink-0" />
              )}
              <span>
                {copyStatus?.kind === "success" && copyStatus.mode === "assistant"
                  ? "Copied"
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
              className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg text-xs font-medium myraa-control text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] cursor-pointer shrink-0 whitespace-nowrap"
            >
              {copyStatus?.kind === "success" && copyStatus.mode === "exchange" ? (
                <Check size={13} strokeWidth={1.5} className="text-[var(--myraa-positive)] shrink-0" />
              ) : (
                <Copy size={13} strokeWidth={1.5} className="text-[var(--myraa-text-muted)] shrink-0" />
              )}
              <span>
                {copyStatus?.kind === "success" && copyStatus.mode === "exchange"
                  ? "Copied"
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
              className="h-7 w-7 flex items-center justify-center rounded-lg text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] hover:bg-[var(--myraa-surface-raised)] transition-colors duration-150 cursor-pointer shrink-0"
            >
              <X size={14} strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Transcript Content */}
      <div className="max-h-32 sm:max-h-40 overflow-y-auto space-y-1.5 text-xs font-sans leading-relaxed select-text">
        {cleanUser && (
          <div data-testid="voice-transcript-user" className="text-[var(--myraa-text-secondary)] whitespace-pre-wrap break-words">
            <span className="text-xs font-mono font-medium text-[var(--myraa-text-muted)] mr-1.5">
              You:
            </span>
            {cleanUser}
          </div>
        )}
        {cleanAssistant && (
          <div data-testid="voice-transcript-assistant" className="text-[var(--myraa-text-primary)] whitespace-pre-wrap break-words">
            <span className="text-xs font-mono font-medium text-[var(--myraa-accent)] mr-1.5">
              MYRAA:
            </span>
            {cleanAssistant}
          </div>
        )}
      </div>

      {/* Status Notification */}
      {copyStatus && (
        <div
          role={copyStatus.kind === "error" ? "alert" : "status"}
          aria-live="polite"
          data-testid="voice-copy-notification"
          className={`mt-2 px-2.5 py-1.5 rounded-lg text-xs flex items-center gap-1.5 border ${
            copyStatus.kind === "success"
              ? "bg-[var(--myraa-positive)]/10 border-[var(--myraa-positive)]/25 text-[var(--myraa-positive)]"
              : "bg-[var(--myraa-negative)]/10 border-[var(--myraa-negative)]/25 text-[var(--myraa-negative)]"
          }`}
        >
          {copyStatus.kind === "success" ? (
            <Check size={13} strokeWidth={1.5} className="shrink-0" />
          ) : (
            <AlertCircle size={13} strokeWidth={1.5} className="shrink-0" />
          )}
          <span className="break-words">{copyStatus.message}</span>
        </div>
      )}
    </section>
  );
};
