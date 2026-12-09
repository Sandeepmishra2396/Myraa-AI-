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

  const perceptionBadgeClass = isContextPaused
    ? "text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/25"
    : continuousScreenEnabled || isScreenSharing
    ? "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/25"
    : "text-slate-600 dark:text-[#8994A6] bg-slate-100 dark:bg-[#111722] border-slate-200 dark:border-[#202938]";

  const fusionStatus = isContextRefreshing
    ? "Syncing"
    : isContextPaused
    ? "Paused"
    : hasContextSynced
    ? "Synced"
    : "Connecting";

  const fusionBadgeClass = isContextPaused
    ? "text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/25"
    : hasContextSynced
    ? "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/25"
    : "text-sky-700 dark:text-[#38BDF8] bg-sky-500/10 border-sky-500/25";

  const freshnessEntries = Object.entries(devDetails.freshnessSummary || {}) as Array<
    [string, ContextSourceFreshness]
  >;

  return (
    <aside
      className="col-span-1 md:col-span-4 lg:col-span-3 flex flex-col justify-between neural-glass-panel rounded-2xl p-2.5 md:h-full md:overflow-y-auto min-w-0"
      data-testid="live-context-panel"
      aria-label="Live Context"
    >
      <div className="space-y-2 min-w-0">
        {/* Header */}
        <div className="flex items-center justify-between pb-1.5 border-b border-slate-200 dark:border-[#202938]/70">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                isContextPaused
                  ? "bg-amber-500 shadow-[0_0_6px_#F59E0B]"
                  : "bg-[#10B981] shadow-[0_0_6px_#10B981]"
              }`}
            />
            <h2 className="text-xs font-semibold tracking-wide text-slate-900 dark:text-[#F4F7FB] truncate">
              Live Context
            </h2>
          </div>
          <span
            className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded-md border shrink-0 ${
              isContextPaused
                ? "text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/30"
                : "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/30"
            }`}
          >
            {isContextPaused ? "PAUSED" : "LIVE"}
          </span>
        </div>

        {/* 1. Current Session */}
        <section className="space-y-1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#0284C7] dark:text-[#38BDF8]">
            <Layers size={12} />
            <span>Current Session</span>
          </div>

          <div className="space-y-1 text-[11px]">
            <div className="flex items-center justify-between gap-2.5">
              <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                <Monitor size={11} />
                <span>Current App</span>
              </span>
              <span
                className={`truncate ${
                  liveContext.app === "Unavailable"
                    ? "text-slate-500 dark:text-[#8994A6] font-normal"
                    : "font-semibold text-slate-900 dark:text-[#F4F7FB]"
                }`}
                title={liveContext.app}
              >
                {liveContext.app}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2.5">
              <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                <Folder size={11} />
                <span>Current Project</span>
              </span>
              <span className="font-semibold text-slate-900 dark:text-[#F4F7FB] truncate" title={formattedProject}>
                {formattedProject}
              </span>
            </div>

            {activeFile && (
              <div className="flex items-center justify-between gap-2.5">
                <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                  <Code2 size={11} />
                  <span>Current File</span>
                </span>
                <span
                  className="font-mono truncate font-medium text-[#0284C7] dark:text-[#38BDF8]"
                  title={activeFile}
                >
                  {activeFile}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-2.5">
              <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                <Target size={11} />
                <span>Current Task</span>
              </span>
              <span
                className={`truncate ${
                  resolvedCurrentTask === "Idle — ready"
                    ? "text-slate-500 dark:text-[#8994A6] font-normal"
                    : "text-slate-900 dark:text-[#F4F7FB] font-medium"
                }`}
                title={resolvedCurrentTask}
              >
                {resolvedCurrentTask}
              </span>
            </div>
          </div>
        </section>

        {/* 2. Current Activity */}
        <section className="pt-2 border-t border-slate-200 dark:border-[#202938]/60 space-y-1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#0284C7] dark:text-[#38BDF8]">
            <Activity size={12} />
            <span>Current Activity</span>
          </div>
          <div className="flex items-center gap-2 px-2 py-1 rounded-xl bg-sky-50/70 dark:bg-[#0F172A]/85 border border-sky-200 dark:border-[#1E3A5F]/70 text-[11px] text-slate-800 dark:text-[#E2E8F0]">
            <Pencil size={11} className="text-slate-500 dark:text-[#8994A6] shrink-0" />
            <span className="truncate" title={resolvedCurrentActivity}>
              {resolvedCurrentActivity}
            </span>
          </div>
        </section>

        {/* 3. Perception */}
        <section className="pt-2 border-t border-slate-200 dark:border-[#202938]/60 space-y-1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#0284C7] dark:text-[#38BDF8]">
            <Eye size={12} />
            <span>Perception</span>
          </div>

          <div className="space-y-1 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                <Monitor size={11} />
                <span>Screen Perception</span>
              </span>
              <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full border leading-tight ${perceptionBadgeClass}`}>
                {perceptionStatus}
              </span>
            </div>

            {hasScreenCapture && (
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                  <Clock size={11} />
                  <span>Last Screen Update</span>
                </span>
                <span className="font-medium text-slate-900 dark:text-[#F4F7FB]">
                  {formatLastContextUpdate(liveContext.lastScreenUpdateAt)}
                </span>
              </div>
            )}

            {hasValidConfidence && (
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                  <BarChart2 size={11} />
                  <span>Context Confidence</span>
                </span>
                <span className="text-[10px] font-medium px-2 py-0.5 rounded-full border leading-tight text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/25">
                  {liveContext.confidence}
                </span>
              </div>
            )}

            <p className="text-[10px] text-slate-500 dark:text-[#64748B] leading-tight">
              Based on active app, project file, and task signals.
            </p>
          </div>
        </section>

        {/* 4. Context Sources */}
        <section className="pt-2 border-t border-slate-200 dark:border-[#202938]/60 space-y-1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#0284C7] dark:text-[#38BDF8]">
            <Layers size={12} />
            <span>Context Sources</span>
          </div>

          <div className="space-y-1 text-[11px]">
            {hasContextSynced && liveContext.activeSources > 0 && (
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                  <Link2 size={11} />
                  <span>Active Sources</span>
                </span>
                <span className="text-[10px] font-medium px-2 py-0.5 rounded-full border leading-tight text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/25">
                  {liveContext.activeSources} Connected
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                <RefreshCw size={11} />
                <span>Context Fusion</span>
              </span>
              <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full border leading-tight ${fusionBadgeClass}`}>
                {fusionStatus}
              </span>
            </div>
          </div>
        </section>

        {/* 5. Recent Context */}
        <section className="pt-2 border-t border-slate-200 dark:border-[#202938]/60 space-y-1">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#0284C7] dark:text-[#38BDF8]">
            <HistoryIcon size={12} />
            <span>Recent Context</span>
          </div>

          {latestRelevantEvent ? (
            <div className="flex items-center gap-2 px-2 py-1 rounded-lg bg-slate-100/70 dark:bg-[#111722]/80 border border-slate-200/80 dark:border-[#202938] text-[11px] text-slate-700 dark:text-[#CBD5E1]">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
              <span className="truncate" title={latestRelevantEvent}>
                {latestRelevantEvent}
              </span>
            </div>
          ) : (
            <p className="text-[11px] text-slate-400 dark:text-[#64748B] italic">
              No recent context events
            </p>
          )}
        </section>

        {/* 6. Collapsible Developer Details (collapsed by default) */}
        <section className="pt-1.5 border-t border-slate-200 dark:border-[#202938]/60">
          <button
            type="button"
            onClick={() => setShowDeveloperDetails((prev) => !prev)}
            aria-expanded={showDeveloperDetails}
            data-testid="developer-details-toggle"
            className="w-full flex items-center justify-between py-0.5 text-[11px] font-medium text-slate-500 dark:text-[#8994A6] hover:text-[#0284C7] dark:hover:text-[#38BDF8] transition-colors cursor-pointer"
          >
            <span>Developer Details</span>
            {showDeveloperDetails ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>

          {showDeveloperDetails && (
            <div
              className="mt-1.5 p-2.5 rounded-xl bg-slate-100/80 dark:bg-[#0B0F17]/90 border border-slate-200 dark:border-[#202938] space-y-2 text-[10px] font-mono"
              data-testid="developer-details-content"
            >
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-[#8994A6]">Fusion Latency</span>
                  <span className="text-slate-900 dark:text-[#F4F7FB]">
                    {liveContext.fusionLatencyMs !== null ? `~${liveContext.fusionLatencyMs} ms` : "Not measured"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-[#8994A6]">Context ID</span>
                  <span className="text-slate-900 dark:text-[#F4F7FB] truncate">{devDetails.contextId}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-[#8994A6]">Window</span>
                  <span className="text-slate-900 dark:text-[#F4F7FB] truncate" title={liveContext.window}>
                    {liveContext.window || "None"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-[#8994A6]">Last Synced</span>
                  <span className="text-slate-900 dark:text-[#F4F7FB]">
                    {devDetails.lastSyncedAt
                      ? new Date(devDetails.lastSyncedAt).toLocaleTimeString()
                      : "Pending"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-[#8994A6]">Screen Timestamp</span>
                  <span className="text-slate-900 dark:text-[#F4F7FB] truncate">
                    {hasScreenCapture
                      ? new Date(liveContext.lastScreenUpdateAt).toLocaleString()
                      : "No capture"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500 dark:text-[#8994A6]">Provenance / Conflicts</span>
                  <span className="text-slate-900 dark:text-[#F4F7FB]">
                    {devDetails.provenanceCount} / {devDetails.conflictsCount}
                  </span>
                </div>
                {devDetails.deviceType && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500 dark:text-[#8994A6]">Device</span>
                    <span className="text-slate-900 dark:text-[#F4F7FB]">{devDetails.deviceType}</span>
                  </div>
                )}
              </div>

              {lastCodeChange && (
                <div className="pt-1.5 border-t border-slate-200 dark:border-[#202938]/80 space-y-0.5">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500 dark:text-[#8994A6]">Diff Lines</span>
                    <span className="text-amber-600 dark:text-amber-400 font-semibold">
                      +{lastCodeChange.linesChanged}
                    </span>
                  </div>
                  <p className="text-slate-600 dark:text-[#8994A6] truncate" title={lastCodeChange.summary}>
                    {lastCodeChange.summary}
                  </p>
                </div>
              )}

              {freshnessEntries.length > 0 && (
                <div className="pt-1.5 border-t border-slate-200 dark:border-[#202938]/80 space-y-1">
                  <div className="text-slate-500 dark:text-[#8994A6]">Internal Sources ({freshnessEntries.length})</div>
                  <div className="grid grid-cols-2 gap-x-2 gap-y-0.5">
                    {freshnessEntries.map(([sourceId, info]) => (
                      <div key={sourceId} className="flex items-center justify-between gap-1 truncate">
                        <span className="text-slate-600 dark:text-[#8994A6] truncate">{sourceId}</span>
                        <span
                          className={
                            info.isFresh
                              ? "text-emerald-600 dark:text-emerald-400"
                              : "text-slate-400 dark:text-[#64748B]"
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
      <div className="pt-2 mt-1.5 border-t border-slate-200 dark:border-[#202938]/70 grid grid-cols-3 md:grid-cols-1 lg:grid-cols-3 gap-1.5 shrink-0">
        <button
          type="button"
          onClick={onTogglePause}
          className="h-7 flex items-center justify-center gap-1 px-2 rounded-lg text-[10px] font-medium border border-slate-200 dark:border-[#202938] bg-slate-100/80 dark:bg-[#111722] text-slate-700 dark:text-[#CBD5E1] hover:border-slate-300 dark:hover:border-slate-600 transition-colors cursor-pointer min-w-0"
          data-testid="pause-context-btn"
          title={isContextPaused ? "Resume Context" : "Pause Context"}
        >
          {isContextPaused ? <Play size={11} className="shrink-0" /> : <Pause size={11} className="shrink-0" />}
          <span className="truncate">{isContextPaused ? "Resume" : "Pause"}</span>
        </button>

        <button
          type="button"
          onClick={onRefreshContext}
          disabled={isContextRefreshing}
          className="h-7 flex items-center justify-center gap-1 px-2 rounded-lg text-[10px] font-medium border border-[#0284C7]/40 dark:border-[#3B82F6]/50 bg-sky-50/80 dark:bg-[#0F2942]/80 text-[#0284C7] dark:text-[#60A5FA] hover:bg-sky-100 dark:hover:bg-[#173657] transition-colors cursor-pointer disabled:opacity-60 min-w-0"
          data-testid="refresh-context-btn"
          title="Refresh Context"
        >
          <RefreshCw size={11} className={`shrink-0 ${isContextRefreshing ? "animate-spin" : ""}`} />
          <span className="truncate">Refresh</span>
        </button>

        <button
          type="button"
          onClick={() => setShowClearConfirm(true)}
          className="h-7 flex items-center justify-center gap-1 px-2 rounded-lg text-[10px] font-medium border border-rose-300/70 dark:border-rose-500/40 bg-rose-50/80 dark:bg-rose-950/30 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/50 transition-colors cursor-pointer min-w-0"
          data-testid="clear-context-btn"
          title="Clear Context"
        >
          <Trash2 size={11} className="shrink-0" />
          <span className="truncate">Clear</span>
        </button>
      </div>

      {/* Clear Context Confirmation Dialog */}
      {showClearConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-context-dialog-title"
          data-testid="clear-context-confirm-dialog"
          onClick={() => setShowClearConfirm(false)}
        >
          <div
            className="w-full max-w-xs rounded-2xl neural-glass-elevated p-4 space-y-3 border border-slate-200 dark:border-[#202938]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1">
              <h3
                id="clear-context-dialog-title"
                className="text-xs font-semibold text-slate-900 dark:text-[#F4F7FB]"
              >
                Clear Live Context?
              </h3>
              <p className="text-[11px] text-slate-600 dark:text-[#8994A6] leading-relaxed">
                This will clear recent context events and reset the active session summary.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowClearConfirm(false)}
                className="px-3 py-1.5 rounded-lg text-[11px] font-medium border border-slate-200 dark:border-[#202938] bg-slate-100/80 dark:bg-[#111722] text-slate-700 dark:text-[#CBD5E1] hover:border-slate-300 dark:hover:border-slate-600 transition-colors cursor-pointer"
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
                className="px-3 py-1.5 rounded-lg text-[11px] font-medium border border-rose-500/40 bg-rose-600 text-white hover:bg-rose-500 transition-colors cursor-pointer"
                data-testid="confirm-clear-context-btn"
              >
                Clear Context
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
