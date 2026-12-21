import React from "react";
import { ExternalLink, X, ShieldAlert, Monitor } from "lucide-react";

interface HolographicProjectorProps {
  url: string;
  onClose: () => void;
}

export const HolographicProjector: React.FC<HolographicProjectorProps> = ({
  url,
  onClose,
}) => {
  const formattedUrl = url.startsWith("http://") || url.startsWith("https://")
    ? url
    : `https://${url}`;

  return (
    <div
      id="holographic-web-projector"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs animate-fade-in"
    >
      <div className="relative w-full max-w-4xl h-[80vh] flex flex-col rounded-2xl myraa-surface-elevated overflow-hidden">
        {/* Header bar */}
        <div className="relative z-10 flex items-center justify-between px-5 py-4 border-b border-[var(--myraa-border-subtle)] bg-[var(--myraa-surface)]">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-2 h-2 rounded-full bg-[var(--myraa-positive)] shrink-0" />
            <div className="min-w-0">
              <h3 className="text-xs font-medium text-[var(--myraa-text-muted)]">External web view</h3>
              <p className="text-sm font-medium text-[var(--myraa-text-primary)] truncate max-w-md">{formattedUrl}</p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <a
              href={formattedUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1.5 h-8 px-3 rounded-lg myraa-control text-xs font-medium text-[var(--myraa-text-primary)]"
            >
              <ExternalLink size={14} strokeWidth={1.5} />
              Open in new tab
            </a>
            <button
              onClick={onClose}
              className="h-8 w-8 flex items-center justify-center rounded-lg myraa-control text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
              aria-label="Close web preview"
            >
              <X size={16} strokeWidth={1.5} />
            </button>
          </div>
        </div>

        {/* Embedded page display */}
        <div className="relative flex-1 w-full bg-[var(--myraa-surface-raised)] overflow-hidden">
          <iframe
            src={formattedUrl}
            title={`Web Preview: ${formattedUrl}`}
            className="w-full h-full border-none bg-[var(--myraa-surface)]"
            sandbox="allow-scripts allow-forms allow-popups"
            referrerPolicy="no-referrer"
          />

          {/* Sandbox notice */}
          <div className="absolute bottom-4 left-4 right-4 z-20 flex items-start gap-3 p-4 rounded-xl myraa-surface-elevated">
            <ShieldAlert className="text-[var(--myraa-warning)] shrink-0 mt-0.5" size={16} strokeWidth={1.5} />
            <div className="text-left space-y-1">
              <h4 className="text-xs font-medium text-[var(--myraa-text-primary)]">Embedded frame notice</h4>
              <p className="text-xs text-[var(--myraa-text-secondary)]">
                Some websites restrict embedding inside frames. If the preview above is blank, open the page in a standard tab.
              </p>
              <div className="pt-1">
                <a
                  href={formattedUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-[var(--myraa-accent)] hover:underline"
                >
                  Open website in new tab <ExternalLink size={12} strokeWidth={1.5} />
                </a>
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="relative z-10 flex items-center justify-between px-5 py-3 border-t border-[var(--myraa-border-subtle)] bg-[var(--myraa-surface)] text-xs text-[var(--myraa-text-muted)]">
          <div className="flex items-center gap-2">
            <Monitor size={13} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
            <span>Sandboxed external browser view</span>
          </div>
          <span className="font-mono">Ready</span>
        </div>
      </div>
    </div>
  );
};
