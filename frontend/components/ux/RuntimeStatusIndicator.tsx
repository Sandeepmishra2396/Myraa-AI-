import React, { useState, useEffect } from "react";
import {
  Server,
  Cpu,
  Cloud,
  CloudOff,
  Shield,
  Radio,
  RefreshCw,
  AlertTriangle,
  X,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import {
  getRuntimeMode,
  isDesktopLocal,
  getBackendBaseUrl,
  getDesktopAgentUrl,
  getCloudBackendUrl,
  RuntimeSystemStatus,
} from "../../../platform/runtimeMode";

const EASE = [0.22, 1, 0.36, 1] as const;

export const RuntimeStatusIndicator: React.FC = () => {
  const [showModal, setShowModal] = useState<boolean>(false);
  const [isRetryingAgent, setIsRetryingAgent] = useState<boolean>(false);
  const [status, setStatus] = useState<RuntimeSystemStatus>(() => {
    const isDesk = isDesktopLocal();
    return {
      runtimeMode: getRuntimeMode(),
      isDesktop: isDesk,
      backend: isDesk ? "LOCAL" : "CLOUD",
      backendUrl: getBackendBaseUrl(),
      localBackendPort: (window as any).myraa?.localBackendPort ?? (isDesk ? 3000 : null),
      desktopAgent: isDesk ? "STARTING" : "OFFLINE",
      desktopAgentUrl: getDesktopAgentUrl(),
      desktopAgentToolCount: 0,
      gemini: "CONNECTING",
      cloudServices: "CONNECTING",
      cloudUrl: getCloudBackendUrl(),
      security: "ACTIVE",
      isOfflineMode: false,
    };
  });

  const pollSystemStatus = async () => {
    try {
      if ((window as any).myraa?.getSystemStatus) {
        const sys = await (window as any).myraa.getSystemStatus();
        if (sys) {
          setStatus((prev) => ({
            ...prev,
            ...sys,
            runtimeMode: sys.runtimeMode || prev.runtimeMode,
            backendUrl: sys.backendUrl || prev.backendUrl,
          }));
          return;
        }
      }

      const isDesk = isDesktopLocal();
      let agentOnline = false;
      let toolCount = 0;
      let agentVer = "";

      if (isDesk) {
        try {
          const agentRes = await fetch("http://127.0.0.1:8765/health", { cache: "no-store" });
          if (agentRes.ok) {
            const data = await agentRes.json();
            agentOnline = true;
            toolCount = data.tool_count || (Array.isArray(data.tools) ? data.tools.length : 0);
            agentVer = data.version || "1.0.0";
          }
        } catch {
          agentOnline = false;
        }
      }

      let backendOk = false;
      try {
        const healthRes = await fetch("/health", { cache: "no-store" });
        backendOk = healthRes.ok;
      } catch {
        backendOk = false;
      }

      let cloudConnected = navigator.onLine;
      if (isDesk || window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") {
        cloudConnected = backendOk || navigator.onLine;
      } else {
        try {
          const cloudRes = await fetch("/health", { cache: "no-store" });
          cloudConnected = cloudRes.ok;
        } catch {
          cloudConnected = navigator.onLine;
        }
      }

      setStatus((prev) => ({
        ...prev,
        runtimeMode: getRuntimeMode(),
        isDesktop: isDesk,
        backend: backendOk ? (isDesk ? "LOCAL" : "CLOUD") : "OFFLINE",
        desktopAgent: isDesk ? (agentOnline ? "ONLINE" : "ERROR") : "OFFLINE",
        desktopAgentToolCount: toolCount,
        desktopAgentVersion: agentVer,
        cloudServices: cloudConnected ? "CONNECTED" : "OFFLINE",
        gemini: cloudConnected ? "READY" : "OFFLINE",
        isOfflineMode: !cloudConnected,
      }));
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    pollSystemStatus();
    const interval = setInterval(pollSystemStatus, 6000);

    let cleanupIpc: (() => void) | undefined;
    if ((window as any).myraa?.onSystemStatus) {
      cleanupIpc = (window as any).myraa.onSystemStatus((updated: any) => {
        if (updated) setStatus((prev) => ({ ...prev, ...updated }));
      });
    }

    return () => {
      clearInterval(interval);
      cleanupIpc?.();
    };
  }, []);

  const handleRetryAgent = async () => {
    setIsRetryingAgent(true);
    try {
      if ((window as any).myraa?.retryDesktopAgent) {
        const updated = await (window as any).myraa.retryDesktopAgent();
        if (updated) setStatus((prev) => ({ ...prev, ...updated }));
      } else {
        await pollSystemStatus();
      }
    } finally {
      setTimeout(() => setIsRetryingAgent(false), 800);
    }
  };

  const isLocal = status.runtimeMode === "DESKTOP_LOCAL";
  const isAgentWarning = isLocal && (status.desktopAgent === "ERROR" || status.desktopAgent === "OFFLINE");
  const isCloudOffline = status.cloudServices === "OFFLINE";

  return (
    <>
      {/* Top Header Status Control */}
      <button
        data-testid="runtime-status-pill"
        onClick={() => setShowModal(true)}
        className={`h-8 px-2.5 rounded-lg text-xs border transition-colors duration-150 cursor-pointer select-none whitespace-nowrap shrink-0 flex items-center gap-2 ${
          isAgentWarning
            ? "bg-[var(--myraa-surface)] border-[var(--myraa-negative)]/40 text-[var(--myraa-negative)]"
            : isCloudOffline
            ? "bg-[var(--myraa-surface)] border-[var(--myraa-warning)]/40 text-[var(--myraa-warning)]"
            : "myraa-control text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)]"
        }`}
        title="View MYRAA Runtime Diagnostics"
      >
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              isAgentWarning
                ? "bg-[var(--myraa-negative)]"
                : isCloudOffline
                ? "bg-[var(--myraa-warning)]"
                : "bg-[var(--myraa-positive)]"
            }`}
          />
          <span className="hidden sm:inline font-medium text-[var(--myraa-text-primary)]">
            {isLocal ? "Desktop" : "Cloud"}
          </span>
          <span className="hidden sm:inline text-[var(--myraa-text-muted)]">·</span>
          <span className="font-mono text-[var(--myraa-text-muted)]">
            {isLocal ? "Local" : "Web"}
          </span>
        </span>

        {isAgentWarning && (
          <span className="text-xs font-mono text-[var(--myraa-negative)]">
            Agent offline
          </span>
        )}

        {isCloudOffline && !isAgentWarning && (
          <span className="text-xs font-mono text-[var(--myraa-warning)]">
            Offline
          </span>
        )}
      </button>

      {/* Runtime & Diagnostics Modal */}
      <AnimatePresence>
        {showModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: EASE }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs"
            onClick={() => setShowModal(false)}
          >
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.22, ease: EASE }}
              onClick={(e) => e.stopPropagation()}
              className="relative w-full max-w-lg myraa-surface-elevated rounded-2xl p-6 text-[var(--myraa-text-primary)] select-none"
            >
              {/* Header */}
              <div className="flex items-center justify-between pb-4 border-b border-[var(--myraa-border-subtle)]">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-lg bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border)] flex items-center justify-center text-[var(--myraa-accent)]">
                    <Server size={18} strokeWidth={1.5} />
                  </div>
                  <div>
                    <h3 className="text-sm font-semibold text-[var(--myraa-text-primary)]">
                      MYRAA runtime diagnostics
                    </h3>
                    <p className="text-xs text-[var(--myraa-text-muted)] font-mono">
                      Local desktop and cloud subsystem status
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setShowModal(false)}
                  className="p-1.5 rounded-lg text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] hover:bg-[var(--myraa-surface-raised)] transition-colors duration-150 cursor-pointer"
                  aria-label="Close diagnostics"
                >
                  <X size={16} strokeWidth={1.5} />
                </button>
              </div>

              {/* Runtime Mode Summary */}
              <div className="mt-4 p-3.5 rounded-xl bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border-subtle)] flex items-center justify-between gap-4">
                <div>
                  <div className="text-xs text-[var(--myraa-text-muted)]">
                    Active runtime mode
                  </div>
                  <div className="text-sm font-mono font-medium text-[var(--myraa-accent)] mt-0.5">
                    {status.runtimeMode}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-xs text-[var(--myraa-text-muted)]">
                    Environment
                  </div>
                  <div className="text-xs font-medium text-[var(--myraa-text-primary)] mt-0.5">
                    {isLocal ? "Windows Desktop" : "Browser Web"}
                  </div>
                </div>
              </div>

              {/* Subsystems Matrix */}
              <div className="mt-4 space-y-2 text-xs">
                {/* 1. Backend */}
                <div className="flex items-center justify-between p-3 rounded-xl bg-[var(--myraa-surface-raised)]/60 border border-[var(--myraa-border-subtle)]">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Server size={16} strokeWidth={1.5} className="text-[var(--myraa-text-muted)] shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--myraa-text-primary)]">Backend gateway</div>
                      <div className="text-xs font-mono text-[var(--myraa-text-muted)] truncate">
                        {status.backendUrl || "http://127.0.0.1:3000"}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono font-medium shrink-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        status.backend === "LOCAL"
                          ? "bg-[var(--myraa-positive)]"
                          : status.backend === "CLOUD"
                          ? "bg-[var(--myraa-accent)]"
                          : "bg-[var(--myraa-negative)]"
                      }`}
                    />
                    <span
                      className={
                        status.backend === "LOCAL"
                          ? "text-[var(--myraa-positive)]"
                          : status.backend === "CLOUD"
                          ? "text-[var(--myraa-accent)]"
                          : "text-[var(--myraa-negative)]"
                      }
                    >
                      {status.backend}
                    </span>
                  </div>
                </div>

                {/* 2. Desktop Agent */}
                <div className="flex items-center justify-between p-3 rounded-xl bg-[var(--myraa-surface-raised)]/60 border border-[var(--myraa-border-subtle)]">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Cpu size={16} strokeWidth={1.5} className="text-[var(--myraa-text-muted)] shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--myraa-text-primary)]">Desktop agent</div>
                      <div className="text-xs font-mono text-[var(--myraa-text-muted)] truncate">
                        {isLocal ? "127.0.0.1:8765" : "Not applicable on web"}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono font-medium tabular-nums shrink-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        status.desktopAgent === "ONLINE"
                          ? "bg-[var(--myraa-positive)]"
                          : status.desktopAgent === "STARTING"
                          ? "bg-[var(--myraa-warning)]"
                          : "bg-[var(--myraa-negative)]"
                      }`}
                    />
                    <span
                      className={
                        status.desktopAgent === "ONLINE"
                          ? "text-[var(--myraa-positive)]"
                          : status.desktopAgent === "STARTING"
                          ? "text-[var(--myraa-warning)]"
                          : "text-[var(--myraa-negative)]"
                      }
                    >
                      {status.desktopAgent}
                      {status.desktopAgentToolCount ? ` (${status.desktopAgentToolCount})` : ""}
                    </span>
                  </div>
                </div>

                {/* 3. Gemini Live */}
                <div className="flex items-center justify-between p-3 rounded-xl bg-[var(--myraa-surface-raised)]/60 border border-[var(--myraa-border-subtle)]">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Radio size={16} strokeWidth={1.5} className="text-[var(--myraa-text-muted)] shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--myraa-text-primary)]">Gemini Live voice</div>
                      <div className="text-xs font-mono text-[var(--myraa-text-muted)] truncate">
                        Bidirectional audio stream
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono font-medium shrink-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        status.gemini === "READY"
                          ? "bg-[var(--myraa-positive)]"
                          : status.gemini === "CONNECTING"
                          ? "bg-[var(--myraa-warning)]"
                          : "bg-[var(--myraa-text-muted)]"
                      }`}
                    />
                    <span
                      className={
                        status.gemini === "READY"
                          ? "text-[var(--myraa-positive)]"
                          : status.gemini === "CONNECTING"
                          ? "text-[var(--myraa-warning)]"
                          : "text-[var(--myraa-text-muted)]"
                      }
                    >
                      {status.gemini}
                    </span>
                  </div>
                </div>

                {/* 4. Cloud Services */}
                <div className="flex items-center justify-between p-3 rounded-xl bg-[var(--myraa-surface-raised)]/60 border border-[var(--myraa-border-subtle)]">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {status.cloudServices === "CONNECTED" ? (
                      <Cloud size={16} strokeWidth={1.5} className="text-[var(--myraa-text-muted)] shrink-0" />
                    ) : (
                      <CloudOff size={16} strokeWidth={1.5} className="text-[var(--myraa-warning)] shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--myraa-text-primary)]">Cloud services</div>
                      <div className="text-xs font-mono text-[var(--myraa-text-muted)] truncate">
                        https://myraa-ai-q0h3.onrender.com
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono font-medium shrink-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        status.cloudServices === "CONNECTED"
                          ? "bg-[var(--myraa-positive)]"
                          : "bg-[var(--myraa-warning)]"
                      }`}
                    />
                    <span
                      className={
                        status.cloudServices === "CONNECTED"
                          ? "text-[var(--myraa-positive)]"
                          : "text-[var(--myraa-warning)]"
                      }
                    >
                      {status.cloudServices}
                    </span>
                  </div>
                </div>

                {/* 5. Security Architecture */}
                <div className="flex items-center justify-between p-3 rounded-xl bg-[var(--myraa-surface-raised)]/60 border border-[var(--myraa-border-subtle)]">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Shield size={16} strokeWidth={1.5} className="text-[var(--myraa-text-muted)] shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--myraa-text-primary)]">Security & firewalls</div>
                      <div className="text-xs font-mono text-[var(--myraa-text-muted)] truncate">
                        Risk engine, data firewall, audit log
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono font-medium text-[var(--myraa-positive)] shrink-0">
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)]" />
                    <span>ACTIVE</span>
                  </div>
                </div>
              </div>

              {/* Diagnostic Alert if Desktop Agent Offline */}
              {isAgentWarning && (
                <div className="mt-4 p-3.5 rounded-xl bg-[var(--myraa-negative)]/10 border border-[var(--myraa-negative)]/25 text-xs">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle size={16} strokeWidth={1.5} className="text-[var(--myraa-negative)] shrink-0 mt-0.5" />
                    <div className="space-y-1.5">
                      <div className="font-medium text-[var(--myraa-text-primary)]">
                        Desktop agent not responding (127.0.0.1:8765)
                      </div>
                      <p className="text-[var(--myraa-text-secondary)] leading-relaxed">
                        Local automation tools are paused until the agent process starts.
                      </p>
                      <button
                        onClick={handleRetryAgent}
                        disabled={isRetryingAgent}
                        className="mt-1 inline-flex items-center gap-1.5 h-8 px-3 rounded-lg myraa-control text-xs font-medium text-[var(--myraa-text-primary)] cursor-pointer"
                      >
                        <RefreshCw size={14} strokeWidth={1.5} className={isRetryingAgent ? "animate-spin" : ""} />
                        <span>{isRetryingAgent ? "Checking agent" : "Retry desktop agent"}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Offline notice */}
              {isCloudOffline && (
                <div className="mt-4 p-3 rounded-xl bg-[var(--myraa-warning)]/10 border border-[var(--myraa-warning)]/25 text-xs text-[var(--myraa-text-secondary)] leading-relaxed">
                  <span className="font-medium text-[var(--myraa-text-primary)]">Offline resilience active:</span>{" "}
                  Local UI and desktop automation remain available without network connectivity.
                </div>
              )}

              {/* Footer */}
              <div className="mt-5 pt-3 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between text-xs text-[var(--myraa-text-muted)]">
                <span>Mishtron Labs · MYRAA v1.0.0</span>
                <button
                  onClick={pollSystemStatus}
                  className="flex items-center gap-1.5 text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer"
                >
                  <RefreshCw size={14} strokeWidth={1.5} />
                  <span>Refresh</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};
