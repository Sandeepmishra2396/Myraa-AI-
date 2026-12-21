import React, { useEffect, useState } from "react";
import {
  Activity,
  BarChart2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Eye,
  Folder,
  History as HistoryIcon,
  Layers,
  Link2,
  Monitor,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Target,
  Trash2,
} from "lucide-react";

export interface ContextSourceFreshness {
  isFresh: boolean;
  ageMs: number;
  decayFactor: number;
}

export interface LiveContextDeveloperDetails {
  contextId: string;
  lastSyncedAt: number | null;
  deviceType: string;
  conflictsCount: number;
  provenanceCount: number;
  freshnessSummary: Record<string, ContextSourceFreshness>;
}

export interface LiveContextState {
  app: string;
  project: string;
  file: string;
  task: string;
  window: string;
  activity: string;
  confidence: string;
  activeSources: number;
  fusionLatencyMs: number | null;
  lastScreenUpdateAt: number;
}

export interface LiveContextLastCodeChange {
  summary: string;
  filePath: string;
  linesChanged: number;
}

export interface LiveContextPanelProps {
  liveContext: LiveContextState;
  devDetails: LiveContextDeveloperDetails;
  resolvedCurrentTask: string;
  resolvedCurrentActivity: string;
  isContextPaused: boolean;
  isContextRefreshing: boolean;
  hasContextSynced: boolean;
  continuousScreenEnabled: boolean;
  isScreenSharing: boolean;
  recentContextEvents: string[];
  lastCodeChange: LiveContextLastCodeChange | null;
  formatLastContextUpdate: (timestamp: number) => string;
  onTogglePause: () => void;
  onRefreshContext: () => void;
  onClearContext: () => void;
}

export const LiveContextPanel: React.FC<LiveContextPanelProps> = ({
  liveContext,
  devDetails,
  resolvedCurrentTask,
  resolvedCurrentActivity,
  isContextPaused,
  isContextRefreshing,
  hasContextSynced,
  continuousScreenEnabled,
  isScreenSharing,
  recentContextEvents,
  lastCodeChange,
  formatLastContextUpdate,
  onTogglePause,
  onRefreshContext,
  onClearContext,
}) => {
  const [showDeveloperDetails, setShowDeveloperDetails] = useState<boolean>(false);
  const [showClearConfirm, setShowClearConfirm] = useState<boolean>(false);

  useEffect(() => {
    if (!showClearConfirm) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowClearConfirm(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showClearConfirm]);

  const activeFile = lastCodeChange?.filePath || liveContext.file;
  const formattedProject =
    liveContext.project?.replace(/\bSora\s*AI\b/gi, "Myraa AI").replace(/\bSora\b/gi, "Myraa") ||
    "Myraa AI";

  const hasValidConfidence = /^\d+%/.test(liveContext.confidence || "");
  const hasScreenCapture = liveContext.lastScreenUpdateAt > 0;
  const latestRelevantEvent = recentContextEvents.length > 0 ? recentContextEvents[0] : null;

  const perceptionStatus = isContextPaused
    ? "Paused"
    : continuousScreenEnabled || isScreenSharing
    ? "Active"
    : "Standby";

  const perceptionStatusClass = isContextPaused
    ? "text-[var(--myraa-warning)]"
    : continuousScreenEnabled || isScreenSharing
    ? "text-[var(--myraa-positive)]"
    : "text-[var(--myraa-text-muted)]";

  const fusionStatus = isContextRefreshing
    ? "Syncing"
    : isContextPaused
    ? "Paused"
    : hasContextSynced
    ? "Synced"
    : "Connecting";

  const fusionStatusClass = isContextPaused
    ? "text-[var(--myraa-warning)]"
    : hasContextSynced
    ? "text-[var(--myraa-positive)]"
    : "text-[var(--myraa-accent)]";

  const freshnessEntries = Object.entries(devDetails.freshnessSummary || {}) as Array<
    [string, ContextSourceFreshness]
  >;

  return (
    <aside
      className="col-span-1 md:col-span-4 lg:col-span-3 flex flex-col justify-between myraa-surface rounded-2xl p-4 md:h-full md:overflow-y-auto min-w-0"
      data-testid="live-context-panel"
      aria-label="Live Context"
    >
      <div className="space-y-4 min-w-0">
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-[var(--myraa-border-subtle)]">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                isContextPaused ? "bg-[var(--myraa-warning)]" : "bg-[var(--myraa-positive)]"
              }`}
            />
            <h2 className="text-[13px] font-medium text-[var(--myraa-text-primary)] truncate">
              Live context
            </h2>
          </div>
          <span
            className={`text-xs font-mono font-medium tabular-nums shrink-0 ${
              isContextPaused ? "text-[var(--myraa-warning)]" : "text-[var(--myraa-positive)]"
            }`}
          >
            {isContextPaused ? "Paused" : "Live"}
          </span>
        </div>

        {/* 1. Current session */}
        <section className="space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--myraa-text-muted)]">
            <Layers size={14} strokeWidth={1.5} />
            <span>Current session</span>
          </div>

          <div className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)] shrink-0">
                <Monitor size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                <span>App</span>
              </span>
              <span
                className={`truncate ${
                  liveContext.app === "Unavailable"
                    ? "text-[var(--myraa-text-muted)] font-normal"
                    : "font-medium text-[var(--myraa-text-primary)]"
                }`}
                title={liveContext.app}
              >
                {liveContext.app}
              </span>
            </div>

            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)] shrink-0">
                <Folder size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                <span>Project</span>
              </span>
              <span className="font-medium text-[var(--myraa-text-primary)] truncate" title={formattedProject}>
                {formattedProject}
              </span>
            </div>

            {activeFile && (
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)] shrink-0">
                  <Code2 size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                  <span>File</span>
                </span>
                <span
                  className="font-mono truncate font-medium text-[var(--myraa-accent)]"
                  title={activeFile}
                >
                  {activeFile}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)] shrink-0">
                <Target size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                <span>Task</span>
              </span>
              <span
                className={`truncate ${
                  resolvedCurrentTask === "Idle — ready"
                    ? "text-[var(--myraa-text-muted)] font-normal"
                    : "text-[var(--myraa-text-primary)] font-medium"
                }`}
                title={resolvedCurrentTask}
              >
                {resolvedCurrentTask}
              </span>
            </div>
          </div>
        </section>

        {/* 2. Current activity */}
        <section className="pt-3 border-t border-[var(--myraa-border-subtle)] space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--myraa-text-muted)]">
            <Activity size={14} strokeWidth={1.5} />
            <span>Current activity</span>
          </div>
          <div className="flex items-center gap-2 px-2.5 py-2 rounded-lg bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border-subtle)] text-xs text-[var(--myraa-text-primary)]">
            <Pencil size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)] shrink-0" />
            <span className="truncate" title={resolvedCurrentActivity}>
              {resolvedCurrentActivity}
            </span>
          </div>
        </section>

        {/* 3. Perception */}
        <section className="pt-3 border-t border-[var(--myraa-border-subtle)] space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--myraa-text-muted)]">
            <Eye size={14} strokeWidth={1.5} />
            <span>Perception</span>
          </div>

          <div className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)]">
                <Monitor size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                <span>Screen perception</span>
              </span>
              <span className={`font-mono font-medium ${perceptionStatusClass}`}>
                {perceptionStatus}
              </span>
            </div>

            {hasScreenCapture && (
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)]">
                  <Clock size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                  <span>Last update</span>
                </span>
                <span className="font-mono font-medium text-[var(--myraa-text-primary)] tabular-nums">
                  {formatLastContextUpdate(liveContext.lastScreenUpdateAt)}
                </span>
              </div>
            )}

            {hasValidConfidence && (
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)]">
                  <BarChart2 size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                  <span>Confidence</span>
                </span>
                <span className="font-mono font-medium text-[var(--myraa-positive)] tabular-nums">
                  {liveContext.confidence}
                </span>
              </div>
            )}

            <p className="text-xs text-[var(--myraa-text-muted)] leading-relaxed pt-0.5">
              Derived from active app, file, and task signals.
            </p>
          </div>
        </section>

        {/* 4. Context sources */}
        <section className="pt-3 border-t border-[var(--myraa-border-subtle)] space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--myraa-text-muted)]">
            <Layers size={14} strokeWidth={1.5} />
            <span>Context sources</span>
          </div>

          <div className="space-y-1.5 text-xs">
            {hasContextSynced && liveContext.activeSources > 0 && (
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)]">
                  <Link2 size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                  <span>Active sources</span>
                </span>
                <span className="font-mono font-medium text-[var(--myraa-positive)] tabular-nums">
                  {liveContext.activeSources} connected
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)]">
                <RefreshCw size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                <span>Context fusion</span>
              </span>
              <span className={`font-mono font-medium ${fusionStatusClass}`}>
                {fusionStatus}
              </span>
            </div>
          </div>
        </section>

        {/* 5. Recent context */}
        <section className="pt-3 border-t border-[var(--myraa-border-subtle)] space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--myraa-text-muted)]">
            <HistoryIcon size={14} strokeWidth={1.5} />
            <span>Recent context</span>
          </div>

          {latestRelevantEvent ? (
            <div className="flex items-center gap-2 px-2.5 py-2 rounded-lg bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border-subtle)] text-xs text-[var(--myraa-text-primary)]">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)] shrink-0" />
              <span className="truncate" title={latestRelevantEvent}>
                {latestRelevantEvent}
              </span>
            </div>
          ) : (
            <p className="text-xs text-[var(--myraa-text-muted)]">
              No recent context events
            </p>
          )}
        </section>

        {/* 6. Collapsible Developer Details */}
        <section className="pt-2 border-t border-[var(--myraa-border-subtle)]">
          <button
            type="button"
            onClick={() => setShowDeveloperDetails((prev) => !prev)}
            aria-expanded={showDeveloperDetails}
            data-testid="developer-details-toggle"
            className="w-full flex items-center justify-between py-1 text-xs font-medium text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer"
          >
            <span>Developer details</span>
            {showDeveloperDetails ? (
              <ChevronDown size={14} strokeWidth={1.5} />
            ) : (
              <ChevronRight size={14} strokeWidth={1.5} />
            )}
          </button>

          {showDeveloperDetails && (
            <div
              className="mt-2 p-3 rounded-xl bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border)] space-y-2 text-xs font-mono tabular-nums"
              data-testid="developer-details-content"
            >
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--myraa-text-muted)]">Fusion latency</span>
                  <span className="text-[var(--myraa-text-primary)]">
                    {liveContext.fusionLatencyMs !== null ? `~${liveContext.fusionLatencyMs} ms` : "Not measured"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--myraa-text-muted)]">Context ID</span>
                  <span className="text-[var(--myraa-text-primary)] truncate">{devDetails.contextId}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--myraa-text-muted)]">Window</span>
                  <span className="text-[var(--myraa-text-primary)] truncate" title={liveContext.window}>
                    {liveContext.window || "None"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--myraa-text-muted)]">Last synced</span>
                  <span className="text-[var(--myraa-text-primary)]">
                    {devDetails.lastSyncedAt
                      ? new Date(devDetails.lastSyncedAt).toLocaleTimeString()
                      : "Pending"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--myraa-text-muted)]">Screen timestamp</span>
                  <span className="text-[var(--myraa-text-primary)] truncate">
                    {hasScreenCapture
                      ? new Date(liveContext.lastScreenUpdateAt).toLocaleString()
                      : "No capture"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--myraa-text-muted)]">Provenance / conflicts</span>
                  <span className="text-[var(--myraa-text-primary)]">
                    {devDetails.provenanceCount} / {devDetails.conflictsCount}
                  </span>
                </div>
                {devDetails.deviceType && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--myraa-text-muted)]">Device</span>
                    <span className="text-[var(--myraa-text-primary)]">{devDetails.deviceType}</span>
                  </div>
                )}
              </div>

              {lastCodeChange && (
                <div className="pt-2 border-t border-[var(--myraa-border-subtle)] space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--myraa-text-muted)]">Diff lines</span>
                    <span className="text-[var(--myraa-warning)] font-medium">
                      +{lastCodeChange.linesChanged}
                    </span>
                  </div>
                  <p className="text-[var(--myraa-text-secondary)] truncate" title={lastCodeChange.summary}>
                    {lastCodeChange.summary}
                  </p>
                </div>
              )}

              {freshnessEntries.length > 0 && (
                <div className="pt-2 border-t border-[var(--myraa-border-subtle)] space-y-1.5">
                  <div className="text-[var(--myraa-text-muted)]">
                    Internal sources ({freshnessEntries.length})
                  </div>
                  <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                    {freshnessEntries.map(([sourceId, info]) => (
                      <div key={sourceId} className="flex items-center justify-between gap-1 truncate">
                        <span className="text-[var(--myraa-text-secondary)] truncate">{sourceId}</span>
                        <span
                          className={
                            info.isFresh
                              ? "text-[var(--myraa-positive)]"
                              : "text-[var(--myraa-text-muted)]"
                          }
                        >
                          {info.isFresh ? "fresh" : info.ageMs >= 0 ? "stale" : "idle"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Footer Action Buttons */}
      <div className="pt-3 mt-4 border-t border-[var(--myraa-border-subtle)] grid grid-cols-3 md:grid-cols-1 lg:grid-cols-3 gap-2 shrink-0">
        <button
          type="button"
          onClick={onTogglePause}
          className="h-8 flex items-center justify-center gap-1.5 px-2.5 rounded-lg text-xs font-medium myraa-control text-[var(--myraa-text-primary)] cursor-pointer min-w-0"
          data-testid="pause-context-btn"
          title={isContextPaused ? "Resume Context" : "Pause Context"}
        >
          {isContextPaused ? (
            <Play size={14} strokeWidth={1.5} className="shrink-0" />
          ) : (
            <Pause size={14} strokeWidth={1.5} className="shrink-0" />
          )}
          <span className="truncate">{isContextPaused ? "Resume" : "Pause"}</span>
        </button>

        <button
          type="button"
          onClick={onRefreshContext}
          disabled={isContextRefreshing}
          className="h-8 flex items-center justify-center gap-1.5 px-2.5 rounded-lg text-xs font-medium myraa-control text-[var(--myraa-accent)] cursor-pointer disabled:opacity-60 min-w-0"
          data-testid="refresh-context-btn"
          title="Refresh Context"
        >
          <RefreshCw
            size={14}
            strokeWidth={1.5}
            className={`shrink-0 ${isContextRefreshing ? "animate-spin" : ""}`}
          />
          <span className="truncate">Refresh</span>
        </button>

        <button
          type="button"
          onClick={() => setShowClearConfirm(true)}
          className="h-8 flex items-center justify-center gap-1.5 px-2.5 rounded-lg text-xs font-medium myraa-control text-[var(--myraa-negative)] cursor-pointer min-w-0"
          data-testid="clear-context-btn"
          title="Clear Context"
        >
          <Trash2 size={14} strokeWidth={1.5} className="shrink-0" />
          <span className="truncate">Clear</span>
        </button>
      </div>

      {/* Clear Context Confirmation Dialog */}
      {showClearConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-context-dialog-title"
          data-testid="clear-context-confirm-dialog"
          onClick={() => setShowClearConfirm(false)}
        >
          <div
            className="w-full max-w-xs rounded-2xl myraa-surface-elevated p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1.5">
              <h3
                id="clear-context-dialog-title"
                className="text-sm font-semibold text-[var(--myraa-text-primary)]"
              >
                Clear live context
              </h3>
              <p className="text-xs text-[var(--myraa-text-secondary)] leading-relaxed">
                This clears recent context events and resets the active session summary.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowClearConfirm(false)}
                className="h-8 px-3 rounded-lg text-xs font-medium myraa-control text-[var(--myraa-text-primary)] cursor-pointer"
                data-testid="cancel-clear-context-btn"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  onClearContext();
                  setShowClearConfirm(false);
                }}
                className="h-8 px-3 rounded-lg text-xs font-medium bg-[var(--myraa-negative)] text-white hover:opacity-90 transition-opacity duration-150 cursor-pointer"
                data-testid="confirm-clear-context-btn"
              >
                Clear context
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
