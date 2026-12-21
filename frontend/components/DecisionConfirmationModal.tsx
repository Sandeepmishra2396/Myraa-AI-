import React, { useState, useEffect } from "react";
import { ShieldAlert, CheckCircle2, XCircle, Clock, AlertTriangle } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";

export interface DecisionConfirmationData {
  type: "confirmation_required";
  tool: string;
  decisionId: string;
  projectId: string;
  confirmationToken: string;
  decisionTitle?: string;
  decisionType?: "decision" | "milestone";
}

const TOKEN_LEAK_REGEX = /(sora_(conf|tok|dev)_[A-Za-z0-9_\-.]+|myraa_(at|rf)_[A-Za-z0-9_\-.]+)/g;

/**
 * Redacts any confirmation/auth token substrings before displaying UI error messages.
 * Guarantees confirmation tokens are never exposed in logs or UI error banners.
 */
export function sanitizeConfirmationUiError(rawError?: string | null, fallback = "Decision action could not be completed."): string {
  if (!rawError || typeof rawError !== "string") return fallback;
  const cleaned = rawError.replace(TOKEN_LEAK_REGEX, "[REDACTED_TOKEN]").trim();
  return cleaned || fallback;
}

export interface ConfirmationActionDispatchResult {
  sent: boolean;
  shouldCloseModal: boolean;
  errorMessage: string | null;
}

/**
 * Evaluates confirm/reject send status so disconnected actions never optimistically
 * close the confirmation modal and always surface a token-free recoverable error.
 */
export function evaluateConfirmationActionSend(
  kind: "confirm" | "reject",
  sent: boolean,
): ConfirmationActionDispatchResult {
  if (sent) {
    return { sent: true, shouldCloseModal: true, errorMessage: null };
  }
  const errorMessage =
    kind === "confirm"
      ? "Connection unavailable — approval could not be sent. Reconnect and retry, or click Dismiss."
      : "Connection unavailable — rejection could not be sent to revoke this request. Reconnect and click Reject again, or click Dismiss.";
  return { sent: false, shouldCloseModal: false, errorMessage };
}

interface DecisionConfirmationModalProps {
  data: DecisionConfirmationData | null;
  connectionError?: string | null;
  onConfirm: (decisionId: string, projectId: string, confirmationToken: string) => void;
  onReject: (decisionId: string, projectId: string, confirmationToken: string) => void;
  onDismiss: () => void;
}

export const DecisionConfirmationModal: React.FC<DecisionConfirmationModalProps> = ({
  data,
  connectionError,
  onConfirm,
  onReject,
  onDismiss,
}) => {
  const [timeLeft, setTimeLeft] = useState<number>(300); // 5 minutes in seconds

  useEffect(() => {
    if (!data) return;
    setTimeLeft(300);

    const timer = setInterval(() => {
      setTimeLeft((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          onDismiss();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    // SEC-P3-R1.3-01 (CR-12): Escape key dismisses modal without revoking token (distinct from explicit Reject)
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onDismiss();
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", handleKeyDown);
    }

    return () => {
      clearInterval(timer);
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", handleKeyDown);
      }
    };
  }, [data, onDismiss]);

  if (!data) return null;

  const minutes = Math.floor(timeLeft / 60);
  const seconds = timeLeft % 60;
  const timeFormatted = `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;

  return (
    <AnimatePresence>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirmation-title"
      >
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          className="relative w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--myraa-warning)]/35 myraa-surface-elevated p-6 text-[var(--myraa-text-primary)]"
        >
          {/* Header */}
          <div className="flex items-center gap-3 border-b border-[var(--myraa-border-subtle)] pb-4">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--myraa-warning)]/10 text-[var(--myraa-warning)] shrink-0">
              <ShieldAlert className="h-5 w-5" strokeWidth={1.5} />
            </div>
            <div className="flex-1 min-w-0">
              <h3 id="confirmation-title" className="text-base font-medium text-[var(--myraa-text-primary)]">
                Project decision confirmation
              </h3>
              <p className="text-xs text-[var(--myraa-text-muted)]">
                Human verification required before recording this decision
              </p>
            </div>
            <div className="flex items-center gap-1.5 rounded-md border border-[var(--myraa-warning)]/25 bg-[var(--myraa-warning)]/10 px-2.5 py-1 text-xs font-mono font-medium text-[var(--myraa-warning)] tabular-nums shrink-0">
              <Clock className="h-3.5 w-3.5" strokeWidth={1.5} />
              <span>{timeFormatted}</span>
            </div>
          </div>

          {/* Details */}
          <div className="my-5 space-y-3 text-sm">
            <div className="flex items-center justify-between rounded-lg bg-[var(--myraa-surface-raised)] px-3 py-2">
              <span className="text-xs text-[var(--myraa-text-muted)]">Target project</span>
              <span className="font-mono text-xs font-medium text-[var(--myraa-text-primary)]">
                {data.projectId}
              </span>
            </div>

            <div className="flex items-center justify-between rounded-lg bg-[var(--myraa-surface-raised)] px-3 py-2">
              <span className="text-xs text-[var(--myraa-text-muted)]">Decision type</span>
              <span className="font-mono text-xs font-medium text-[var(--myraa-accent)]">
                {data.decisionType || "decision"}
              </span>
            </div>

            <div className="rounded-xl border border-[var(--myraa-border)] bg-[var(--myraa-surface-raised)]/60 p-3.5">
              <div className="mb-1 text-xs font-medium text-[var(--myraa-text-muted)]">Decision description</div>
              <p className="text-sm leading-relaxed text-[var(--myraa-text-primary)]">
                {data.decisionTitle || `Decision ID: ${data.decisionId}`}
              </p>
            </div>

            <div className="flex items-start gap-2 rounded-lg border border-[var(--myraa-border-subtle)] bg-[var(--myraa-surface-raised)]/40 p-2.5 text-xs text-[var(--myraa-text-secondary)]">
              <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--myraa-warning)] mt-0.5" strokeWidth={1.5} />
              <span>
                Once confirmed, this decision becomes immutable in the project history and cannot be overwritten.
              </span>
            </div>

            {connectionError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-[var(--myraa-negative)]/35 bg-[var(--myraa-negative)]/10 p-3 text-xs text-[var(--myraa-negative)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" strokeWidth={1.5} />
                <span>{sanitizeConfirmationUiError(connectionError)}</span>
              </div>
            )}
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-2 border-t border-[var(--myraa-border-subtle)] pt-4">
            <button
              type="button"
              onClick={onDismiss}
              className="h-8 rounded-lg px-3 text-xs font-medium text-[var(--myraa-text-secondary)] hover:bg-[var(--myraa-surface-raised)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer"
            >
              Dismiss
            </button>
            <button
              type="button"
              onClick={() => onReject(data.decisionId, data.projectId, data.confirmationToken)}
              className="h-8 flex items-center gap-1.5 rounded-lg myraa-control px-3.5 text-xs font-medium text-[var(--myraa-negative)] cursor-pointer"
            >
              <XCircle className="h-4 w-4" strokeWidth={1.5} />
              Reject
            </button>
            <button
              type="button"
              onClick={() => onConfirm(data.decisionId, data.projectId, data.confirmationToken)}
              className="h-8 flex items-center gap-1.5 rounded-lg bg-[var(--myraa-positive)] px-4 text-xs font-medium text-white hover:opacity-90 transition-opacity duration-150 cursor-pointer"
            >
              <CheckCircle2 className="h-4 w-4" strokeWidth={1.5} />
              Approve & Confirm
            </button>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
};
