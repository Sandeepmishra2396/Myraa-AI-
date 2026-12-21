import React, { useRef, useEffect } from "react";
import { Eye, EyeOff, X, Monitor } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";

interface VisionModalProps {
  isOpen: boolean;
  onClose: () => void;
  isScreenSharing: boolean;
  continuousScreenEnabled: boolean;
  currentApp?: string;
  onStartShare: () => Promise<void> | void;
  onStopShare: () => void;
  videoRef?: React.RefObject<HTMLVideoElement | null>;
}

export function VisionModal({
  isOpen,
  onClose,
  isScreenSharing,
  continuousScreenEnabled,
  currentApp = "Chrome",
  onStartShare,
  onStopShare,
}: VisionModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (modalRef.current && !modalRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [isOpen, onClose]);

  const isLive = isScreenSharing || continuousScreenEnabled;

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs">
          <motion.div
            ref={modalRef}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="w-full max-w-sm rounded-2xl myraa-surface-elevated text-[var(--myraa-text-primary)] p-5 space-y-4"
          >
            {/* Header */}
            <div className="flex items-center justify-between pb-3 border-b border-[var(--myraa-border-subtle)]">
              <div className="flex items-center gap-2.5">
                <div
                  className={`w-9 h-9 rounded-lg border flex items-center justify-center ${
                    isLive
                      ? "border-[var(--myraa-positive)]/35 bg-[var(--myraa-positive)]/10 text-[var(--myraa-positive)]"
                      : "border-[var(--myraa-border)] bg-[var(--myraa-surface-raised)] text-[var(--myraa-accent)]"
                  }`}
                >
                  <Eye size={16} strokeWidth={1.5} />
                </div>
                <div>
                  <h3 className="font-display font-medium text-sm text-[var(--myraa-text-primary)]">
                    Vision
                  </h3>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        isLive ? "bg-[var(--myraa-positive)] myraa-live-pulse" : "bg-[var(--myraa-accent)]"
                      }`}
                    />
                    <span className="text-xs font-mono text-[var(--myraa-text-muted)]">
                      {isLive ? "Screen active" : "Screen ready"}
                    </span>
                  </div>
                </div>
              </div>

              <button
                onClick={onClose}
                className="h-8 w-8 flex items-center justify-center rounded-lg myraa-control text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
                aria-label="Close vision dialog"
              >
                <X size={16} strokeWidth={1.5} />
              </button>
            </div>

            {/* Current Application */}
            <div className="p-3.5 rounded-xl bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border-subtle)] space-y-1">
              <div className="text-xs text-[var(--myraa-text-muted)]">
                Current window
              </div>
              <div className="text-sm font-medium text-[var(--myraa-text-primary)] flex items-center justify-between gap-2">
                <span className="truncate">{currentApp}</span>
                <span className="text-xs font-mono text-[var(--myraa-accent)] shrink-0">
                  Active
                </span>
              </div>
            </div>

            {/* Capabilities */}
            <div className="p-3.5 rounded-xl bg-[var(--myraa-surface-raised)]/60 border border-[var(--myraa-border-subtle)] space-y-2 text-xs">
              {["OCR", "Vision", "Context"].map((cap) => (
                <div key={cap} className="flex items-center justify-between">
                  <span className="text-[var(--myraa-text-secondary)]">{cap}</span>
                  <span className="flex items-center gap-1.5 font-mono text-[var(--myraa-positive)] font-medium">
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)]" />
                    Ready
                  </span>
                </div>
              ))}
            </div>

            {/* Action Button */}
            <div className="pt-1">
              {isLive ? (
                <button
                  onClick={() => {
                    onStopShare();
                  }}
                  className="w-full h-10 rounded-lg bg-[var(--myraa-negative)]/10 hover:bg-[var(--myraa-negative)]/15 border border-[var(--myraa-negative)]/30 text-[var(--myraa-negative)] font-medium text-xs transition-colors duration-150 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <EyeOff size={15} strokeWidth={1.5} />
                  <span>Stop sharing</span>
                </button>
              ) : (
                <button
                  onClick={async () => {
                    await onStartShare();
                  }}
                  className="w-full h-10 rounded-lg bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] hover:opacity-90 font-medium text-xs transition-opacity duration-150 flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Monitor size={15} strokeWidth={1.5} />
                  <span>Share screen</span>
                </button>
              )}
            </div>

            {/* Footer */}
            <div className="pt-2.5 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between text-xs text-[var(--myraa-text-muted)]">
              <span>Native browser capture</span>
              <span className="text-[var(--myraa-positive)]">Private &amp; local</span>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
