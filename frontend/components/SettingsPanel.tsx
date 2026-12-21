import React, { useEffect, useState } from "react";
import {
  Settings,
  X,
  Power,
  Mic,
  Cpu,
  Info,
  Check,
  AlertTriangle,
  Volume2,
  Smile,
  KeyRound,
  Loader2,
  Trash2,
  Eye,
  EyeOff,
  ExternalLink,
  Shield,
  ShieldCheck,
  Globe,
  Brain,
  Lock,
  Database,
  Radio,
  Sliders,
  SlidersHorizontal,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { MyraaSettings, SupportedLanguageSetting, DEFAULT_SETTINGS, loadSettings, saveSettings } from "../lib/settingsStore";
import { getAccessToken, setAuthTokens } from "../lib/secureTokenStore";
import { PersonalityStudio } from "./PersonalityStudio";

export type SettingsTab = "general" | "personality" | "voice" | "system" | "security" | "memory" | "about";

interface SettingsPanelProps {
  isOpen: boolean;
  onClose: () => void;
  /** Optional tab to focus when opened externally. */
  requestedTab?: SettingsTab;
  /** When true, opens only the requested section without showing all tabs. */
  singleSectionMode?: boolean;
  /** Current settings (owned by App so wake-word state stays in sync). */
  settings: MyraaSettings;
  /** Persist a settings patch (also notifies App of changes). */
  onChange: (patch: Partial<MyraaSettings>) => void;
  themeColor: string;
  memories?: any[];
  onOpenMemoryDashboard?: () => void;
  onPersonaSaved?: (savedPersona: any) => void;
}

/** A single toggle row styled with Studio Paper and Studio Graphite tokens. */
function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="pt-3 pb-1 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between text-left">
      <div className="flex flex-col pr-4">
        <span className="text-xs font-medium text-[var(--myraa-text-primary)]">{label}</span>
        <span className="text-xs text-[var(--myraa-text-secondary)] font-sans mt-0.5 leading-snug">
          {description}
        </span>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`w-11 h-6 rounded-full p-0.5 transition-colors duration-150 focus:outline-none cursor-pointer shrink-0 ${
          checked ? "bg-[#0369A1] dark:bg-[#38BDF8]" : "bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border)]"
        }`}
      >
        <div
          className={`bg-white w-5 h-5 rounded-full shadow-xs transition-transform duration-150 ${
            checked ? "translate-x-5" : "translate-x-0"
          }`}
        />
      </button>
    </div>
  );
}

export function SettingsPanel({
  isOpen,
  onClose,
  requestedTab,
  singleSectionMode = false,
  settings,
  onChange,
  themeColor,
  memories,
  onOpenMemoryDashboard,
  onPersonaSaved,
}: SettingsPanelProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(requestedTab || "general");

  useEffect(() => {
    if (isOpen && requestedTab) {
      setActiveTab(requestedTab);
    }
  }, [isOpen, requestedTab]);
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [agentHealth, setAgentHealth] = useState<{
    online: boolean;
    toolCount?: number;
    cpu?: string;
    ram?: string;
  }>({ online: false });

  const isLocalOrigin =
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1" ||
      window.location.hostname === "::1");

  const [apiKeyMeta, setApiKeyMeta] = useState<{
    hasApiKey: boolean;
    source?: string;
    masked?: string;
    prefix?: string;
    isPlaceholder?: boolean;
  }>({ hasApiKey: false });
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [keyStatusMsg, setKeyStatusMsg] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Desktop Control Passcode management state
  const [desktopGateStatus, setDesktopGateStatus] = useState<{
    unlocked: boolean;
    status: string;
    isConfigured: boolean;
    failedAttempts?: number;
    lockedOut?: boolean;
    retryAfterSeconds?: number;
  } | null>(null);
  const [desktopUnlockInput, setDesktopUnlockInput] = useState("");
  const [showDesktopUnlockPasscode, setShowDesktopUnlockPasscode] = useState(false);
  const [verifyingDesktopPasscode, setVerifyingDesktopPasscode] = useState(false);
  const [desktopPasscodeInput, setDesktopPasscodeInput] = useState("");
  const [showDesktopPasscode, setShowDesktopPasscode] = useState(false);
  const [savingDesktopPasscode, setSavingDesktopPasscode] = useState(false);
  const [desktopPasscodeMsg, setDesktopPasscodeMsg] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Authorized Folders & Files (Persistent Location Grants) state
  const [locationGrants, setLocationGrants] = useState<Array<{
    id: string;
    path: string;
    canonicalPath: string;
    type: "folder" | "file";
    access: "read";
    grantedAt: string;
    grantedBy: string;
    label?: string;
  }>>([]);
  const [grantPathInput, setGrantPathInput] = useState("");
  const [grantTypeInput, setGrantTypeInput] = useState<"folder" | "file">("folder");
  const [savingGrant, setSavingGrant] = useState(false);
  const [grantMsg, setGrantMsg] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const ensureOperatorAccessToken = async (): Promise<string | null> => {
    const existing = getAccessToken();
    if (existing) return existing;
    try {
      const res = await fetch("/api/security/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "desktop_local",
          identityId: "local_operator",
          role: "standard",
        }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.tokens?.accessToken) {
          setAuthTokens({
            accessToken: data.tokens.accessToken,
            refreshToken: data.tokens.refreshToken,
          });
          return data.tokens.accessToken;
        }
      }
    } catch {}
    return null;
  };

  const fetchDesktopGateStatus = async () => {
    try {
      const res = await fetch("/api/security/desktop-gate/status", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setDesktopGateStatus(data);
      }
    } catch {
      /* ignore */
    }
  };

  const handleVerifyDesktopPasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = desktopUnlockInput.trim();
    if (!clean || verifyingDesktopPasscode) return;
    setVerifyingDesktopPasscode(true);
    setDesktopPasscodeMsg(null);
    try {
      const token = await ensureOperatorAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetch("/api/security/desktop-gate/verify", {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({ passcode: clean }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setDesktopPasscodeMsg({
          type: "error",
          text: data.message || data.error || "Passcode verification failed.",
        });
        await fetchDesktopGateStatus();
        return;
      }
      setDesktopUnlockInput("");
      setDesktopPasscodeMsg({
        type: "success",
        text: data.message || "Code verified! Desktop control mode unlocked.",
      });
      await fetchDesktopGateStatus();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("myraa:desktop_gate_status", { detail: { unlocked: true, isConfigured: true } }));
      }
    } catch (err: any) {
      setDesktopPasscodeMsg({
        type: "error",
        text: err?.message || "Failed to verify desktop passcode.",
      });
    } finally {
      setVerifyingDesktopPasscode(false);
    }
  };

  const handleSaveDesktopPasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = desktopPasscodeInput.trim();
    if (!clean || savingDesktopPasscode) return;
    setSavingDesktopPasscode(true);
    setDesktopPasscodeMsg(null);
    try {
      const token = await ensureOperatorAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetch("/api/security/desktop-passcode", {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({ newPasscode: clean }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Failed to save passcode (HTTP ${res.status})`);
      }
      setDesktopPasscodeInput("");
      setDesktopPasscodeMsg({
        type: "success",
        text: data.message || "Naya desktop control passcode successfully set ho gaya hai!",
      });
      await fetchDesktopGateStatus();
    } catch (err: any) {
      setDesktopPasscodeMsg({
        type: "error",
        text: err?.message || "Failed to set desktop passcode.",
      });
    } finally {
      setSavingDesktopPasscode(false);
    }
  };

  const handleLockDesktopGate = async () => {
    setDesktopPasscodeMsg(null);
    try {
      const token = await ensureOperatorAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch("/api/security/desktop-gate/lock", {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({ reason: "Locked manually from Settings" }),
      });
      if (res.ok) {
        setDesktopPasscodeMsg({ type: "success", text: "Desktop control lock kar diya gaya hai." });
        await fetchDesktopGateStatus();
      }
    } catch {}
  };

  // Fetch API key & desktop gate status whenever Settings panel opens
  const fetchKeyStatus = async () => {
    try {
      const res = await fetch("/api/config", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setApiKeyMeta(data);
      }
    } catch {
      /* ignore */
    }
  };

  const fetchLocationGrants = async () => {
    try {
      const token = await ensureOperatorAccessToken();
      const headers: Record<string, string> = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch("/api/security/location-grants", {
        cache: "no-store",
        credentials: "same-origin",
        headers,
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.grants)) {
          setLocationGrants(data.grants);
        }
      }
    } catch {
      /* ignore */
    }
  };

  const handleAddLocationGrant = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = grantPathInput.trim();
    if (!clean || savingGrant) return;
    setSavingGrant(true);
    setGrantMsg(null);
    try {
      const token = await ensureOperatorAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch("/api/security/location-grants", {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({ path: clean, type: grantTypeInput }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setGrantMsg({
          type: "error",
          text: data.error || "Unable to authorize this location.",
        });
        return;
      }
      setGrantPathInput("");
      if (Array.isArray(data.grants)) {
        setLocationGrants(data.grants);
      } else {
        await fetchLocationGrants();
      }
      setGrantMsg({
        type: "success",
        text: data.alreadyExisted
          ? `Already authorized: ${data.grant?.canonicalPath || clean}`
          : `Authorized ${data.grant?.type || grantTypeInput}: ${data.grant?.canonicalPath || clean}`,
      });
    } catch (err: any) {
      setGrantMsg({
        type: "error",
        text: err?.message || "Failed to save location grant.",
      });
    } finally {
      setSavingGrant(false);
    }
  };

  const handleRevokeLocationGrant = async (id: string) => {
    setGrantMsg(null);
    try {
      const token = await ensureOperatorAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch("/api/security/location-grants/revoke", {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({ id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setGrantMsg({ type: "error", text: data.error || "Failed to revoke location grant." });
        return;
      }
      if (Array.isArray(data.grants)) {
        setLocationGrants(data.grants);
      } else {
        await fetchLocationGrants();
      }
      setGrantMsg({
        type: "success",
        text: `Revoked access for: ${data.grant?.canonicalPath || id}`,
      });
    } catch (err: any) {
      setGrantMsg({ type: "error", text: err?.message || "Failed to revoke location grant." });
    }
  };

  useEffect(() => {
    if (isOpen) {
      fetchKeyStatus();
      fetchDesktopGateStatus();
      fetchLocationGrants();
    }
  }, [isOpen]);

  const handleSaveApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const k = apiKeyInput.trim();
    if (!k || savingKey) return;
    setSavingKey(true);
    setKeyStatusMsg(null);
    try {
      const res = await fetch("/api/config/apikey", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: k }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to validate/save API key.");
      }
      setApiKeyInput("");
      setKeyStatusMsg({ type: "success", text: "Key verified & saved successfully! MYRAA is ready." });
      await fetchKeyStatus();
    } catch (err: any) {
      setKeyStatusMsg({ type: "error", text: err.message || "Failed to save key." });
    } finally {
      setSavingKey(false);
    }
  };

  const handleClearApiKey = async () => {
    if (!confirm("Are you sure you want to remove your saved Gemini API key?")) return;
    try {
      const res = await fetch("/api/config/apikey", { method: "DELETE" });
      if (res.ok) {
        setApiKeyInput("");
        setKeyStatusMsg({ type: "success", text: "API key removed." });
        await fetchKeyStatus();
      }
    } catch (err: any) {
      setKeyStatusMsg({ type: "error", text: err.message || "Failed to remove key." });
    }
  };

  // Enumerate microphones (mirrors how audio.ts grabs getUserMedia).
  useEffect(() => {
    if (!isOpen) return;
    const enumerate = async () => {
      try {
        if (!navigator.mediaDevices?.enumerateDevices) return;
        const devices = await navigator.mediaDevices.enumerateDevices();
        setMics(devices.filter((d) => d.kind === "audioinput"));
      } catch {
        /* permission may be needed first */
      }
    };
    enumerate();
  }, [isOpen]);

  // Probe desktop agent health (port 8765) via the server-side logs/health proxy.
  useEffect(() => {
    if (!isOpen) return;
    const probe = async () => {
      const isLocalOrigin =
        typeof window !== "undefined" &&
        (window.location.hostname === "localhost" ||
          window.location.hostname === "127.0.0.1" ||
          window.location.hostname === "::1");

      if (isLocalOrigin) {
        try {
          // Re-use the local agent directly (same machine, same browser).
          const res = await fetch("http://127.0.0.1:8765/health", { cache: "no-store" });
          if (res.ok) {
            const data = await res.json();
            setAgentHealth({ online: true, toolCount: data.tool_count });
            return;
          }
        } catch {
          // fall through to server proxy
        }
      }

      // Remote / Cloud web companion mode: use server proxy to avoid mixed-content / private-network CORS errors
      try {
        const res2 = await fetch("/api/agent-health", { cache: "no-store" });
        if (res2.ok) {
          const d = await res2.json();
          setAgentHealth({ online: !!d.online, toolCount: d.tool_count });
          return;
        }
      } catch {
        /* ignore */
      }
      setAgentHealth({ online: false });
    };
    probe();
    const id = setInterval(probe, 5000);
    return () => clearInterval(id);
  }, [isOpen]);

  const getThemeBadgeGlow = () => {
    switch (themeColor) {
      case "violet": return "border-purple-500/30 text-purple-400 bg-purple-500/10";
      case "crimson": return "border-rose-500/30 text-rose-400 bg-rose-500/10";
      case "emerald": return "border-emerald-500/30 text-emerald-400 bg-emerald-500/10";
      case "celestial": return "border-sky-500/30 text-sky-400 bg-sky-500/10";
      case "gold": return "border-amber-500/30 text-amber-400 bg-amber-500/10";
      case "rose": return "border-pink-500/30 text-pink-400 bg-pink-500/10";
      case "charcoal":
      default:
        return "border-blue-500/30 text-[#0284C7] bg-[#0284C7]/10";
    }
  };

  const tabs: { id: SettingsTab; label: string; icon: any; title: string; subtitle: string }[] = [
    { id: "general", label: "General", icon: Power, title: "General settings", subtitle: "Startup and appearance" },
    { id: "personality", label: "Personality", icon: Smile, title: "Personality studio", subtitle: "Modes, traits, voice preset, and language" },
    { id: "voice", label: "Voice", icon: Mic, title: "Voice settings", subtitle: "Language, wake word, and microphone" },
    { id: "system", label: "System", icon: Cpu, title: "System settings", subtitle: "Runtime, agent, and capabilities" },
    { id: "security", label: "Security", icon: ShieldCheck, title: "Security settings", subtitle: "Zero-trust guardrails and access" },
    { id: "memory", label: "Memory", icon: Brain, title: "Memory settings", subtitle: "Episodic and semantic memory" },
    { id: "about", label: "About", icon: Info, title: "About MYRAA", subtitle: "Architecture and version details" },
  ];
  const activeMeta = tabs.find((t) => t.id === activeTab) || tabs[0];
  const HeaderIcon = singleSectionMode ? activeMeta.icon : Settings;

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* Backdrop Overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            onClick={onClose}
            className="absolute inset-0 bg-black/40 z-40 backdrop-blur-xs"
          />

          {/* Slide-over Container */}
          <motion.div
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-y-0 right-0 w-full max-w-xl myraa-surface-elevated border-l border-[var(--myraa-border)] text-[var(--myraa-text-primary)] z-50 flex flex-col"
          >
            {/* Header */}
            <div className="p-5 sm:p-6 border-b border-[var(--myraa-border-subtle)] flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border)] flex items-center justify-center text-[var(--myraa-accent)]">
                  <HeaderIcon size={18} strokeWidth={1.5} />
                </div>
                <div>
                  <h3 className="font-display font-medium text-lg tracking-tight text-[var(--myraa-text-primary)]">
                    {singleSectionMode ? activeMeta.title : "MYRAA configuration"}
                  </h3>
                  <p className="text-xs text-[var(--myraa-text-muted)] mt-0.5">
                    {singleSectionMode ? activeMeta.subtitle : "System settings and preferences"}
                  </p>
                </div>
              </div>
              <button
                onClick={onClose}
                className="h-8 w-8 flex items-center justify-center rounded-lg myraa-control text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
                title="Close Settings"
                data-testid="close-settings-btn"
              >
                <X size={16} strokeWidth={1.5} />
              </button>
            </div>

            {/* Navigation Tabs row (hidden when opened for a single dedicated section) */}
            {!singleSectionMode && (
              <div className="px-5 sm:px-6 py-3 border-b border-[var(--myraa-border-subtle)] flex items-center gap-1 overflow-x-auto no-scrollbar">
                {tabs.map((t) => {
                  const Icon = t.icon;
                  const active = activeTab === t.id;
                  return (
                    <button
                      key={t.id}
                      data-testid={`settings-tab-${t.id}`}
                      data-tab-label={t.label.toUpperCase()}
                      onClick={() => setActiveTab(t.id)}
                      className={`flex items-center gap-1.5 h-8 px-2.5 rounded-lg border text-xs font-medium transition-colors duration-150 shrink-0 cursor-pointer ${
                        active
                          ? "border-[var(--myraa-border-hover)] bg-[var(--myraa-accent-soft)] text-[var(--myraa-accent)]"
                          : "border-transparent bg-transparent text-[var(--myraa-text-secondary)] hover:bg-[var(--myraa-surface-raised)] hover:text-[var(--myraa-text-primary)]"
                      }`}
                    >
                      <Icon size={13} strokeWidth={1.5} />
                      <span>{t.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Scrollable content area */}
            <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
              {/* ---------------- 1. GENERAL ---------------- */}
              {activeTab === "general" && (
                <div className="space-y-4">
                  <div className="text-xs font-medium text-[var(--myraa-text-muted)] flex items-center gap-1.5">
                    <Power size={14} strokeWidth={1.5} />
                    <span>Startup and appearance</span>
                  </div>

                  {/* Startup & Animations Card */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3">
                    <ToggleRow
                      label="Launch at startup"
                      description="Start MYRAA silently when Windows logs in"
                      checked={settings.autoStart}
                      onChange={(v) => {
                        onChange({ autoStart: v });
                      }}
                    />

                    <ToggleRow
                      label="UI animations"
                      description="Enable smooth transitions and audio-reactive stage cues"
                      checked={settings.animations}
                      onChange={(v) => onChange({ animations: v })}
                    />

                    {settings.autoStart && (
                      <div className="mt-2 p-3 rounded-lg border border-[var(--myraa-positive)]/25 bg-[var(--myraa-positive)]/10 flex items-center gap-2">
                        <Check size={14} strokeWidth={1.5} className="text-[var(--myraa-positive)] shrink-0" />
                        <span className="text-xs text-[var(--myraa-positive)]">
                          MYRAA will auto-launch on next Windows login.
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Gemini Credentials Card */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3.5">
                    <div className="text-xs font-medium text-[var(--myraa-text-primary)] flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        <KeyRound size={14} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                        <span>Gemini Live credentials</span>
                      </div>
                      <a
                        href="https://aistudio.google.com/apikey"
                        target="_blank"
                        rel="noreferrer"
                        className="text-xs text-[var(--myraa-accent)] hover:underline flex items-center gap-1"
                      >
                        Get free key <ExternalLink size={12} strokeWidth={1.5} />
                      </a>
                    </div>

                    {/* Status Badge */}
                    <div
                      className={`p-3 rounded-xl border flex items-center justify-between ${
                        apiKeyMeta.hasApiKey
                          ? "border-[var(--myraa-positive)]/25 bg-[var(--myraa-positive)]/10"
                          : "border-[var(--myraa-negative)]/25 bg-[var(--myraa-negative)]/10"
                      }`}
                    >
                      <div className="flex items-center gap-2.5">
                        <div
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            apiKeyMeta.hasApiKey ? "bg-[var(--myraa-positive)]" : "bg-[var(--myraa-negative)]"
                          }`}
                        />
                        <div>
                          <div className="text-xs font-medium text-[var(--myraa-text-primary)]">
                            {apiKeyMeta.hasApiKey
                              ? !isLocalOrigin
                                ? "Server Gemini API key active"
                                : "API key configured"
                              : !isLocalOrigin
                              ? apiKeyMeta.isPlaceholder
                                ? "Server key is unconfigured placeholder"
                                : "No server Gemini API key configured"
                              : "No valid API key"}
                          </div>
                          <div className="text-xs font-mono text-[var(--myraa-text-muted)] mt-0.5">
                            {apiKeyMeta.hasApiKey
                              ? `Active: ${apiKeyMeta.masked || "Configured"} (${apiKeyMeta.source || "server"})`
                              : !isLocalOrigin
                              ? "Configure GEMINI_API_KEY in Render Dashboard"
                              : "Enter your Google Gemini API key below"}
                          </div>
                        </div>
                      </div>
                      {apiKeyMeta.hasApiKey && isLocalOrigin && (
                        <button
                          type="button"
                          onClick={handleClearApiKey}
                          title="Remove API Key"
                          className="p-1.5 rounded-lg myraa-control text-[var(--myraa-text-muted)] hover:text-[var(--myraa-negative)] cursor-pointer"
                        >
                          <Trash2 size={14} strokeWidth={1.5} />
                        </button>
                      )}
                    </div>

                    {!isLocalOrigin ? (
                      <div className="p-3.5 rounded-xl border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs space-y-2">
                        <div className="text-[var(--myraa-accent)] font-medium flex items-center gap-1.5">
                          <Shield size={14} strokeWidth={1.5} />
                          <span>Server-side cloud key management</span>
                        </div>
                        <p className="text-[var(--myraa-text-secondary)] leading-relaxed">
                          In Cloud Companion mode, the Gemini API key is configured strictly on the server host to protect secret credentials from client exposure.
                        </p>
                        {(!apiKeyMeta.hasApiKey || apiKeyMeta.isPlaceholder) && (
                          <div className="p-2.5 rounded-lg bg-[var(--myraa-warning)]/10 border border-[var(--myraa-warning)]/25 text-xs text-[var(--myraa-warning)] space-y-1">
                            <div className="font-medium">Action required in Render Dashboard:</div>
                            <div>1. Open Render → Your Web Service (<span className="font-mono font-medium">myraa-ai-q0h3</span>).</div>
                            <div>2. Go to the <span className="font-medium">Environment</span> tab.</div>
                            <div>3. Set <span className="font-mono font-medium">GEMINI_API_KEY</span> to your Google Gemini API key.</div>
                            <div>4. Save changes to trigger redeployment.</div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        {/* Input form for local desktop Electron / development */}
                        <form onSubmit={handleSaveApiKey} className="space-y-2.5">
                          <div className="relative">
                            <input
                              id="gemini-api-key-input"
                              name="geminiApiKey"
                              autoComplete="new-password"
                              aria-label="Gemini API Key"
                              type={showApiKey ? "text" : "password"}
                              value={apiKeyInput}
                              onChange={(e) => setApiKeyInput(e.target.value)}
                              placeholder={apiKeyMeta.hasApiKey ? "Replace with new API or Auth key" : "Paste API key (AIza… or AQ.…)"}
                              className="w-full h-9 pl-3 pr-10 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs text-[var(--myraa-text-primary)] font-mono focus:outline-none focus:border-[var(--myraa-accent)] transition-colors duration-150"
                            />
                            <button
                              type="button"
                              onClick={() => setShowApiKey(!showApiKey)}
                              className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer"
                            >
                              {showApiKey ? <EyeOff size={15} strokeWidth={1.5} /> : <Eye size={15} strokeWidth={1.5} />}
                            </button>
                          </div>

                          {keyStatusMsg && (
                            <div
                              className={`p-2.5 rounded-lg border text-xs leading-relaxed ${
                                keyStatusMsg.type === "success"
                                  ? "border-[var(--myraa-positive)]/30 bg-[var(--myraa-positive)]/10 text-[var(--myraa-positive)]"
                                  : "border-[var(--myraa-negative)]/30 bg-[var(--myraa-negative)]/10 text-[var(--myraa-negative)]"
                              }`}
                            >
                              {keyStatusMsg.text}
                            </div>
                          )}

                          <button
                            type="submit"
                            disabled={savingKey || !apiKeyInput.trim()}
                            className="w-full h-9 rounded-lg bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] text-xs font-medium hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity duration-150 flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            {savingKey ? (
                              <>
                                <Loader2 size={14} strokeWidth={1.5} className="animate-spin" />
                                <span>Validating with Google</span>
                              </>
                            ) : (
                              <>
                                <KeyRound size={14} strokeWidth={1.5} />
                                <span>Save &amp; activate key</span>
                              </>
                            )}
                          </button>
                        </form>

                        <p className="text-xs text-[var(--myraa-text-muted)] leading-relaxed">
                          Supports Google Gemini API keys (<span className="font-mono text-[var(--myraa-accent)]">AIza...</span>) and AI Studio Auth keys (<span className="font-mono text-[var(--myraa-accent)]">AQ....</span>). Stored locally.
                        </p>
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* ---------------- 2. VOICE ---------------- */}
              {activeTab === "voice" && (
                <div className="space-y-4">
                  <div className="text-xs font-medium text-[var(--myraa-text-muted)] flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Globe size={14} strokeWidth={1.5} />
                      <span>Language &amp; voice engine</span>
                    </div>
                    <span className="text-xs font-mono text-[var(--myraa-accent)] tabular-nums">10 languages</span>
                  </div>

                  {/* Language Selection Card */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3">
                    <div className="space-y-1.5">
                      <label htmlFor="language-select" className="block text-xs font-medium text-[var(--myraa-text-primary)]">
                        Conversation language
                      </label>
                      <select
                        id="language-select"
                        name="languagePreference"
                        aria-label="Conversation Language"
                        value={settings.languagePreference || "auto"}
                        onChange={(e) => {
                          const lang = e.target.value as SupportedLanguageSetting;
                          onChange({ languagePreference: lang });
                          void fetch("/api/voice/language", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ language: lang }),
                          }).catch(() => {});
                        }}
                        className="w-full h-9 px-3 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs text-[var(--myraa-text-primary)] font-sans focus:outline-none focus:border-[var(--myraa-accent)] transition-colors duration-150 cursor-pointer"
                      >
                        <option value="auto">Auto detect (Real-time)</option>
                        <option value="hindi">Hindi (हिन्दी)</option>
                        <option value="english">English</option>
                        <option value="hinglish">Hinglish (Hindi + English)</option>
                        <option value="bengali">Bengali (বাংলা)</option>
                        <option value="bhojpuri">Bhojpuri (भोजपुरी)</option>
                        <option value="maithili">Maithili (मैथिली)</option>
                        <option value="japanese">Japanese (日本語)</option>
                        <option value="tamil">Tamil (தமிழ்)</option>
                        <option value="telugu">Telugu (తెలుగు)</option>
                        <option value="russian">Russian (Русский)</option>
                      </select>
                      <div className="text-xs text-[var(--myraa-text-muted)] flex items-center justify-between pt-1">
                        <span>
                          {settings.languagePreference === "auto" || !settings.languagePreference
                            ? "Auto-detects spoken language"
                            : `Locked to ${settings.languagePreference}`}
                        </span>
                        <span className="text-[var(--myraa-accent)] font-medium">
                          {settings.languagePreference === "bhojpuri" || settings.languagePreference === "maithili"
                            ? "Dialectal prosody active"
                            : "Native voice active"}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Wake Word & Hardware Card */}
                  <div className="text-xs font-medium text-[var(--myraa-text-muted)] flex items-center gap-1.5 pt-1">
                    <Mic size={14} strokeWidth={1.5} />
                    <span>Wake word &amp; microphone</span>
                  </div>

                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3.5">
                    <ToggleRow
                      label="Wake word detection"
                      description="Listen continuously for the hands-free activation phrase"
                      checked={settings.wakeWordEnabled}
                      onChange={(v) => onChange({ wakeWordEnabled: v })}
                    />

                    <div className="space-y-1.5 pt-1">
                      <label htmlFor="wake-phrase-input" className="block text-xs font-medium text-[var(--myraa-text-primary)]">
                        Wake phrase
                      </label>
                      <input
                        id="wake-phrase-input"
                        name="wakePhrase"
                        type="text"
                        value={settings.wakePhrase}
                        onChange={(e) => onChange({ wakePhrase: e.target.value })}
                        placeholder="hey myraa"
                        className="w-full h-9 px-3 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs text-[var(--myraa-text-primary)] font-mono focus:outline-none focus:border-[var(--myraa-accent)] transition-colors duration-150"
                      />
                      <span className="text-xs text-[var(--myraa-text-muted)]">
                        Say this phrase to activate voice input
                      </span>
                    </div>

                    <div className="space-y-1.5 pt-1">
                      <label htmlFor="mic-device-select" className="block text-xs font-medium text-[var(--myraa-text-primary)]">
                        Microphone input device
                      </label>
                      <select
                        id="mic-device-select"
                        name="micDeviceId"
                        value={settings.micDeviceId}
                        onChange={(e) => onChange({ micDeviceId: e.target.value })}
                        className="w-full h-9 px-3 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs text-[var(--myraa-text-primary)] focus:outline-none focus:border-[var(--myraa-accent)] transition-colors duration-150 cursor-pointer"
                      >
                        <option value="">System default</option>
                        {mics.map((m, i) => (
                          <option key={m.deviceId || i} value={m.deviceId}>
                            {m.label || `Microphone ${i + 1}`}
                          </option>
                        ))}
                      </select>
                      <span className="text-xs text-[var(--myraa-text-muted)]">
                        {mics.length === 0
                          ? "Grant microphone permission to list devices"
                          : `${mics.length} audio input device(s) detected`}
                      </span>
                    </div>

                    <div className="space-y-1.5 pt-1">
                      <div className="flex items-center justify-between">
                        <label htmlFor="sensitivity-slider" className="block text-xs font-medium text-[var(--myraa-text-primary)]">
                          Wake sensitivity
                        </label>
                        <span className="text-xs font-mono text-[var(--myraa-accent)] font-medium tabular-nums">
                          {settings.sensitivity}%
                        </span>
                      </div>
                      <input
                        id="sensitivity-slider"
                        name="sensitivity"
                        type="range"
                        min={0}
                        max={100}
                        value={settings.sensitivity}
                        onChange={(e) => onChange({ sensitivity: Number(e.target.value) })}
                        className="w-full accent-[#0369A1] dark:accent-[#38BDF8] cursor-pointer"
                      />
                      <span className="text-xs text-[var(--myraa-text-muted)]">
                        Higher sensitivity increases match rate and re-arms faster
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {/* ---------------- 2. PERSONALITY STUDIO ---------------- */}
              {activeTab === "personality" && (
                <PersonalityStudio
                  ensureOperatorAccessToken={ensureOperatorAccessToken}
                  onLanguageSync={(lang) =>
                    onChange({ languagePreference: lang as SupportedLanguageSetting })
                  }
                  onPersonaSaved={onPersonaSaved}
                />
              )}

              {/* ---------------- 3. SYSTEM ---------------- */}
              {activeTab === "system" && (
                <div className="space-y-4">
                  <div className="text-xs font-medium text-[var(--myraa-text-muted)] flex items-center gap-1.5">
                    <Cpu size={14} strokeWidth={1.5} />
                    <span>Desktop control agent</span>
                  </div>

                  {/* Agent Health Card */}
                  <div
                    className={`p-4 rounded-2xl border flex items-center gap-3.5 ${
                      agentHealth.online
                        ? "border-[var(--myraa-positive)]/25 bg-[var(--myraa-positive)]/10"
                        : "border-[var(--myraa-negative)]/25 bg-[var(--myraa-negative)]/10"
                    }`}
                  >
                    <div
                      className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                        agentHealth.online ? "bg-[var(--myraa-positive)]" : "bg-[var(--myraa-negative)]"
                      }`}
                    />
                    <div className="flex-1">
                      <div className="text-xs font-medium text-[var(--myraa-text-primary)]">
                        {agentHealth.online ? "Desktop agent online" : "Desktop agent offline"}
                      </div>
                      <div className="text-xs font-mono text-[var(--myraa-text-muted)] mt-0.5 tabular-nums">
                        {agentHealth.online
                          ? `${agentHealth.toolCount ?? 0} native OS tools registered`
                          : "FastAPI agent service on port 8765"}
                      </div>
                    </div>
                    <Cpu size={18} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                  </div>

                  {/* Capabilities Card */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3">
                    <div className="flex items-center gap-2 text-xs font-medium text-[var(--myraa-text-primary)]">
                      <Volume2 size={14} strokeWidth={1.5} className="text-[var(--myraa-accent)]" /> Native system capabilities
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-xs text-[var(--myraa-text-secondary)]">
                      {[
                        "App control",
                        "Browser execution",
                        "Volume & audio",
                        "Brightness",
                        "Power controls",
                        "File operations",
                        "Screenshot perception",
                        "Clipboard sync",
                      ].map((cap) => (
                        <div key={cap} className="flex items-center gap-1.5">
                          <Check size={13} strokeWidth={1.5} className="text-[var(--myraa-positive)] shrink-0" />
                          <span>{cap}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* ---------------- 4. SECURITY ---------------- */}
              {activeTab === "security" && (
                <div className="space-y-4">
                  <div className="text-xs font-medium text-[var(--myraa-text-muted)] flex items-center gap-1.5">
                    <ShieldCheck size={14} strokeWidth={1.5} />
                    <span>Zero-trust security &amp; guardrails</span>
                  </div>

                  {/* System Status Card */}
                  <div className="p-4 rounded-2xl border border-[var(--myraa-positive)]/25 bg-[var(--myraa-positive)]/10 space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <ShieldCheck size={16} strokeWidth={1.5} className="text-[var(--myraa-positive)]" />
                        <span className="text-xs font-medium text-[var(--myraa-text-primary)]">
                          Zero-trust policy core
                        </span>
                      </div>
                      <span className="text-xs font-mono text-[var(--myraa-positive)] font-medium">
                        Active
                      </span>
                    </div>
                    <p className="text-xs text-[var(--myraa-text-secondary)] leading-relaxed">
                      Every tool invocation, desktop agent task, and memory query is evaluated against safety policies and confirmation tiers.
                    </p>
                  </div>

                  {/* Desktop Control Passcode Card */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Lock size={14} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                        <span className="text-xs font-medium text-[var(--myraa-text-primary)]">
                          Desktop control passcode
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-xs font-mono">
                        <span
                          className={
                            desktopGateStatus?.isConfigured
                              ? "text-[var(--myraa-positive)] font-medium"
                              : "text-[var(--myraa-warning)] font-medium"
                          }
                        >
                          {desktopGateStatus?.isConfigured ? "Configured" : "Not set"}
                        </span>
                        {desktopGateStatus?.isConfigured && (
                          <span
                            className={
                              desktopGateStatus.unlocked
                                ? "text-[var(--myraa-accent)] font-medium"
                                : "text-[var(--myraa-text-muted)]"
                            }
                          >
                            · {desktopGateStatus.unlocked ? "Unlocked" : "Locked"}
                          </span>
                        )}
                      </div>
                    </div>

                    <p className="text-xs text-[var(--myraa-text-secondary)] leading-relaxed">
                      {desktopGateStatus?.isConfigured
                        ? "Naya desktop control passcode set ya update karein. Aap MYRAA se bolkar ('naya desktop code set karo') bhi code set kar sakte hain."
                        : "Abhi koi desktop control passcode set nahi hai. Niche apna naya code set karein (ya MYRAA se bolein: 'naya desktop code set karo')."}
                    </p>

                    {isLocalOrigin ? (
                      <div className="space-y-3">
                        {desktopGateStatus?.isConfigured && !desktopGateStatus?.unlocked && (
                          <form onSubmit={handleVerifyDesktopPasscode} data-testid="desktop-unlock-form" className="space-y-2 pb-2.5 border-b border-[var(--myraa-border-subtle)]">
                            <div className="text-xs text-[var(--myraa-text-muted)]">
                              Secure unlock (fallback when voice is uncertain)
                            </div>
                            <div className="flex items-center gap-2">
                              <div className="relative flex-1">
                                <input
                                  type={showDesktopUnlockPasscode ? "text" : "password"}
                                  value={desktopUnlockInput}
                                  onChange={(e) => setDesktopUnlockInput(e.target.value)}
                                  placeholder="Enter existing desktop passcode"
                                  data-testid="desktop-unlock-input"
                                  className="w-full h-9 pr-9 pl-3 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs text-[var(--myraa-text-primary)] font-mono focus:outline-none focus:border-[var(--myraa-positive)]"
                                />
                                <button
                                  type="button"
                                  onClick={() => setShowDesktopUnlockPasscode(!showDesktopUnlockPasscode)}
                                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
                                  title={showDesktopUnlockPasscode ? "Hide passcode" : "Show passcode"}
                                >
                                  {showDesktopUnlockPasscode ? <EyeOff size={14} strokeWidth={1.5} /> : <Eye size={14} strokeWidth={1.5} />}
                                </button>
                              </div>
                              <button
                                type="submit"
                                disabled={!desktopUnlockInput.trim() || verifyingDesktopPasscode}
                                data-testid="verify-desktop-passcode-btn"
                                className="h-9 px-3.5 rounded-lg bg-[var(--myraa-positive)] hover:opacity-90 disabled:opacity-50 text-white text-xs font-medium transition-opacity duration-150 cursor-pointer flex items-center gap-1.5 shrink-0"
                              >
                                {verifyingDesktopPasscode ? (
                                  <Loader2 size={14} strokeWidth={1.5} className="animate-spin" />
                                ) : (
                                  <Lock size={14} strokeWidth={1.5} />
                                )}
                                <span>Unlock</span>
                              </button>
                            </div>
                          </form>
                        )}
                      <form onSubmit={handleSaveDesktopPasscode} className="space-y-2.5">
                        <div className="flex items-center gap-2">
                          <div className="relative flex-1">
                            <input
                              type={showDesktopPasscode ? "text" : "password"}
                              value={desktopPasscodeInput}
                              onChange={(e) => setDesktopPasscodeInput(e.target.value)}
                              placeholder={
                                desktopGateStatus?.isConfigured
                                  ? "Enter new desktop passcode"
                                  : "Set your desktop passcode"
                              }
                              data-testid="desktop-passcode-input"
                              className="w-full h-9 pr-9 pl-3 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs text-[var(--myraa-text-primary)] font-mono focus:outline-none focus:border-[var(--myraa-accent)]"
                            />
                            <button
                              type="button"
                              onClick={() => setShowDesktopPasscode(!showDesktopPasscode)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
                              title={showDesktopPasscode ? "Hide passcode" : "Show passcode"}
                            >
                              {showDesktopPasscode ? <EyeOff size={14} strokeWidth={1.5} /> : <Eye size={14} strokeWidth={1.5} />}
                            </button>
                          </div>
                          <button
                            type="submit"
                            disabled={!desktopPasscodeInput.trim() || savingDesktopPasscode}
                            data-testid="save-desktop-passcode-btn"
                            className="h-9 px-3.5 rounded-lg bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] hover:opacity-90 disabled:opacity-50 text-xs font-medium transition-opacity duration-150 cursor-pointer flex items-center gap-1.5 shrink-0"
                          >
                            {savingDesktopPasscode ? (
                              <Loader2 size={14} strokeWidth={1.5} className="animate-spin" />
                            ) : (
                              <KeyRound size={14} strokeWidth={1.5} />
                            )}
                            <span>{desktopGateStatus?.isConfigured ? "Update code" : "Set code"}</span>
                          </button>
                        </div>

                        {desktopGateStatus?.unlocked && (
                          <div className="flex justify-end">
                            <button
                              type="button"
                              onClick={handleLockDesktopGate}
                              className="text-xs text-[var(--myraa-warning)] hover:underline cursor-pointer"
                            >
                              Lock desktop control now
                            </button>
                          </div>
                        )}

                        {desktopPasscodeMsg && (
                          <div
                            className={`text-xs px-3 py-2 rounded-lg border ${
                              desktopPasscodeMsg.type === "success"
                                ? "border-[var(--myraa-positive)]/30 bg-[var(--myraa-positive)]/10 text-[var(--myraa-positive)]"
                                : "border-[var(--myraa-negative)]/30 bg-[var(--myraa-negative)]/10 text-[var(--myraa-negative)]"
                            }`}
                          >
                            {desktopPasscodeMsg.text}
                          </div>
                        )}
                      </form>
                      </div>
                    ) : (
                      <div className="text-xs text-[var(--myraa-warning)] bg-[var(--myraa-warning)]/10 border border-[var(--myraa-warning)]/25 rounded-lg px-3 py-2">
                        Desktop passcode can only be changed directly on the local desktop host.
                      </div>
                    )}
                  </div>

                  {/* Authorized Folders & Files (Persistent Location Grants) */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3" data-testid="location-grants-card">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Shield size={14} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                        <span className="text-xs font-medium text-[var(--myraa-text-primary)]">
                          Authorized folders &amp; files
                        </span>
                      </div>
                      <span className="text-xs font-mono text-[var(--myraa-accent)] tabular-nums">
                        {locationGrants.length} granted
                      </span>
                    </div>
                    <p className="text-xs text-[var(--myraa-text-secondary)] leading-relaxed">
                      Grant persistent read/open/browse access to specific external folders or files. Write and delete actions still require confirmation.
                    </p>

                    {isLocalOrigin ? (
                      <div className="space-y-2.5">
                        <form onSubmit={handleAddLocationGrant} className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                          <select
                            value={grantTypeInput}
                            onChange={(e) => setGrantTypeInput(e.target.value === "file" ? "file" : "folder")}
                            data-testid="location-grant-type-select"
                            className="h-9 px-2.5 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs text-[var(--myraa-text-primary)]"
                          >
                            <option value="folder">Folder</option>
                            <option value="file">File</option>
                          </select>
                          <input
                            type="text"
                            value={grantPathInput}
                            onChange={(e) => setGrantPathInput(e.target.value)}
                            placeholder="D:\MYRAA_SANDBOX"
                            data-testid="location-grant-path-input"
                            className="flex-1 h-9 px-3 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)] text-xs font-mono text-[var(--myraa-text-primary)] focus:outline-none focus:border-[var(--myraa-accent)]"
                          />
                          <button
                            type="submit"
                            disabled={!grantPathInput.trim() || savingGrant}
                            data-testid="add-location-grant-btn"
                            className="h-9 px-3.5 rounded-lg bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] hover:opacity-90 disabled:opacity-50 text-xs font-medium transition-opacity duration-150 cursor-pointer shrink-0"
                          >
                            {savingGrant ? "Saving" : "Authorize"}
                          </button>
                        </form>

                        {grantMsg && (
                          <div
                            className={`text-xs px-3 py-2 rounded-lg border ${
                              grantMsg.type === "success"
                                ? "border-[var(--myraa-positive)]/30 bg-[var(--myraa-positive)]/10 text-[var(--myraa-positive)]"
                                : "border-[var(--myraa-negative)]/30 bg-[var(--myraa-negative)]/10 text-[var(--myraa-negative)]"
                            }`}
                          >
                            {grantMsg.text}
                          </div>
                        )}

                        {locationGrants.length === 0 ? (
                          <div className="text-xs text-[var(--myraa-text-muted)] py-1">
                            No external folder or file grants saved yet.
                          </div>
                        ) : (
                          <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                            {locationGrants.map((g) => (
                              <div
                                key={g.id}
                                data-testid={`location-grant-row-${g.id}`}
                                className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface)]"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 text-xs font-mono">
                                    <span className="px-1.5 py-0.5 rounded bg-[var(--myraa-accent-soft)] text-[var(--myraa-accent)]">
                                      {g.type}
                                    </span>
                                    <span className="px-1.5 py-0.5 rounded bg-[var(--myraa-positive)]/10 text-[var(--myraa-positive)]">
                                      read
                                    </span>
                                  </div>
                                  <div className="text-xs font-mono text-[var(--myraa-text-primary)] truncate mt-1" title={g.canonicalPath}>
                                    {g.canonicalPath}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleRevokeLocationGrant(g.id)}
                                  data-testid={`revoke-location-grant-${g.id}`}
                                  className="h-7 px-2.5 rounded-md myraa-control text-[var(--myraa-negative)] text-xs font-medium cursor-pointer shrink-0 flex items-center gap-1"
                                >
                                  <Trash2 size={13} strokeWidth={1.5} />
                                  <span>Revoke</span>
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="text-xs text-[var(--myraa-warning)] bg-[var(--myraa-warning)]/10 border border-[var(--myraa-warning)]/25 rounded-lg px-3 py-2">
                        Location grants can only be managed on the local desktop host.
                      </div>
                    )}
                  </div>

                  {/* Active Defense Tiers */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-2.5">
                    <div className="text-xs font-medium text-[var(--myraa-text-primary)]">
                      Active defense tiers
                    </div>
                    <div className="space-y-2 text-xs">
                      {[
                        ["Policy engine", "Enforced"],
                        ["Risk evaluator", "3-tier guard"],
                        ["Tool firewall", "129 tools protected"],
                        ["Data loss prevention", "Token redaction on"],
                        ["Audit trail", "Cryptographic log"],
                      ].map(([label, val]) => (
                        <div key={label} className="flex items-center justify-between">
                          <span className="text-[var(--myraa-text-secondary)]">{label}</span>
                          <span className="font-mono text-[var(--myraa-positive)] font-medium">{val}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Toggles */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3">
                    <ToggleRow
                      label="Strict tool confirmation"
                      description="Require confirmation prompt before executing high-risk file edits or system commands"
                      checked={true}
                      onChange={() => {}}
                    />

                    <ToggleRow
                      label="Automatic secret masking"
                      description="Redact API keys, tokens, and credentials from terminal and screen context"
                      checked={true}
                      onChange={() => {}}
                    />
                  </div>

                  {/* Emergency Stop Safe Halt */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 border-[var(--myraa-negative)]/25 flex items-center justify-between">
                    <div>
                      <div className="text-xs font-medium text-[var(--myraa-text-primary)]">Emergency safe halt</div>
                      <div className="text-xs text-[var(--myraa-text-muted)]">Pause all active background agents immediately</div>
                    </div>
                    <button
                      onClick={async () => {
                        if (confirm("Trigger Emergency Stop? All active background tasks and agents will halt immediately.")) {
                          try {
                            const token = await ensureOperatorAccessToken();
                            const headers: Record<string, string> = { "Content-Type": "application/json" };
                            if (token) headers.Authorization = `Bearer ${token}`;
                            await fetch("/api/remote/emergency-stop", {
                              method: "POST",
                              credentials: "same-origin",
                              headers,
                              body: JSON.stringify({ reason: "Manual Emergency Halt via Settings" }),
                            });
                            alert("Emergency Stop activated.");
                          } catch {}
                        }
                      }}
                      className="h-8 px-3.5 rounded-lg myraa-control text-[var(--myraa-negative)] text-xs font-medium cursor-pointer"
                    >
                      Safe halt
                    </button>
                  </div>
                </div>
              )}

              {/* ---------------- 5. MEMORY ---------------- */}
              {activeTab === "memory" && (
                <div className="space-y-4">
                  <div className="text-xs font-medium text-[var(--myraa-text-muted)] flex items-center gap-1.5">
                    <Brain size={14} strokeWidth={1.5} />
                    <span>Persistent recollections</span>
                  </div>

                  {/* Memory Subsystem Card */}
                  <div className="p-4 rounded-2xl border border-[var(--myraa-border-hover)] bg-[var(--myraa-accent-soft)] space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Brain size={16} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                        <span className="text-xs font-medium text-[var(--myraa-text-primary)]">
                          Knowledge core
                        </span>
                      </div>
                      <span className="text-xs font-mono text-[var(--myraa-accent)] font-medium tabular-nums">
                        {memories ? `${memories.length} stored` : "Online"}
                      </span>
                    </div>
                    <p className="text-xs text-[var(--myraa-text-secondary)] leading-relaxed">
                      MYRAA preserves long-term project context, developer preferences, and conversational insights across sessions.
                    </p>
                  </div>

                  {/* Architecture Details */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-2.5">
                    <div className="text-xs font-medium text-[var(--myraa-text-primary)]">
                      Memory subsystems
                    </div>
                    <div className="space-y-2 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--myraa-text-secondary)]">Episodic memory</span>
                        <span className="font-mono text-[var(--myraa-positive)] font-medium">Active</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--myraa-text-secondary)]">Semantic knowledge</span>
                        <span className="font-mono text-[var(--myraa-positive)] font-medium">Connected</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--myraa-text-secondary)]">Workspace cache</span>
                        <span className="font-mono text-[var(--myraa-accent)] font-medium tabular-nums">12 sources</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--myraa-text-secondary)]">Device boundary</span>
                        <span className="font-mono text-[var(--myraa-text-primary)] font-medium">Isolated / encrypted</span>
                      </div>
                    </div>
                  </div>

                  {/* Toggles */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3">
                    <ToggleRow
                      label="Auto-learn preferences"
                      description="Extract key facts, coding patterns, and project habits with governance approval"
                      checked={true}
                      onChange={() => {}}
                    />

                    <ToggleRow
                      label="Strict local memory isolation"
                      description="Keep all memory storage strictly within this local Windows desktop"
                      checked={false}
                      onChange={() => {}}
                    />
                  </div>

                  {/* Actions */}
                  <div className="myraa-surface-subtle rounded-2xl p-4 flex flex-wrap items-center justify-between gap-2">
                    <button
                      onClick={() => {
                        onClose();
                        onOpenMemoryDashboard?.();
                      }}
                      className="h-9 px-3.5 rounded-lg myraa-control text-[var(--myraa-accent)] text-xs font-medium cursor-pointer flex items-center gap-1.5"
                    >
                      <Database size={14} strokeWidth={1.5} />
                      <span>Open memory database</span>
                    </button>
                    <span className="text-[11px] font-mono text-[var(--myraa-text-muted)]">Memories, persona &amp; passcode AES-256-GCM · UI prefs local JSON</span>
                  </div>
                </div>
              )}

              {/* ---------------- 6. ABOUT ---------------- */}
              {activeTab === "about" && (
                <div className="space-y-4">
                  <div className="text-xs font-medium text-[var(--myraa-text-muted)] flex items-center gap-1.5">
                    <Info size={14} strokeWidth={1.5} />
                    <span>About MYRAA</span>
                  </div>

                  <div className="myraa-surface-subtle rounded-2xl p-4 space-y-3">
                    <div className="flex items-center gap-2">
                      <Info size={16} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                      <span className="text-sm font-display font-medium text-[var(--myraa-text-primary)]">MYRAA desktop assistant</span>
                    </div>
                    <div className="space-y-2 text-xs">
                      {[
                        ["Version", "v2.0.0"],
                        ["Engine", "Gemini Live"],
                        ["Desktop", "FastAPI Agent"],
                        ["Wake word", "Web Speech API"],
                        ["Developer", "Sandeep Mishra"],
                        ["Organization", "Mishtron Labs"],
                      ].map(([k, v]) => (
                        <div key={k} className="flex justify-between border-b border-[var(--myraa-border-subtle)] pb-1.5 last:border-b-0 last:pb-0">
                          <span className="text-[var(--myraa-text-secondary)]">{k}</span>
                          <span className="font-mono text-[var(--myraa-text-primary)] font-medium">{v}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="p-3.5 rounded-xl border border-[var(--myraa-warning)]/25 bg-[var(--myraa-warning)]/10 flex items-start gap-2.5">
                    <AlertTriangle size={15} strokeWidth={1.5} className="text-[var(--myraa-warning)] shrink-0 mt-0.5" />
                    <span className="text-xs text-[var(--myraa-text-secondary)] leading-relaxed">
                      Keep this desktop application active for wake-word detection. Microphone permission is required for real-time voice activation.
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Footer status bar */}
            <div className="px-6 py-3 border-t border-[var(--myraa-border-subtle)] bg-[var(--myraa-surface)] flex items-center justify-between text-xs text-[var(--myraa-text-muted)]">
              <span>Preferences auto-save</span>
              <span className="font-mono text-[var(--myraa-accent)]">MYRAA v2</span>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
