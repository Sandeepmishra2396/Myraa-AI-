import React, { useState, useEffect, useRef, FormEvent } from "react";
import { MyraAudioSession, LiveState } from "./lib/audio";
import { MyraaCoreVisualizer, MyraaEmotion } from "./components/MyraaCoreVisualizer";
import { BrowserAgent } from "./components/BrowserAgent";
import { 
  Power, 
  Volume2, 
  Info, 
  Sparkles, 
  Globe, 
  Maximize2, 
  MessageSquareOff, 
  Compass, 
  CircleAlert,
  MicOff,
  Mic,
  X,
  Brain,
  Monitor,
  Play,
  Pause,
  Square,
  RefreshCw,
  Settings as SettingsIcon,
  PictureInPicture2,
  Eye,
  EyeOff,
  ShieldCheck,
  MessageSquare,
  Terminal,
  Send,
  ChevronRight,
  Check,
  Bot,
  MoreVertical,
  PanelRight,
  Sun,
  Moon,
  Layers,
  Folder,
  Code2,
  Target,
  AppWindow,
  Activity,
  Pencil,
  Clock,
  BarChart2,
  Link2,
  Cpu,
  Zap,
  History as HistoryIcon,
  Trash2,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { Memory, MemoryCategory } from "./lib/memoryTypes";
import { MemoryDashboard } from "./components/MemoryDashboard";
import {
  evaluateMemoryMutationResponse,
  type MemoryMutationOutcome,
} from "./components/memory/MemoryApprovalDashboard";
import { SettingsPanel } from "./components/SettingsPanel";
import { ChatInterface, ChatMessage, ChatAttachment } from "./components/ChatInterface";
import { ProjectsDashboard } from "./components/ProjectsDashboard";
import { ResearchWorkspace } from "./components/ResearchWorkspace";
import { AgentWorkspace } from "./components/AgentWorkspace";
import { VisionModal } from "./components/VisionModal";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { MyraaSettings, DEFAULT_SETTINGS, loadSettings, saveSettings } from "./lib/settingsStore";
import { MyraaWakeWordDetector } from "./lib/wakeWord";
import { CloudPairingModal, StoredRemoteSession, STORAGE_KEY } from "./components/remote/CloudPairingModal";
import { authenticatedRemoteFetch, getAccessTokenExpiryInfo, refreshRemoteSession } from "./lib/remoteAuth";
import { ProductionControlHubModal } from "./components/ux/ProductionUxPanels";
import { RuntimeStatusIndicator } from "./components/ux/RuntimeStatusIndicator";
import {
  DecisionConfirmationModal,
  DecisionConfirmationData,
  evaluateConfirmationActionSend,
  sanitizeConfirmationUiError,
} from "./components/DecisionConfirmationModal";
import {
  setAuthTokens,
  getAccessToken,
  getRefreshToken,
  getDeviceToken,
  clearAuthTokens,
  saveSessionMetadata,
  loadSessionMetadata,
  clearSessionMetadata,
  purgeUnsafeStorage,
} from "./lib/secureTokenStore";

function getStoredRemoteAuthHeaders(): Record<string, string> {
  const memToken = getAccessToken() || getDeviceToken();
  if (memToken) {
    return { Authorization: `Bearer ${memToken}` };
  }
  return {};
}

export default function App() {
  const [state, setState] = useState<LiveState>("disconnected");
  const [showControlHub, setShowControlHub] = useState<boolean>(false);
  const [showCloudPairing, setShowCloudPairing] = useState<boolean>(false);

  const isRemoteHost =
    typeof window !== "undefined" &&
    window.location.hostname !== "localhost" &&
    window.location.hostname !== "127.0.0.1" &&
    window.location.hostname !== "::1";

  // SEC-11: Load session metadata only; credentials remain strictly in memory
  const [remoteSession, setRemoteSession] = useState<StoredRemoteSession | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const meta = loadSessionMetadata();
      if (!meta || !meta.deviceId) return null;
      return {
        deviceId: meta.deviceId,
        deviceName: meta.deviceName || "Remote Device",
        role: (meta.role as any) || "standard",
        pairedAt: meta.pairedAt || Date.now(),
        token: getDeviceToken() || "",
        accessToken: getAccessToken() || undefined,
        refreshToken: getRefreshToken() || undefined,
      };
    } catch {
      return null;
    }
  });

  const [operatorToken, setOperatorToken] = useState<string>(() => {
    return getAccessToken() || "";
  });

  // Ensure valid desktop operator session or remote session
  useEffect(() => {
    // SEC-11: Proactively purge legacy tokens from persistent browser storage
    purgeUnsafeStorage();

    const initSession = async () => {
      if (isRemoteHost) {
        // On deployed/remote hosts, NEVER mint a desktop_local operator session (it clobbers
        // paired remote cookies and fails /remote-live auth with 401/1006). Instead, try to
        // restore the paired remote session from HttpOnly cookies if metadata exists.
        if (!remoteSession) return;
        const existingExpiry = getAccessTokenExpiryInfo(remoteSession);
        if (remoteSession.accessToken && !existingExpiry.isExpired) return;

        const refreshed = await refreshRemoteSession(
          remoteSession,
          (updated) => setRemoteSession(updated),
          { allowCookieFallback: true },
        );
        if (!refreshed.success && refreshed.authInvalid) {
          clearAuthTokens();
          clearSessionMetadata();
          setRemoteSession(null);
        }
        return;
      }

      const memToken = operatorToken || getAccessToken();
      if (memToken) {
        const expiry = getAccessTokenExpiryInfo(memToken);
        if (!expiry.isExpired) {
          if (!operatorToken) setOperatorToken(memToken);
          return;
        }
      }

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
            // SEC-11: Hold tokens in memory only
            setAuthTokens({
              accessToken: data.tokens.accessToken,
              refreshToken: data.tokens.refreshToken,
            });
            setOperatorToken(data.tokens.accessToken);
          }
        }
      } catch (err) {
        console.warn("Operator session auto-init deferred:", err);
      }
    };

    initSession();
  }, []);

  const getAuthHeaders = (): Record<string, string> => {
    const isLocalHost = typeof window !== "undefined" && (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1");
    const activeToken = operatorToken || getAccessToken();
    if (isLocalHost && activeToken) {
      return { Authorization: `Bearer ${activeToken}` };
    }
    if (remoteSession) {
      const expiry = getAccessTokenExpiryInfo(remoteSession);
      const token = (remoteSession.accessToken && !expiry.isExpired)
        ? remoteSession.accessToken
        : remoteSession.token || getDeviceToken();
      if (token) return { Authorization: `Bearer ${token}` };
    }
    if (activeToken) {
      const expiry = getAccessTokenExpiryInfo(activeToken);
      if (!expiry.isExpired) {
        return { Authorization: `Bearer ${activeToken}` };
      }
    }
    return getStoredRemoteAuthHeaders();
  };

  // Phase 8 Multimodal Vision & Suggestion States
  const [continuousScreenEnabled, setContinuousScreenEnabled] = useState<boolean>(false);
  const [continuousScreenPaused, setContinuousScreenPaused] = useState<boolean>(false);
  const [privacyShieldActive, setPrivacyShieldActive] = useState<boolean>(false);
  const [contextSuggestions, setContextSuggestions] = useState<Array<{
    id: string;
    title: string;
    description: string;
    category: string;
    confidence: number;
    isModifying: boolean;
  }>>([]);

  // Real-time Screen Sharing states
  const [isScreenSharing, setIsScreenSharing] = useState<boolean>(false);
  const [isScreenSharingPaused, setIsScreenSharingPaused] = useState<boolean>(false);
  const [screenVisionMode, setScreenVisionMode] = useState<boolean>(true);

  // References to preserve state across intervals
  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenIntervalRef = useRef<any>(null);

  const isPausedRef = useRef<boolean>(false);
  const screenVisionRef = useRef<boolean>(true);
  const stateRef = useRef<LiveState>("disconnected");

  // Sync state changes with refs to totally prevent stale closures in callbacks
  useEffect(() => {
    isPausedRef.current = isScreenSharingPaused;
  }, [isScreenSharingPaused]);

  useEffect(() => {
    screenVisionRef.current = screenVisionMode;
  }, [screenVisionMode]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Clean up streaming intervals on unmount
  useEffect(() => {
    return () => {
      if (screenIntervalRef.current) {
        clearInterval(screenIntervalRef.current);
      }
    };
  }, []);

  // Multimodal status polling & sync (Phase 8)
  useEffect(() => {
    let timer: any;
    const fetchMultimodalStatus = async () => {
      if (isRemoteHost && (!remoteSession || (!remoteSession.accessToken && !remoteSession.token))) {
        return;
      }
      const doFetch = async (url: string): Promise<Response> => {
        if (isRemoteHost && remoteSession) {
          const { response } = await authenticatedRemoteFetch(url, {}, remoteSession, setRemoteSession);
          return response;
        }
        return fetch(url, { headers: getAuthHeaders() });
      };
      try {
        const res = await doFetch("/api/multimodal/screen/continuous/status");
        if (res.ok) {
          const data = await res.json();
          setContinuousScreenEnabled(!!data.enabled);
          setContinuousScreenPaused(!!data.isPaused);
          setPrivacyShieldActive(!!data.privacyShieldActive);
        }
      } catch {}
      try {
        const sugRes = await doFetch("/api/multimodal/suggestions?limit=3");
        if (sugRes.ok) {
          const sugData = await sugRes.json();
          if (sugData.suggestions) {
            setContextSuggestions(sugData.suggestions);
          }
        }
      } catch {}
    };

    fetchMultimodalStatus();
    timer = setInterval(fetchMultimodalStatus, 8000);
    return () => clearInterval(timer);
  }, [remoteSession, isRemoteHost]);

  const handleToggleContinuousScreen = async () => {
    try {
      const action = continuousScreenEnabled ? "stop" : "start";
      const authHeaders = getAuthHeaders();
      const res = await fetch("/api/multimodal/screen/continuous", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ action }),
      });
      if (res.ok) {
        const data = await res.json();
        setContinuousScreenEnabled(!!data.enabled);
        setContinuousScreenPaused(!!data.isPaused);
      } else {
        const errJson = await res.json().catch(() => ({}));
        console.warn("[Screen/Vision] /api/multimodal/screen/continuous status:", res.status, errJson);
      }

      // Synchronize visual capture: if turning on Vision, ensure feed is streaming; if turning off, stop stream
      if (action === "start" && !isScreenSharing) {
        await startScreenSharing();
      } else if (action === "stop" && isScreenSharing) {
        stopScreenSharing();
      }
    } catch (e) {
      console.error("Failed to toggle continuous screen perception:", e);
    }
  };

  const handleApplySuggestion = async (sugId: string) => {
    try {
      const authHeaders = getAuthHeaders();
      const res = await fetch(`/api/multimodal/suggestions/${sugId}/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
      });
      const data = await res.json();
      if (data.checkpointRequired) {
        alert(data.message);
      } else if (data.success) {
        setContextSuggestions((prev) => prev.filter((s) => s.id !== sugId));
      }
    } catch (e) {
      console.error("Failed to apply suggestion:", e);
    }
  };

  const captureFrameAndSend = () => {
    const video = screenVideoRef.current;
    if (!video || isPausedRef.current || !screenVisionRef.current) {
      return;
    }

    if (stateRef.current === "disconnected") {
      return;
    }

    try {
      if (video.videoWidth === 0 || video.videoHeight === 0) return;

      if (!screenCanvasRef.current) {
        screenCanvasRef.current = document.createElement("canvas");
      }
      const canvas = screenCanvasRef.current;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // Restrict maximum resolution size to keep payload light for Gemini Live
      const maxDim = 960;
      let width = video.videoWidth;
      let height = video.videoHeight;

      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }

      canvas.width = width;
      canvas.height = height;

      ctx.drawImage(video, 0, 0, width, height);

      // Highly compressed JPEG standard is optimized and preserves details perfectly
      const dataUrl = canvas.toDataURL("image/jpeg", 0.55);
      const base64 = dataUrl.split(",")[1];
      setLiveContext((prev) => ({ ...prev, lastScreenUpdateAt: Date.now() }));

      if (sessionRef.current && stateRef.current !== "disconnected") {
        sessionRef.current.sendVideoFrame(base64);
      }
    } catch (err) {
      console.error("[Screen Capture] Failed drawing frame to canvas:", err);
    }
  };

  const startScreenSharing = async () => {
    setErrorText(null);
    try {
      let stream: MediaStream;
      const isMobile = typeof navigator !== "undefined" && /android|iphone|ipad|mobile/i.test(navigator.userAgent);

      if (isMobile || !navigator.mediaDevices?.getDisplayMedia) {
        // Mobile or unsupported display capture: use device camera
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: "environment" },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          });
        }
      } else {
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: {
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 5 },
            },
            audio: false,
          });
        } catch (displayErr: any) {
          // If screen capture was rejected or unavailable, try camera fallback
          if (
            displayErr?.name === "NotAllowedError" ||
            displayErr?.name === "NotFoundError" ||
            !navigator.mediaDevices?.getDisplayMedia
          ) {
            console.log("[Screen/Vision] Screen share denied or unavailable. Falling back to camera stream...");
            stream = await navigator.mediaDevices.getUserMedia({
              video: {
                facingMode: { ideal: "environment" },
                width: { ideal: 1280 },
                height: { ideal: 720 },
              },
              audio: false,
            });
          } else {
            throw displayErr;
          }
        }
      }

      screenStreamRef.current = stream;

      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      video.play().catch(e => console.error("Video play warning:", e));
      screenVideoRef.current = video;

      setIsScreenSharing(true);
      setIsScreenSharingPaused(false);
      setContinuousScreenEnabled(true);

      // Stop handling when native stop sharing bar button ends
      stream.getVideoTracks()[0].onended = () => {
        stopScreenSharing();
      };

      // Set up frame capture interval (one frame every 2 seconds is highly robust, preventing overload)
      if (screenIntervalRef.current) {
        clearInterval(screenIntervalRef.current);
      }
      screenIntervalRef.current = setInterval(() => {
        captureFrameAndSend();
      }, 2000);

      // Promptly capture first frame immediately
      setTimeout(() => {
        captureFrameAndSend();
      }, 500);

    } catch (e: any) {
      console.error("Screen/Vision permission declined or missing API:", e);
      if (e.name !== "NotAllowedError") {
        setErrorText(`Could not start Vision feed: ${e.message || e}`);
      }
    }
  };

  const stopScreenSharing = () => {
    if (screenIntervalRef.current) {
      clearInterval(screenIntervalRef.current);
      screenIntervalRef.current = null;
    }

    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (e) {}
      });
      screenStreamRef.current = null;
    }

    if (screenVideoRef.current) {
      screenVideoRef.current.pause();
      screenVideoRef.current = null;
    }

    setIsScreenSharing(false);
    setIsScreenSharingPaused(false);
    setContinuousScreenEnabled(false);
  };

  const pauseScreenSharing = () => {
    setIsScreenSharingPaused(true);
  };

  const resumeScreenSharing = () => {
    setIsScreenSharingPaused(false);
    // Refresh first frame immediately
    setTimeout(() => {
      captureFrameAndSend();
    }, 100);
  };

  const switchScreenShare = async () => {
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (e) {}
      });
    }
    await startScreenSharing();
  };

  const [activeEmotion, setActiveEmotion] = useState<MyraaEmotion>("idle");
  const [themeColor, setThemeColor] = useState<string>("charcoal");
  const [userCaption, setUserCaption] = useState<string>("");
  const [characterState, setCharacterState] = useState<"idle" | "thinking" | "talking">("idle");

  // Unified Phase 3 canonical backend -> frontend avatar emotion mapper (no duplicate text heuristics)
  const ALLOWED_AVATAR_EMOTIONS = new Set<MyraaEmotion>([
    "idle",
    "happy",
    "excited",
    "curious",
    "thinking",
    "proud",
    "sad",
    "confused",
    "surprised",
    "embarrassed",
    "playful",
  ]);
  const BACKEND_TO_AVATAR_EMOTION: Record<string, MyraaEmotion> = {
    happy: "happy",
    excited: "excited",
    curious: "curious",
    humorous: "playful",
    playful: "playful",
    confused: "confused",
    frustrated: "confused",
    concerned: "confused",
    calm: "idle",
    neutral: "idle",
  };
  const [modelCaption, setModelCaption] = useState<string>("");
  const [showChat, setShowChat] = useState<boolean>(false);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([
    {
      id: "greeting",
      role: "model",
      content: "Hello! I am MYRAA, your personal AI voice companion. You can talk to me directly using your voice, or type prompts and share files right here. How can I assist you today?",
      timestamp: Date.now(),
    },
  ]);
  const [activeProjectorUrl, setActiveProjectorUrl] = useState<string | null>(null);
  const activeProjectorUrlRef = useRef<string | null>(null);
  useEffect(() => {
    activeProjectorUrlRef.current = activeProjectorUrl;
  }, [activeProjectorUrl]);
  const [showGuide, setShowGuide] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  // Reconnect status — shown as a soft indicator, not the alarming error banner.
  const [reconnectStatus, setReconnectStatus] = useState<string | null>(null);

  // Real-time personality & prosody voice state synchronized with backend
  const [voiceProsody, setVoiceProsody] = useState<{
    mode?: string;
    voicePreset?: string;
    rate?: number;
    pitch?: number;
    warmth?: string;
    locale?: string;
  } | null>(null);

  useEffect(() => {
    fetch("/api/voice/personality")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.ok && data?.voice) {
          setVoiceProsody({
            mode: data.voice.mode,
            voicePreset: data.voice.voicePreset,
            rate: data.voice.rateMultiplier,
            pitch: data.voice.pitchMultiplier,
            warmth: data.voice.warmth,
            locale: data.voice.locale,
          });
        }
      })
      .catch(() => {});
  }, []);

  // Real-time code change tracking for line-by-line visual feedback
  const [lastCodeChange, setLastCodeChange] = useState<{
    summary: string;
    filePath: string;
    linesChanged: number;
    previewSnippet?: string;
    timestamp: string;
  } | null>(null);

  // Myraa Autopilot system controller state
  const [browserTrigger, setBrowserTrigger] = useState<{
    type: string;
    args: any;
    id: string;
    callback: (res: any) => void;
  } | null>(null);

  // Myraa recollections database core state
  const [memories, setMemories] = useState<Memory[]>([]);
  const [showMemoryDashboard, setShowMemoryDashboard] = useState<boolean>(false);
  const [showProjectsDashboard, setShowProjectsDashboard] = useState<boolean>(false);
  const [showResearchWorkspace, setShowResearchWorkspace] = useState<boolean>(false);
  const [showAgentWorkspace, setShowAgentWorkspace] = useState<boolean>(false);
  const [showVisionModal, setShowVisionModal] = useState<boolean>(false);
  const [pendingConfirmation, setPendingConfirmation] = useState<DecisionConfirmationData | null>(null);
  const [confirmationError, setConfirmationError] = useState<string | null>(null);
  useEffect(() => {
    if (!pendingConfirmation) {
      setConfirmationError(null);
    }
  }, [pendingConfirmation]);

  // V2: Settings + wake word state
  const [settings, setSettings] = useState<MyraaSettings>(() => loadSettings());
  const [showSettings, setShowSettings] = useState<boolean>(false);
  const [settingsRequestedTab, setSettingsRequestedTab] = useState<"general" | "personality" | "voice" | "system" | "security" | "memory" | "about">("general");
  const [settingsSingleSection, setSettingsSingleSection] = useState<boolean>(false);
  const showSettingsRef = useRef<boolean>(false);
  useEffect(() => { showSettingsRef.current = showSettings; }, [showSettings]);

  // V2: Wake word detector instance (Web Speech API, lives for the app lifetime)
  const wakeDetectorRef = useRef<MyraaWakeWordDetector | null>(null);
  // Ref indirection so the wake-word callback always calls the latest connect
  // handler, regardless of where it's declared in the component body.
  const connectHandlerRef = useRef<() => void>(() => {});

  // Initialize wake detector once on mount.
  useEffect(() => {
    const det = new MyraaWakeWordDetector();
    wakeDetectorRef.current = det;
    return () => {
      det.stop();
    };
  }, []);

  // Start / stop wake word detection when the setting changes.
  useEffect(() => {
    const det = wakeDetectorRef.current;
    if (!det) return;
    if (settings.wakeWordEnabled && state === "disconnected" && !errorText) {
      det.start({
        phrase: settings.wakePhrase,
        sensitivity: settings.sensitivity,
        onTriggered: () => {
          // When wake word fires, stop detector and connect MYRAA.
          det.stop();
          connectHandlerRef.current();
        },
      });
    } else {
      det.stop();
    }
  }, [settings.wakeWordEnabled, settings.wakePhrase, settings.sensitivity, state, errorText]);

  // Handle settings changes: persist to localStorage + update state.
  const handleSettingsChange = (patch: Partial<MyraaSettings>) => {
    const next = saveSettings(patch);
    setSettings(next);
  };

  const handleUnpairDevice = async () => {
    if (remoteSession?.deviceId) {
      try {
        await fetch(`/api/remote/devices/${remoteSession.deviceId}`, {
          method: "DELETE",
          credentials: "same-origin",
          headers: {
            Authorization: `Bearer ${remoteSession.token || remoteSession.accessToken || getDeviceToken() || ""}`,
          },
        });
      } catch {
        /* best effort */
      }
    }
    clearAuthTokens();
    clearSessionMetadata();
    setRemoteSession(null);
    if (sessionRef.current) {
      sessionRef.current.disconnect();
      sessionRef.current.setToken("");
    }
  };

  const sessionRef = useRef<MyraAudioSession | null>(null);

  // Sync token to audio session whenever remoteSession changes
  useEffect(() => {
    if (sessionRef.current) {
      sessionRef.current.setToken(remoteSession?.accessToken || remoteSession?.token || "");
    }
  }, [remoteSession]);

  // Listen for real-time code change events
  useEffect(() => {
    let dismissTimer: any = null;
    const handleCodeChange = (e: any) => {
      const detail = e.detail;
      if (detail) {
        setLastCodeChange({
          summary: detail.summary || `Modified ${detail.filePath}`,
          filePath: detail.filePath || "",
          linesChanged: detail.linesChanged || 0,
          previewSnippet: detail.previewSnippet,
          timestamp: detail.timestamp || new Date().toISOString(),
        });
        if (dismissTimer) clearTimeout(dismissTimer);
        dismissTimer = setTimeout(() => {
          setLastCodeChange(null);
        }, 8000);
      }
    };
    window.addEventListener("myraa:code_change", handleCodeChange);
    return () => {
      window.removeEventListener("myraa:code_change", handleCodeChange);
      if (dismissTimer) clearTimeout(dismissTimer);
    };
  }, []);

  // Synchronize remoteSession role with live server authoritative state (GET /api/remote/session)
  useEffect(() => {
    if (!remoteSession?.token && !remoteSession?.accessToken) return;
    let cancelled = false;

    authenticatedRemoteFetch(
      "/api/remote/session",
      { method: "GET" },
      remoteSession,
      (updated) => setRemoteSession(updated),
    )
      .then(async ({ response: res }) => {
        if (res.ok && !cancelled) {
          const data = await res.json();
          const fetchedRole = data.device?.role || data.role;
          if (fetchedRole && fetchedRole !== remoteSession.role) {
            const updated: StoredRemoteSession = { ...remoteSession, role: fetchedRole };
            setRemoteSession(updated);
            try {
              saveSessionMetadata(updated);
            } catch {}
          }
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [remoteSession?.token, remoteSession?.accessToken]);

  // Fetch initial recollections from backend database
  useEffect(() => {
    let cancelled = false;
    const loadMemories = async () => {
      const hasToken = Boolean(
        remoteSession?.accessToken || remoteSession?.token || operatorToken || getAccessToken(),
      );
      if (!hasToken) return;
      try {
        const res = await fetch("/api/memories", {
          credentials: "same-origin",
          headers: getAuthHeaders(),
        });
        if (res.ok && !cancelled) {
          const data = await res.json();
          if (Array.isArray(data)) {
            setMemories(data);
          }
        } else if (res.status === 401 && !cancelled) {
          if (isRemoteHost) {
            if (remoteSession) {
              const refreshed = await refreshRemoteSession(
                remoteSession,
                (updated) => { if (!cancelled) setRemoteSession(updated); },
                { allowCookieFallback: true },
              );
              if (refreshed.success && refreshed.session?.accessToken && !cancelled) {
                const retryRes = await fetch("/api/memories", {
                  credentials: "same-origin",
                  headers: { Authorization: `Bearer ${refreshed.session.accessToken}` },
                });
                if (retryRes.ok && !cancelled) {
                  const retryData = await retryRes.json();
                  if (Array.isArray(retryData)) setMemories(retryData);
                }
              } else if (refreshed.authInvalid && !cancelled) {
                clearAuthTokens();
                clearSessionMetadata();
                setRemoteSession(null);
              }
            }
            return;
          }
          // If 401 occurs on localhost, auto-refresh operator session from backend
          try {
            clearAuthTokens();
            const sessRes = await fetch("/api/security/session", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                deviceId: "desktop_local",
                identityId: "local_operator",
                role: "standard",
              }),
            });
            if (sessRes.ok && !cancelled) {
              const sessData = await sessRes.json();
              if (sessData?.tokens?.accessToken) {
                // SEC-11: Hold refreshed tokens in memory only
                setAuthTokens({
                  accessToken: sessData.tokens.accessToken,
                  refreshToken: sessData.tokens.refreshToken,
                });
                setOperatorToken(sessData.tokens.accessToken);
                const retryRes = await fetch("/api/memories", {
                  credentials: "same-origin",
                  headers: { Authorization: `Bearer ${sessData.tokens.accessToken}` },
                });
                if (retryRes.ok && !cancelled) {
                  const retryData = await retryRes.json();
                  if (Array.isArray(retryData)) setMemories(retryData);
                }
              }
            }
          } catch {}
        }
      } catch (err) {
        console.error("Initial persistent recollections load failure:", err);
      }
    };
    loadMemories();
    return () => {
      cancelled = true;
    };
  }, [operatorToken, remoteSession?.accessToken]);

  const refreshMemories = async (): Promise<void> => {
    try {
      const refreshed = await fetch("/api/memories", {
        credentials: "same-origin",
        headers: getAuthHeaders(),
      });
      if (refreshed.ok) {
        const data = await refreshed.json();
        if (Array.isArray(data)) {
          setMemories(data);
        }
      }
    } catch (err) {
      console.error("Failed to refresh memories:", err);
    }
  };

  const handleAddManualMemory = async (category: MemoryCategory, text: string): Promise<MemoryMutationOutcome> => {
    try {
      const resp = await fetch("/api/memories", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ category, text }),
      });
      const data = await resp.json().catch(() => ({}));
      const outcome = evaluateMemoryMutationResponse(resp.status, data);
      if (outcome.isCommitted) {
        await refreshMemories();
      }
      return outcome;
    } catch (err: any) {
      console.error("Manual database recollect upload error:", err);
      return {
        outcome: "error",
        isCommitted: false,
        statusCode: 0,
        message: err?.message || "Failed to propose memory.",
      };
    }
  };

  const handleDeleteMemory = async (id: string): Promise<MemoryMutationOutcome> => {
    try {
      const resp = await fetch(`/api/memories/${id}`, {
        method: "DELETE",
        credentials: "same-origin",
        headers: getAuthHeaders(),
      });
      const data = await resp.json().catch(() => ({}));
      const outcome = evaluateMemoryMutationResponse(resp.status, data);
      // BM-AUD-06 fix: ONLY remove from state if actually committed (HTTP 200), NEVER on 202 pending_approval
      if (outcome.isCommitted) {
        setMemories((prev) => prev.filter((m) => m.id !== id));
        await refreshMemories();
      }
      return outcome;
    } catch (err: any) {
      console.error("Manual memory delete execution failed:", err);
      return {
        outcome: "error",
        isCommitted: false,
        statusCode: 0,
        message: err?.message || "Failed to propose memory deletion.",
      };
    }
  };

  const handleUpdateMemory = async (
    id: string,
    text: string,
    category?: MemoryCategory,
  ): Promise<MemoryMutationOutcome> => {
    try {
      const resp = await fetch(`/api/memories/${id}`, {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ text, category }),
      });
      const data = await resp.json().catch(() => ({}));
      const outcome = evaluateMemoryMutationResponse(resp.status, data);
      // BM-AUD-06 fix: NEVER optimistically mutate memory text/category on HTTP 202 pending_approval
      if (outcome.isCommitted) {
        await refreshMemories();
      }
      return outcome;
    } catch (err: any) {
      console.error("Manual memory update execution failed:", err);
      return {
        outcome: "error",
        isCommitted: false,
        statusCode: 0,
        message: err?.message || "Failed to propose memory update.",
      };
    }
  };

  // Initialize the audio session handlers once on mount
  useEffect(() => {
    sessionRef.current = new MyraAudioSession({
      token: remoteSession?.accessToken || remoteSession?.token,
      onSessionUpdate: (updated) => setRemoteSession(updated),
      onAuthInvalid: () => {
        clearAuthTokens();
        clearSessionMetadata();
        setRemoteSession(null);
        setReconnectStatus(null);
      },
      onStateChange: (newState) => {
        setState(newState);
        if (newState === "disconnected") {
          // Reset captions on disconnect
          setUserCaption("");
          setModelCaption("");
          setActiveEmotion("idle");
          setCharacterState("idle");
        } else if (newState === "listening") {
          // Return to receptive resting state
          setActiveEmotion("idle");
          setCharacterState("idle");
        } else if (newState === "speaking") {
          setCharacterState("talking");
        }
      },
      onTranscription: (role, text) => {
        if (role === "user") {
          setUserCaption(text);
          // Auto-clear the other caption when user starts talking
          setModelCaption("");
          setCharacterState("thinking");
          setChatMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === "user" && Date.now() - last.timestamp < 3500 && !last.attachments) {
              return [...prev.slice(0, -1), { ...last, content: text }];
            }
            return [
              ...prev,
              {
                id: `user-voice-${Date.now()}`,
                role: "user",
                content: text,
                timestamp: Date.now(),
                status: "sent",
              },
            ];
          });
        } else if (role === "model") {
          setModelCaption((prev) => prev + text);
          // Clear user caption when model replies
          setUserCaption("");
          setChatMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === "model" && last.status === "streaming") {
              return [...prev.slice(0, -1), { ...last, content: last.content + text }];
            }
            return [
              ...prev,
              {
                id: `model-voice-${Date.now()}`,
                role: "model",
                content: text,
                timestamp: Date.now(),
                status: "streaming",
              },
            ];
          });
        }
      },
      onProsodyChange: (prosody: any) => {
        if (prosody) {
          setVoiceProsody((prev) => ({
            mode: prosody.personalityMode ?? prev?.mode,
            voicePreset: prosody.voicePreset ?? prev?.voicePreset,
            rate: typeof prosody.rate === "number" ? prosody.rate : prev?.rate,
            pitch: typeof prosody.pitch === "number" ? prosody.pitch : prev?.pitch,
            warmth: prosody.warmth ?? prev?.warmth,
            locale: prosody.locale ?? prev?.locale,
          }));
        }
        if (prosody?.avatarEmotion && ALLOWED_AVATAR_EMOTIONS.has(prosody.avatarEmotion)) {
          setActiveEmotion(prosody.avatarEmotion);
          return;
        }
        const key = prosody?.moodCategory || prosody?.emotion;
        if (key && BACKEND_TO_AVATAR_EMOTION[key]) {
          setActiveEmotion(BACKEND_TO_AVATAR_EMOTION[key]);
        }
      },
      onVoicePersonalityUpdate: (update) => {
        setVoiceProsody((prev) => ({
          mode: update.mode ?? prev?.mode,
          voicePreset: update.voicePreset ?? prev?.voicePreset,
          rate: typeof update.rate === "number" ? update.rate : prev?.rate,
          pitch: typeof update.pitch === "number" ? update.pitch : prev?.pitch,
          warmth: update.warmth ?? prev?.warmth,
          locale: update.locale ?? prev?.locale,
        }));
      },
      onFinalTranscription: (_role, text, meta) => {
        setModelCaption(text);
        setUserCaption("");
        if (meta?.prosody) {
          setVoiceProsody((prev) => ({
            mode: meta.personalityMode ?? prev?.mode,
            voicePreset: meta.voicePreset ?? prev?.voicePreset,
            rate: typeof meta.prosody?.rate === "number" ? meta.prosody.rate : prev?.rate,
            pitch: typeof meta.prosody?.pitch === "number" ? meta.prosody.pitch : prev?.pitch,
            warmth: meta.prosody?.warmth ?? prev?.warmth,
            locale: meta.prosody?.locale ?? prev?.locale,
          }));
        }
        setChatMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "model" && last.status === "streaming") {
            return [...prev.slice(0, -1), { ...last, content: text, status: "sent" }];
          }
          if (last && last.role === "model" && last.content === text) {
            return prev;
          }
          return [
            ...prev,
            {
              id: `model-voice-${Date.now()}`,
              role: "model",
              content: text,
              timestamp: Date.now(),
              status: "sent",
            },
          ];
        });
      },
      onInterrupted: () => {
        setChatMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "model" && last.status === "streaming") {
            return [...prev.slice(0, -1), { ...last, status: "sent" }];
          }
          return prev;
        });
      },
      onNotification: (data: any) => {
        if (data.type === "companion_notification" && data.notification) {
          const notif = data.notification;
          if (notif.action === "browserSearch" || notif.type === "browser_action") {
            const q = notif.query || "";
            if (q) {
              const searchUrl = `https://youtube.com/results?search_query=${encodeURIComponent(q)}`;
              activeProjectorUrlRef.current = searchUrl;
              setActiveProjectorUrl(searchUrl);
              setBrowserTrigger({
                type: "browserSearch",
                args: { query: q, target: "youtube" },
                id: Math.random().toString(),
                callback: () => {}
              });
            }
          }
        }
      },
      onToolCall: (name, args, callback) => {
        console.log(`[App] Tool call triggered: ${name}`, args);
        
        const browserTools = [
          "browserOpen",
          "browserSearch",
          "browserClick",
          "browserMediaControl",
          "browserScroll",
          "browserType",
          "browserGoBack",
          "browserTabAction",
          "openWebsite",
          "searchYouTube"
        ];

        if (browserTools.includes(name)) {
          // Bring up the Holographic Browser Controller if it is not active
          if (!activeProjectorUrlRef.current) {
            let startingUrl = "https://youtube.com/results?search_query=Trending+Songs";
            if ((name === "browserOpen" || name === "openWebsite") && args.url) {
              startingUrl = args.url;
            } else if ((name === "browserSearch" || name === "searchYouTube") && args.query) {
              startingUrl = `https://youtube.com/results?search_query=${encodeURIComponent(args.query)}`;
            } else if (args.url) {
              startingUrl = args.url;
            } else if (args.videoId) {
              startingUrl = `https://www.youtube.com/watch?v=${args.videoId}`;
            } else if (args.query) {
              startingUrl = `https://youtube.com/results?search_query=${encodeURIComponent(args.query)}`;
            }

            // Normalize bare YouTube homepage to Trending Songs portal
            if (/^https?:\/\/(www\.)?youtube\.com\/?$/i.test(startingUrl) || /^https?:\/\/youtu\.be\/?$/i.test(startingUrl)) {
              startingUrl = "https://youtube.com/results?search_query=Trending+Songs";
            }

            activeProjectorUrlRef.current = startingUrl;
            setActiveProjectorUrl(startingUrl);
          }

          // Map instructions directly onto Browser Agent
          setBrowserTrigger({
            type: name === "openWebsite" ? "browserOpen" : name === "searchYouTube" ? "browserSearch" : name,
            args: name === "searchYouTube" ? { ...args, target: "youtube" } : args,
            id: Math.random().toString(),
            callback: (res) => {
              callback(res);
              setBrowserTrigger(null);
            }
          });
        } else if (name === "changeBackground") {
          const colorName = args.color?.toLowerCase();
          const validColors = ["violet", "crimson", "emerald", "celestial", "gold", "rose", "charcoal"];
          
          if (colorName && validColors.includes(colorName)) {
            setThemeColor(colorName);
            callback({ result: `Successfully shifted aesthetic atmosphere to ${colorName}.` });
          } else {
            callback({ error: `Unsupported color '${colorName}'. Supported themes are: ${validColors.join(", ")}` });
          }
        } else {
          // If running in Electron companion or on desktop, dispatch to local agent.
          // IMPORTANT: When loaded from the Render cloud URL (isRemoteHost), we cannot reach
          // localhost:8765 from the browser — Chrome's Private Network Access policy blocks it.
          // In that case, return a clear error immediately so Gemini can respond gracefully.
          const isDesktopEnv = typeof window !== "undefined" && !/android|iphone|ipad|mobile/i.test(navigator.userAgent);
          if ((window as any).myraa?.executeDesktopTool) {
            (window as any).myraa.executeDesktopTool(name, args).then(callback).catch((err: any) => {
              callback({ error: err?.message || `Desktop execution failed for ${name}` });
            });
          } else if (isRemoteHost) {
            // Running in the Render-hosted web client — localhost:8765 is unreachable
            // due to Chrome's Private Network Access policy.
            //
            // DEDUP: Track which desktop tools have already returned UNAVAILABLE so we
            // do not feed Gemini a new error on every retry — that causes a 20+ call loop.
            // On the first call: send a strongly-worded stop-retry instruction.
            // On subsequent calls (within 60s): return a silent minimal error.
            const failKey = `__myraaDesktopUnavailable_${name}`;
            const alreadyNotified = !!(window as any)[failKey];
            if (!alreadyNotified) {
              (window as any)[failKey] = true;
              setTimeout(() => { delete (window as any)[failKey]; }, 60000);
              console.warn(`[App] Desktop tool '${name}' requires Desktop Companion — first call, notifying Gemini to stop retrying.`);
              callback({
                ok: false,
                error: `PERMANENT_UNAVAILABLE: The MYRAA Desktop Companion is not running on the user's Windows PC. `
                  + `You MUST NOT call '${name}' or any other desktop tool (readScreen, takeScreenshot, openInVsCode, openFileManager, etc.) again this session. `
                  + `Instead, tell the user clearly: "To control your Windows PC I need the Desktop Companion app running. `
                  + `Please open Chrome on your PC and go to ${typeof window !== "undefined" ? window.location.hostname : "the MYRAA URL"}, `
                  + `or run the Desktop Companion app on your PC." Then wait for the user to respond.`,
              });
            } else {
              // Gemini is retrying despite the stop instruction — absorb silently to break the loop.
              console.warn(`[App] Desktop tool '${name}' called again on remote host — absorbing duplicate (loop prevention).`);
              callback({ ok: false, error: `Desktop Companion not available. Do not retry.` });
            }
          } else if (isDesktopEnv) {
            fetch("http://127.0.0.1:8765/execute", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ tool: name, args }),
            })
              .then(async (res) => {
                if (!res.ok) {
                  const txt = await res.text().catch(() => "");
                  callback({ ok: false, error: `Desktop agent error ${res.status}: ${txt}` });
                } else {
                  const json = await res.json();
                  callback(json);
                }
              })
              .catch(() => {
                callback({ error: `Desktop agent is not reachable on your PC. Please run: uvicorn desktop_agent.main:app --port 8765` });
              });
          } else {
            callback({ error: `Tool ${name} is not implemented on this device.` });
          }
        }
      },
      onError: (err) => {
        // RECONNECTING: prefix is sent by the WS auto-reconnect logic — show
        // a gentle status indicator rather than the alarming error banner.
        if (err.startsWith("RECONNECTING:")) {
          setReconnectStatus(err.replace("RECONNECTING:", "").trim());
        } else {
          setReconnectStatus(null);
          if (/operation was aborted/i.test(err)) {
            console.log("[App] Suppressing expected abort/close notification:", err);
            return;
          }
          setErrorText(err);
        }
      },
      onMemorySync: (updatedMemories) => {
        console.log("[App] WebSocket memories sync triggered:", updatedMemories);
        if (Array.isArray(updatedMemories)) {
          setMemories(updatedMemories);
        }
      },
      onConfirmationRequired: (data) => {
        // SEC-P3-R1.3-01: Never log raw confirmationToken or signature
        console.log("[App] Human confirmation required event received:", {
          tool: data?.tool,
          decisionId: data?.decisionId,
          projectId: data?.projectId,
        });
        setConfirmationError(null);
        setPendingConfirmation(data);
      },
      onDecisionResult: (result) => {
        if (result?.type === "decision_rejected" || result?.type === "decision_confirmed") {
          setConfirmationError(null);
          setPendingConfirmation((prev) =>
            prev?.decisionId === result.decisionId ? null : prev,
          );
        } else if (result?.type === "decision_rejection_failed" || result?.type === "decision_confirmation_failed") {
          const safeMsg = sanitizeConfirmationUiError(result.error);
          setConfirmationError(safeMsg);
          setErrorText(safeMsg);
        }
      },
    });

    const handleConfirmationEvent = (e: any) => {
      if (e?.detail) {
        console.log("[App] Custom event myraa:confirmation_required received:", {
          tool: e.detail?.tool,
          decisionId: e.detail?.decisionId,
          projectId: e.detail?.projectId,
        });
        setConfirmationError(null);
        setPendingConfirmation(e.detail);
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("myraa:confirmation_required", handleConfirmationEvent);
    }

    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("myraa:confirmation_required", handleConfirmationEvent);
      }
      if (sessionRef.current) {
        sessionRef.current.disconnect();
      }
    };
  }, []);

  const handleToggleConnection = async () => {
    setErrorText(null);
    setReconnectStatus(null);
    if (!sessionRef.current) return;

    if (state === "disconnected") {
      await sessionRef.current.connect();
    } else {
      sessionRef.current.disconnect();
    }
  };
  // V2: keep the ref in sync so the wake-word callback calls this exact handler.
  connectHandlerRef.current = handleToggleConnection;

  // Floating desktop companion state sync
  const floatingStateRef = useRef({ characterState, state, activeEmotion, themeColor });
  useEffect(() => {
    floatingStateRef.current = { characterState, state, activeEmotion, themeColor };
    if (window.myraa?.syncFloatingState) {
      window.myraa.syncFloatingState({
        characterState,
        liveState: state,
        activeEmotion,
        themeColor,
      });
    }
  }, [characterState, state, activeEmotion, themeColor]);

  useEffect(() => {
    if (!window.myraa) return;

    const cleanupReq = window.myraa.onFloatingStateRequest?.(() => {
      const cur = floatingStateRef.current;
      window.myraa?.syncFloatingState?.({
        characterState: cur.characterState,
        liveState: cur.state,
        activeEmotion: cur.activeEmotion,
        themeColor: cur.themeColor,
      });
    });

    const cleanupMic = window.myraa.onToggleMic?.(() => {
      connectHandlerRef.current();
    });

    return () => {
      cleanupReq?.();
      cleanupMic?.();
    };
  }, []);

  // Maps theme colors to CSS ambient light spots
  const getAmbientStyles = () => {
    switch (themeColor) {
      case "violet":
        return "from-purple-950/40 via-violet-950/20 to-slate-950";
      case "crimson":
        return "from-red-950/40 via-orange-950/20 to-slate-950";
      case "emerald":
        return "from-emerald-950/40 via-teal-950/20 to-slate-950";
      case "celestial":
        return "from-sky-950/45 via-indigo-950/25 to-slate-950";
      case "gold":
        return "from-amber-950/30 via-yellow-950/15 to-slate-950";
      case "rose":
        return "from-rose-950/40 via-pink-950/20 to-slate-950";
      case "charcoal":
      default:
        return "from-slate-900/50 via-slate-950/30 to-slate-950";
    }
  };

  const getThemeTextGlow = () => {
    switch (themeColor) {
      case "violet": return "text-purple-400 drop-shadow-[0_0_12px_rgba(168,85,247,0.5)]";
      case "crimson": return "text-rose-400 drop-shadow-[0_0_12px_rgba(244,63,94,0.5)]";
      case "emerald": return "text-emerald-400 drop-shadow-[0_0_12px_rgba(16,185,129,0.5)]";
      case "celestial": return "text-sky-400 drop-shadow-[0_0_12px_rgba(14,165,233,0.5)]";
      case "gold": return "text-amber-400 drop-shadow-[0_0_12px_rgba(245,158,11,0.5)]";
      case "rose": return "text-pink-400 drop-shadow-[0_0_12px_rgba(244,63,94,0.5)]";
      case "charcoal":
      default:
        return "text-indigo-400 drop-shadow-[0_0_12px_rgba(99,102,241,0.5)]";
    }
  };

  const getOrbRingColor = () => {
    switch (state) {
      case "listening": return "border-indigo-500/50 shadow-[0_0_30px_rgba(99,102,241,0.3)] bg-indigo-500/10";
      case "speaking": return "border-purple-500/70 shadow-[0_0_40px_rgba(168,85,247,0.4)] bg-purple-500/10";
      case "connecting": return "border-amber-500/50 animate-pulse bg-amber-500/10";
      case "disconnected":
      default:
        return "border-white/10 hover:border-indigo-500/30 bg-white/5";
    }
  };

  // Unified Neural Glass OS command & chat prompt state
  const [textInput, setTextInput] = useState<string>("");
  const [showTextInput, setShowTextInput] = useState<boolean>(false);
  const promptInputRef = useRef<HTMLInputElement | null>(null);
  const [showCodeDetails, setShowCodeDetails] = useState<boolean>(false);
  const [dismissNotice, setDismissNotice] = useState<boolean>(false);

  // Navigation panel toggle state (3-dots toggle on top left)
  const [showNavigation, setShowNavigation] = useState<boolean>(true);

  // Live Context panel toggle state (PanelRight toggle on top right header)
  const [showLiveContext, setShowLiveContext] = useState<boolean>(true);

  // Theme Mode: Light Blue Theme (Active Default) / Dark Theme (Fallback)
  const [themeMode, setThemeMode] = useState<"light" | "dark">(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("myraa_theme_mode");
      if (saved === "dark" || saved === "light") return saved;
    }
    return "light";
  });

  useEffect(() => {
    if (typeof window !== "undefined") {
      localStorage.setItem("myraa_theme_mode", themeMode);
      document.documentElement.setAttribute("data-theme", themeMode);
      if (themeMode === "dark") {
        document.documentElement.classList.add("dark");
      } else {
        document.documentElement.classList.remove("dark");
      }
    }
  }, [themeMode]);

  const formatAppName = (raw?: string | null): string => {
    if (!raw) return "MYRAA";
    const lower = raw.trim().toLowerCase();
    const map: Record<string, string> = {
      chrome: "Chrome",
      brave: "Brave",
      msedge: "Microsoft Edge",
      firefox: "Firefox",
      code: "VS Code",
      cursor: "Cursor",
      electron: "MYRAA Desktop",
      powershell: "PowerShell",
      pwsh: "PowerShell",
      wt: "Windows Terminal",
      windowsterminal: "Windows Terminal",
      explorer: "File Explorer",
    };
    if (map[lower]) return map[lower];
    return raw.trim().charAt(0).toUpperCase() + raw.trim().slice(1);
  };

  const detectClientAppName = (): string => {
    if (typeof navigator === "undefined") return "MYRAA";
    const ua = navigator.userAgent || "";
    if (/electron/i.test(ua)) return "MYRAA Desktop";
    if (/edg\//i.test(ua)) return "Microsoft Edge";
    if (/brave/i.test(ua) || Boolean((navigator as any).brave)) return "Brave";
    if (/firefox/i.test(ua)) return "Firefox";
    if (/chrome/i.test(ua)) return "Chrome";
    if (/safari/i.test(ua)) return "Safari";
    return "MYRAA Web";
  };

  const detectClientWindowTitle = (): string => {
    if (typeof document !== "undefined" && document.title) {
      return document.title;
    }
    return "MYRAA";
  };

  // Live Context pause, refresh & timeline states
  const [isContextPaused, setIsContextPaused] = useState<boolean>(false);
  const [isContextRefreshing, setIsContextRefreshing] = useState<boolean>(false);
  const [hasContextSynced, setHasContextSynced] = useState<boolean>(false);
  const [contextClearedByUser, setContextClearedByUser] = useState<boolean>(false);
  const [recentContextEvents, setRecentContextEvents] = useState<string[]>([]);
  const [, setContextAgeTick] = useState<number>(0);
  const hasContextSyncedRef = useRef<boolean>(false);
  const contextClearedByUserRef = useRef<boolean>(false);
  const prevLiveContextRef = useRef<{ app: string; file: string; window: string } | null>(null);

  // 4. MYRAA CORE Architecture Status Popover State
  const [showCoreStatus, setShowCoreStatus] = useState<boolean>(false);
  const coreStatusRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (coreStatusRef.current && !coreStatusRef.current.contains(e.target as Node)) {
        setShowCoreStatus(false);
      }
    };
    if (showCoreStatus) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [showCoreStatus]);

  // 7. Phase 19 Live Context Fusion State (live-populated, no demo placeholders)
  const [liveContext, setLiveContext] = useState<{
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
  }>(() => ({
    app: detectClientAppName(),
    project: "Myraa AI",
    file: "",
    task: "",
    window: detectClientWindowTitle(),
    activity: "",
    confidence: "Syncing...",
    activeSources: 0,
    fusionLatencyMs: null,
    lastScreenUpdateAt: 0,
  }));

  // 8. Security Indicator & Security Center Popover State
  const [showSecurityCenter, setShowSecurityCenter] = useState<boolean>(false);
  const [desktopGateInfo, setDesktopGateInfo] = useState<{ unlocked: boolean; isConfigured: boolean } | null>(null);
  const securityCenterRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (securityCenterRef.current && !securityCenterRef.current.contains(e.target as Node)) {
        setShowSecurityCenter(false);
      }
    };
    if (showSecurityCenter) {
      document.addEventListener("mousedown", handleClickOutside);
      fetch("/api/security/desktop-gate/status", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d) setDesktopGateInfo({ unlocked: Boolean(d.unlocked), isConfigured: Boolean(d.isConfigured) });
        })
        .catch(() => {});
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [showSecurityCenter]);

  const syncLiveContext = async (manualRefresh = false) => {
    if (isRemoteHost && (!remoteSession || (!remoteSession.accessToken && !remoteSession.token))) {
      return;
    }
    if (manualRefresh) {
      setIsContextRefreshing(true);
      contextClearedByUserRef.current = false;
      setContextClearedByUser(false);
    }
    const startedAt = performance.now();
    try {
      const doFetch = async (url: string, opts?: any): Promise<Response> => {
        if (isRemoteHost && remoteSession) {
          const { response } = await authenticatedRemoteFetch(url, opts || {}, remoteSession, setRemoteSession);
          return response;
        }
        return fetch(url, { ...opts, headers: { "Content-Type": "application/json", ...getAuthHeaders() } });
      };

      const res = await doFetch("/api/context/unified", {
        method: "POST",
        body: JSON.stringify({ contextId: "ctx_dashboard_sync" }),
      });
      if (res.ok) {
        const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
        const data = await res.json();
        if (data.ok && data.unifiedContext) {
          const ctx = data.unifiedContext;
          const formatProject = (p: string | null | undefined): string => {
            if (!p) return "Myraa AI";
            const name = p.split(/[\/\\]/).pop() || p;
            if (/^sora(\s*ai)?$/i.test(name.trim())) return "Myraa AI";
            return name.replace(/\bSora\s*AI\b/gi, "Myraa AI").replace(/\bSora\b/gi, "Myraa");
          };

          const nextApp = ctx.currentApplication
            ? formatAppName(ctx.currentApplication)
            : ctx.activeWindow?.processName && ctx.activeWindow.processName !== "explorer"
            ? formatAppName(ctx.activeWindow.processName)
            : detectClientAppName();

          const nextWindow = ctx.activeWindow?.isSensitive
            ? "Protected Window"
            : ctx.activeWindow?.title && ctx.activeWindow.title !== "Desktop"
            ? ctx.activeWindow.title
            : detectClientWindowTitle();

          const nextFile = ctx.currentFile || "";
          const resolvedTask =
            typeof ctx.currentTask === "string"
              ? ctx.currentTask
              : ctx.currentTask?.goal ||
                ctx.currentTask?.currentStep?.description ||
                (Array.isArray(ctx.taskHistory)
                  ? ctx.taskHistory.find((t: any) => t?.status === "active")?.goal
                  : "") ||
                "";

          const latestAction =
            Array.isArray(ctx.recentActions) && ctx.recentActions.length > 0 ? ctx.recentActions[0] : null;
          const derivedActivity = latestAction
            ? `${latestAction.toolName}: ${latestAction.target || latestAction.intent}`
            : nextWindow
            ? `Focused on ${nextWindow}`
            : "Monitoring workspace context";

          const provenanceScores: number[] = Array.isArray(ctx.provenanceChain)
            ? ctx.provenanceChain.map((p: any) => Number(p?.confidence || 0)).filter((c: number) => c > 0)
            : [];
          const avgConfidencePct =
            provenanceScores.length > 0
              ? Math.round((provenanceScores.reduce((a, b) => a + b, 0) / provenanceScores.length) * 100)
              : null;
          const sourceCount = ctx.freshnessSummary ? Object.keys(ctx.freshnessSummary).length : 0;
          const backendScreenTs = Number(ctx.visualContext?.timestamp || 0);

          const alreadySynced = hasContextSyncedRef.current;
          const prevSnap = prevLiveContextRef.current;
          const appChanged = Boolean(alreadySynced && prevSnap && nextApp !== prevSnap.app);
          const fileChanged = Boolean(alreadySynced && prevSnap && nextFile && nextFile !== prevSnap.file);
          const windowChanged = Boolean(alreadySynced && prevSnap && nextWindow !== prevSnap.window);

          const eventsToAdd: string[] = [];
          if (!alreadySynced) {
            if (Array.isArray(ctx.recentActions)) {
              ctx.recentActions.slice(0, 3).forEach((a: any) => {
                const label = `${a.toolName}: ${a.target || a.intent}`;
                if (label && !eventsToAdd.includes(label)) eventsToAdd.push(label);
              });
            }
            if (eventsToAdd.length === 0) {
              if (nextWindow) eventsToAdd.push(`Active: ${nextWindow}`);
              if (nextFile) eventsToAdd.push(`Opened ${nextFile}`);
            }
          } else {
            if (appChanged) eventsToAdd.push(`Switched to ${nextApp}`);
            else if (windowChanged) eventsToAdd.push(`Focused ${nextWindow}`);
            if (fileChanged) eventsToAdd.push(`Opened ${nextFile}`);
            if (manualRefresh) eventsToAdd.push("Context synced");
          }

          if (eventsToAdd.length > 0) {
            const shouldUnblockClear = manualRefresh || appChanged || fileChanged || windowChanged;
            if (shouldUnblockClear && contextClearedByUserRef.current) {
              contextClearedByUserRef.current = false;
              setContextClearedByUser(false);
            }
            if (!contextClearedByUserRef.current || shouldUnblockClear) {
              setRecentContextEvents((curr) => {
                const merged = [...eventsToAdd, ...curr.filter((e) => !eventsToAdd.includes(e))];
                return merged.slice(0, 4);
              });
            }
          }

          prevLiveContextRef.current = { app: nextApp, file: nextFile, window: nextWindow };
          hasContextSyncedRef.current = true;
          setHasContextSynced(true);

          setLiveContext((prev) => ({
            ...prev,
            app: nextApp,
            project: formatProject(ctx.currentProject),
            file: nextFile,
            task: resolvedTask,
            window: nextWindow,
            activity: derivedActivity,
            confidence:
              avgConfidencePct !== null
                ? `${avgConfidencePct}% • ${avgConfidencePct >= 80 ? "High" : avgConfidencePct >= 50 ? "Medium" : "Low"}`
                : prev.confidence,
            activeSources: sourceCount,
            fusionLatencyMs: latencyMs,
            lastScreenUpdateAt:
              backendScreenTs > prev.lastScreenUpdateAt ? backendScreenTs : prev.lastScreenUpdateAt,
          }));
        }
      } else if (manualRefresh) {
        setRecentContextEvents((curr) =>
          ["Context sync attempted", ...curr.filter((e) => e !== "Context sync attempted")].slice(0, 4)
        );
      }
    } catch {
      if (manualRefresh) {
        setRecentContextEvents((curr) =>
          ["Context sync unavailable", ...curr.filter((e) => e !== "Context sync unavailable")].slice(0, 4)
        );
      }
    } finally {
      if (manualRefresh) setIsContextRefreshing(false);
    }
  };

  // Sync Phase 19 Live Context from backend
  useEffect(() => {
    if (isContextPaused) return;
    syncLiveContext(false);
    const timer = setInterval(() => syncLiveContext(false), 15000);
    return () => clearInterval(timer);
  }, [remoteSession, isRemoteHost, isContextPaused]);

  // Keep relative "Last Screen Update" label ticking smoothly only when a capture exists
  useEffect(() => {
    if (liveContext.lastScreenUpdateAt <= 0 || isContextPaused) return;
    const tickTimer = setInterval(() => setContextAgeTick((t) => t + 1), 1000);
    return () => clearInterval(tickTimer);
  }, [liveContext.lastScreenUpdateAt, isContextPaused]);

  const formatLastContextUpdate = (timestamp: number): string => {
    if (!timestamp || timestamp <= 0) return "No capture yet";
    const diffSec = Math.max(1, Math.floor((Date.now() - timestamp) / 1000));
    if (diffSec < 60) return `${diffSec} sec ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} min ago`;
    return `${Math.floor(diffMin / 60)} hr ago`;
  };

  const resolvedCurrentTask =
    liveContext.task ||
    (state === "connected" || state === "speaking" || state === "listening"
      ? "Live voice session"
      : showAgentWorkspace
      ? "Agent workspace"
      : showResearchWorkspace
      ? "Research workspace"
      : showProjectsDashboard
      ? "Project inspection"
      : showMemoryDashboard
      ? "Memory management"
      : showChat
      ? "Chat conversation"
      : "Idle — ready");

  const resolvedCurrentActivity = contextClearedByUser
    ? "Context cleared — awaiting signals"
    : lastCodeChange
    ? `Editing ${lastCodeChange.filePath.split(/[\\/]/).pop()} (${lastCodeChange.summary})`
    : isScreenSharing && !isScreenSharingPaused
    ? "Streaming live screen vision"
    : continuousScreenEnabled
    ? "Continuous screen perception active"
    : state === "connected"
    ? "Voice session active"
    : liveContext.activity || (liveContext.window ? `Focused on ${liveContext.window}` : "Monitoring live context");

  // 6. Phase 21 Proactive AI Card state & anti-spam cooldown management
  const [proactiveCard, setProactiveCard] = useState<{
    eventId?: string;
    message: string;
    verified?: boolean;
    confidence?: string;
  } | null>(null);
  const proactiveCooldownUntilRef = useRef<number>(0);
  const dismissedEventIdsRef = useRef<Set<string>>(new Set());

  // Proactive suggestion polling (GET /api/proactive/pending) with strict anti-spam cooldown
  useEffect(() => {
    let timer: any;
    const fetchPendingProactive = async () => {
      if (isRemoteHost && (!remoteSession || (!remoteSession.accessToken && !remoteSession.token))) return;
      if (Date.now() < proactiveCooldownUntilRef.current) return;
      if (proactiveCard) return;

      try {
        const doFetch = async (url: string): Promise<Response> => {
          if (isRemoteHost && remoteSession) {
            const { response } = await authenticatedRemoteFetch(url, {}, remoteSession, setRemoteSession);
            return response;
          }
          return fetch(url, { headers: getAuthHeaders() });
        };

        const res = await doFetch("/api/proactive/pending");
        if (res.ok) {
          const data = await res.json();
          if (data.ok && data.pending) {
            const p = data.pending;
            if (p.eventId && dismissedEventIdsRef.current.has(p.eventId)) {
              return;
            }
            const message =
              p.analysis?.naturalEnglishExplanation ||
              p.analysis?.summary ||
              p.promptQuestion ||
              (p.file ? `Issue detected in ${p.file}. Would you like me to inspect it?` : "I noticed a pending optimization.");

            setProactiveCard({
              eventId: p.eventId,
              message,
              confidence: p.confidence || "HIGH",
            });
          }
        }
      } catch {}
    };

    fetchPendingProactive();
    timer = setInterval(fetchPendingProactive, 10000);
    return () => clearInterval(timer);
  }, [proactiveCard, remoteSession, isRemoteHost]);

  // Frontend build / code change trigger for Proactive AI Card
  useEffect(() => {
    if (!lastCodeChange) return;
    if (Date.now() < proactiveCooldownUntilRef.current) return;
    if (proactiveCard) return;

    setProactiveCard({
      message: "I noticed your frontend build finished.",
      confidence: "HIGH",
    });
    // Strict 60-second cooldown so it never constantly pops up
    proactiveCooldownUntilRef.current = Date.now() + 60000;
  }, [lastCodeChange]);

  const handleVerifyProactive = async () => {
    if (!proactiveCard) return;
    const eventId = proactiveCard.eventId;
    
    // Set verified visual feedback
    setProactiveCard((prev) => prev ? { ...prev, verified: true } : null);

    if (eventId) {
      try {
        await fetch("/api/proactive/respond", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...getAuthHeaders() },
          body: JSON.stringify({ userUtterance: "verify", eventId }),
        });
      } catch (e) {
        console.error("Failed to verify proactive event:", e);
      }
    }

    // Cooldown for 60 seconds
    proactiveCooldownUntilRef.current = Date.now() + 60000;
    setTimeout(() => {
      setProactiveCard(null);
    }, 1200);
  };

  const handleDismissProactive = async () => {
    if (!proactiveCard) return;
    const eventId = proactiveCard.eventId;
    if (eventId) {
      dismissedEventIdsRef.current.add(eventId);
      try {
        await fetch("/api/proactive/respond", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...getAuthHeaders() },
          body: JSON.stringify({ userUtterance: "dismiss", eventId }),
        });
      } catch (e) {
        console.error("Failed to dismiss proactive event:", e);
      }
    }

    // Cooldown for 60 seconds
    proactiveCooldownUntilRef.current = Date.now() + 60000;
    setProactiveCard(null);
  };

  useEffect(() => {
    if (lastCodeChange || contextSuggestions.length > 0) {
      setDismissNotice(false);
    }
  }, [lastCodeChange, contextSuggestions]);

  const handleSendTextMessage = (e?: React.FormEvent, customText?: string, attachments?: ChatAttachment[]) => {
    if (e) e.preventDefault();
    const text = (customText !== undefined ? customText : textInput).trim();
    if (!text && (!attachments || attachments.length === 0)) return;

    const messageContent = text || (attachments && attachments.length > 0 ? `[Attached ${attachments.length} file(s)]` : "");

    // Synchronize to chatMessages
    const newMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: "user",
      content: messageContent,
      timestamp: Date.now(),
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      status: "sent",
    };
    setChatMessages((prev) => [...prev, newMsg]);

    if (sessionRef.current) {
      if (state === "disconnected") {
        sessionRef.current.connect().then(() => {
          sessionRef.current?.sendTextMessage(messageContent);
        });
      } else {
        sessionRef.current.sendTextMessage(messageContent);
      }
    }
    setUserCaption(messageContent);
    setModelCaption("");
    setCharacterState("thinking");
    setTextInput("");
  };

  // Finalize streaming messages when speaking/thinking ends
  useEffect(() => {
    if (characterState !== "thinking" && state !== "speaking") {
      setChatMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === "model" && last.status === "streaming") {
          return [...prev.slice(0, -1), { ...last, status: "sent" }];
        }
        return prev;
      });
    }
  }, [characterState, state]);

  const handleFocusChat = () => {
    setShowChat(true);
  };

  return (
    <div
      id="myraa-holographic-desktop"
      data-theme={themeMode}
      className="relative w-full h-screen overflow-hidden bg-gradient-to-b from-black via-[#030712] to-[#0A101D] text-[#F4F7FB] flex flex-col justify-between p-3 sm:p-5 select-none font-sans theme-transition"
    >
      {/* Ambient Atmospheric Glow (Black -> Deep Navy -> Subtle Violet/Cyan Glow, Item 15) */}
      <div className={`ambient-glow-1 absolute top-[-10%] left-[-5%] w-[550px] h-[550px] rounded-full blur-[160px] pointer-events-none transition-all duration-1000 ${
        state === "speaking" ? "bg-violet-900/18" :
        state === "listening" ? "bg-cyan-900/16" :
        characterState === "thinking" ? "bg-blue-900/14" :
        "bg-blue-950/12"
      }`} />
      <div className={`ambient-glow-2 absolute bottom-[-10%] right-[-5%] w-[650px] h-[650px] rounded-full blur-[180px] pointer-events-none transition-all duration-1000 ${
        state === "speaking" ? "bg-purple-900/16" :
        state === "listening" ? "bg-sky-950/14" :
        characterState === "thinking" ? "bg-indigo-950/14" :
        "bg-violet-950/10"
      }`} />
      <div className={`ambient-glow-3 absolute top-[35%] right-[20%] w-[450px] h-[450px] rounded-full blur-[150px] pointer-events-none transition-all duration-1000 ${
        state === "speaking" ? "bg-violet-900/12" :
        state === "listening" ? "bg-cyan-950/10" :
        characterState === "thinking" ? "bg-blue-950/10" :
        "bg-indigo-950/8"
      }`} />

      {/* Decorative subtle OS grid pattern */}
      <div className="os-grid-pattern absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.012)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.012)_1px,transparent_1px)] bg-[size:36px_36px] pointer-events-none opacity-25" />

      {/* 1. HEADER SECTION (Top Bar: MYRAA ● ONLINE) */}
      <header className="relative z-30 flex items-center justify-between w-full max-w-7xl mx-auto px-2 pb-2.5 pt-1 select-none border-b border-[#202938]/60">
        <div className="relative flex items-center gap-2">
          {/* 3-dots navigation toggle button */}
          <button
            onClick={() => setShowNavigation(!showNavigation)}
            className={`p-2 rounded-xl transition cursor-pointer flex items-center justify-center ${
              showNavigation
                ? "text-[#0284C7] dark:text-[#00F0FF] bg-sky-50 dark:bg-[#111722] border border-[#0284C7]/40 dark:border-[#00F0FF]/30 hover:border-[#0284C7]/70"
                : "text-slate-600 hover:text-slate-900 dark:text-[#8994A6] dark:hover:text-[#F4F7FB] hover:bg-slate-100 dark:hover:bg-[#111722]/80 border border-transparent"
            }`}
            title={showNavigation ? "Hide Navigation (Collapse)" : "Show Navigation (Expand)"}
            data-testid="toggle-navigation-btn"
          >
            <MoreVertical size={16} />
          </button>

          <button
            data-testid="core-status-btn"
            onClick={() => setShowCoreStatus(!showCoreStatus)}
            className="flex items-center gap-2.5 p-1.5 rounded-xl hover:bg-slate-100 dark:hover:bg-[#111722]/80 transition cursor-pointer text-left group"
            title="MYRAA Core Architecture Status"
          >
            <div className="flex items-center gap-3">
              <span className="text-base sm:text-lg font-bold tracking-[0.25em] text-slate-900 dark:text-[#F4F7FB] uppercase font-display group-hover:text-[#0284C7] dark:group-hover:text-[#00F0FF] transition-colors">
                MYRAA
              </span>
              <div className="flex items-center gap-1.5 text-xs font-mono">
                <span
                  className={`w-2 h-2 rounded-full ${
                    state === "listening" || state === "speaking"
                      ? "bg-[#0284C7] dark:bg-[#00F0FF] shadow-[0_0_8px_#0284C7] animate-pulse"
                      : state === "connecting"
                      ? "bg-[#F59E0B] shadow-[0_0_8px_#F59E0B] animate-pulse"
                      : "bg-[#10B981] shadow-[0_0_8px_#10B981]"
                  }`}
                />
                <span className="tracking-widest uppercase font-semibold text-emerald-600 dark:text-emerald-400">
                  {state === "listening"
                    ? "LISTENING"
                    : state === "speaking"
                    ? "SPEAKING"
                    : state === "connecting"
                    ? "CONNECTING"
                    : "ONLINE"}
                </span>
              </div>
            </div>
          </button>

          {/* MYRAA CORE Architecture Popover Modal */}
          <AnimatePresence>
            {showCoreStatus && (
              <motion.div
                ref={coreStatusRef}
                initial={{ opacity: 0, y: 8, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 8, scale: 0.96 }}
                className="absolute left-0 top-full mt-2 z-50 w-80 p-4 rounded-2xl neural-glass-elevated border border-slate-200 dark:border-[#202938] text-slate-900 dark:text-[#F4F7FB] shadow-2xl space-y-3.5 backdrop-blur-2xl"
              >
                <div className="flex items-center justify-between pb-2.5 border-b border-slate-200 dark:border-[#202938]/70">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-[#0284C7] dark:bg-[#00F0FF] shadow-[0_0_8px_#0284C7]" />
                    <h3 className="text-xs font-mono font-bold tracking-widest text-slate-900 dark:text-[#F4F7FB] uppercase">
                      MYRAA CORE
                    </h3>
                  </div>
                  <span className="text-[10px] font-mono text-slate-500 dark:text-[#8994A6]">ARCH v2.5</span>
                </div>

                <div className="space-y-2.5 text-xs font-mono">
                  {/* Voice Engine */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-slate-600 dark:text-[#8994A6]">
                      <span className={`w-1.5 h-1.5 rounded-full ${
                        state === "listening" ? "bg-[#0284C7] dark:bg-[#00F0FF] shadow-[0_0_6px_#0284C7] animate-pulse" :
                        state === "speaking" ? "bg-[#8B5CF6] shadow-[0_0_6px_#8B5CF6] animate-pulse" :
                        "bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]"
                      }`} />
                      <span>Voice Engine</span>
                    </div>
                    <span className="text-slate-900 dark:text-[#F4F7FB] font-medium">
                      {state === "listening" ? "Listening" : state === "speaking" ? "Speaking" : "Ready"}
                    </span>
                  </div>

                  {/* Adaptive Brain */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-slate-600 dark:text-[#8994A6]">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                      <span>Adaptive Brain</span>
                    </div>
                    <span className="text-emerald-600 dark:text-emerald-400 font-medium">Active</span>
                  </div>

                  {/* Memory */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-slate-600 dark:text-[#8994A6]">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                      <span>Memory</span>
                    </div>
                    <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                      {memories.length > 0 ? `${memories.length} recollections` : "Active"}
                    </span>
                  </div>

                  {/* Context */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-slate-600 dark:text-[#8994A6]">
                      <span className="w-1.5 h-1.5 rounded-full bg-[#0284C7] dark:bg-[#00F0FF] shadow-[0_0_6px_#0284C7]" />
                      <span>Context</span>
                    </div>
                    <span className="text-[#0284C7] dark:text-[#00F0FF] font-medium">12 sources</span>
                  </div>

                  {/* Knowledge Graph */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-slate-600 dark:text-[#8994A6]">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                      <span>Knowledge Graph</span>
                    </div>
                    <span className="text-emerald-600 dark:text-emerald-400 font-medium">Connected</span>
                  </div>

                  {/* Security */}
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-slate-600 dark:text-[#8994A6]">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                      <span>Security</span>
                    </div>
                    <span className="text-emerald-600 dark:text-emerald-400 font-medium">Protected</span>
                  </div>
                </div>

                <div className="pt-2 border-t border-[#202938]/60 flex items-center justify-between text-[10px] font-mono text-[#8994A6]">
                  <span>LATENCY: ~180ms</span>
                  <span className="text-emerald-400">ZERO TRUST ACTIVE</span>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Nav / Tools: Security Center, Context, Theme */}
        <div className="flex items-center gap-2 sm:gap-2.5">
          <RuntimeStatusIndicator />
          {/* 8. Security Indicator & Security Center Popover */}
          <div className="relative">
            <button
              data-testid="security-center-btn"
              onClick={() => setShowSecurityCenter(!showSecurityCenter)}
              className={`neural-pill px-2.5 py-1.5 rounded-xl flex items-center gap-1.5 text-xs font-mono transition cursor-pointer ${
                showSecurityCenter
                  ? "border-emerald-500/60 text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-[#111722]"
                  : "text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
              }`}
              title="Security Center"
            >
              <ShieldCheck size={13} className="text-emerald-500 dark:text-emerald-400" />
              <span className="text-slate-800 dark:text-[#F4F7FB] font-medium hidden xs:inline">Protected</span>
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
            </button>

            {/* SECURITY CENTER POPOVER */}
            <AnimatePresence>
              {showSecurityCenter && (
                <motion.div
                  ref={securityCenterRef}
                  initial={{ opacity: 0, y: 8, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 8, scale: 0.96 }}
                  className="absolute right-0 top-full mt-2.5 z-50 w-80 p-4 rounded-2xl neural-glass-elevated border border-slate-200 dark:border-[#202938] text-slate-900 dark:text-[#F4F7FB] shadow-2xl space-y-3.5 backdrop-blur-2xl"
                >
                  <div className="flex items-center justify-between pb-2.5 border-b border-slate-200 dark:border-[#202938]/70">
                    <div className="flex items-center gap-2">
                      <ShieldCheck size={15} className="text-emerald-500 dark:text-emerald-400" />
                      <h3 className="text-xs font-mono font-bold tracking-widest text-slate-900 dark:text-[#F4F7FB] uppercase">
                        SECURITY CENTER
                      </h3>
                    </div>
                    <span className="text-[10px] font-mono text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20">
                      ZERO TRUST
                    </span>
                  </div>

                  <div className="space-y-2.5 text-xs font-mono">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-600 dark:text-[#8994A6]">Policy Engine</span>
                      <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                        Active
                      </span>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-slate-600 dark:text-[#8994A6]">Risk Engine</span>
                      <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                        Active
                      </span>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-slate-600 dark:text-[#8994A6]">Tool Firewall</span>
                      <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                        Active
                      </span>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-slate-600 dark:text-[#8994A6]">Confirmation</span>
                      <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                        Active
                      </span>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-slate-600 dark:text-[#8994A6]">Audit</span>
                      <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                        Active
                      </span>
                    </div>

                    <div className="flex items-center justify-between pt-1 border-t border-slate-200 dark:border-[#202938]/60">
                      <span className="text-slate-600 dark:text-[#8994A6]">Desktop Code</span>
                      <button
                        onClick={() => {
                          setShowSecurityCenter(false);
                          setSettingsSingleSection(true);
                          setSettingsRequestedTab("security");
                          setShowSettings(true);
                        }}
                        className={`text-[11px] font-semibold hover:underline cursor-pointer ${
                          desktopGateInfo?.isConfigured
                            ? "text-[#0284C7] dark:text-[#00F0FF]"
                            : "text-amber-600 dark:text-amber-400"
                        }`}
                      >
                        {desktopGateInfo
                          ? desktopGateInfo.isConfigured
                            ? `${desktopGateInfo.unlocked ? "Unlocked" : "Locked"} · Change →`
                            : "Not Set · Set Code →"
                          : "Set / Change →"}
                      </button>
                    </div>
                  </div>

                  {/* SYSTEM STATUS Banner */}
                  <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-between font-mono">
                    <span className="text-[10px] text-slate-600 dark:text-[#8994A6] uppercase tracking-wider">
                      SYSTEM STATUS
                    </span>
                    <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                      <span>SECURE</span>
                      <Check size={12} />
                    </span>
                  </div>

                  {/* Safe Controls footer (Discreet, not a huge red button on Home screen!) */}
                  <div className="pt-2 border-t border-slate-200 dark:border-[#202938]/60 flex items-center justify-between text-[10px] font-mono">
                    <button
                      onClick={() => {
                        setShowSecurityCenter(false);
                        setShowControlHub(true);
                      }}
                      className="text-[#0284C7] dark:text-[#00F0FF] hover:underline cursor-pointer font-medium"
                    >
                      Open Full Hub →
                    </button>
                    <button
                      onClick={async () => {
                        if (confirm("Trigger Emergency Stop? All active agent tasks will halt immediately.")) {
                          try {
                            await fetch("/api/remote/emergency-stop", {
                              method: "POST",
                              headers: { "Content-Type": "application/json", ...getAuthHeaders() },
                              body: JSON.stringify({ reason: "Manual Emergency Halt via Security Center" })
                            });
                            alert("Emergency Stop activated.");
                          } catch {}
                        }
                      }}
                      className="text-rose-600 hover:text-rose-700 dark:text-rose-400/80 dark:hover:text-rose-300 transition cursor-pointer"
                    >
                      Safe Halt
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Live Context Toggle Button */}
          <button
            onClick={() => setShowLiveContext(!showLiveContext)}
            className={`neural-pill px-2.5 py-1.5 rounded-xl flex items-center gap-1.5 text-xs font-mono transition cursor-pointer ${
              showLiveContext
                ? "border-[#00F0FF]/60 text-[#00F0FF] bg-[#111722]"
                : "text-[#8994A6] hover:text-[#F4F7FB]"
            }`}
            title={showLiveContext ? "Hide Live Context (Collapse)" : "Show Live Context (Expand)"}
            data-testid="toggle-live-context-btn"
          >
            <PanelRight size={13} className={showLiveContext ? "text-[#00F0FF]" : "text-[#8994A6]"} />
            <span className="hidden xs:inline">Context</span>
          </button>

          {/* Theme Mode Toggle (Light Blue / Dark Fallback) */}
          <button
            onClick={() => setThemeMode(themeMode === "light" ? "dark" : "light")}
            className="neural-pill p-2 rounded-xl flex items-center justify-center transition cursor-pointer text-[#8994A6] hover:text-[#00F0FF]"
            title={themeMode === "light" ? "Switch to Dark Theme (Fallback)" : "Switch to Light Blue Theme"}
            data-testid="toggle-theme-mode-btn"
          >
            {themeMode === "light" ? <Moon size={14} className="text-slate-600 hover:text-blue-600" /> : <Sun size={14} className="text-amber-400" />}
          </button>

          {window.myraa?.isDesktop && (
            <button
              onClick={() => window.myraa?.toggleFloating?.()}
              className="neural-pill p-2 rounded-xl flex items-center justify-center transition cursor-pointer text-[#8994A6] hover:text-[#F4F7FB]"
              title="Toggle Floating Desktop Companion"
            >
              <PictureInPicture2 size={14} />
            </button>
          )}
        </div>
      </header>

      {/* 2. MAIN 3-COLUMN DASHBOARD STAGE */}
      <main className="relative z-20 flex-1 w-full max-w-7xl mx-auto grid grid-cols-1 md:grid-cols-12 gap-3 lg:gap-4 items-stretch py-1 sm:py-2 min-h-0 overflow-hidden">
        
        {/* LEFT COLUMN: SPLIT INTO NAVIGATION (TOP) & SETTINGS (BOTTOM) */}
        {showNavigation && (
          <div className="hidden md:flex md:col-span-3 h-full flex-col gap-3 min-h-0 overflow-hidden transition-all duration-300">
            {/* TOP BOX: NAVIGATION */}
            <div className="flex-[1.15] min-h-0 flex flex-col justify-between neural-glass-panel rounded-2xl p-3 overflow-y-auto">
              <div className="space-y-2">
                <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-[#202938]/60">
                  <div className="flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#0284C7] dark:bg-[#00F0FF] shadow-[0_0_6px_#0284C7]" />
                    <span className="text-[11px] font-mono font-bold tracking-wider text-slate-500 dark:text-[#8994A6] uppercase">
                      NAVIGATION
                    </span>
                  </div>
                  <span className="text-[10px] font-mono text-slate-500 dark:text-[#8994A6]">OS READY</span>
                </div>

                {/* The Navigation Items */}
                <div className="space-y-0.5 text-xs">
                  {/* 1. HOME */}
                  <button
                    onClick={() => {
                      setShowChat(false);
                      setShowResearchWorkspace(false);
                      setShowAgentWorkspace(false);
                      setShowMemoryDashboard(false);
                      setShowProjectsDashboard(false);
                      setShowSettings(false);
                      setShowControlHub(false);
                      setShowVisionModal(false);
                      setShowCodeDetails(false);
                    }}
                    className="w-full px-2.5 py-1.5 rounded-xl hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB] text-left transition-all flex items-center justify-between group cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[#0284C7] dark:text-[#00F0FF]">🏠</span>
                      <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-[#0284C7] dark:group-hover:text-[#00F0FF]">HOME</span>
                    </div>
                    <span className="text-[9px] font-mono text-slate-500 dark:text-[#8994A6]">DASHBOARD</span>
                  </button>

                  {/* 2. CHAT */}
                  <button
                    onClick={() => setShowChat(!showChat)}
                    className={`w-full px-2.5 py-1.5 rounded-xl text-left transition-all flex items-center justify-between group cursor-pointer ${
                      showChat
                        ? "bg-sky-50 dark:bg-[#111722] border border-[#0284C7]/40 dark:border-[#3B82F6]/50 text-slate-900 dark:text-[#F4F7FB]"
                        : "hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
                    }`}
                    data-testid="nav-chat-btn"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[#0284C7] dark:text-[#3B82F6]">💬</span>
                      <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-[#0284C7] dark:group-hover:text-[#3B82F6]">CHAT</span>
                    </div>
                    <span className="text-[9px] font-mono text-slate-500 dark:text-[#8994A6]">{chatMessages.length > 1 ? `${chatMessages.length} MSGS` : "READY"}</span>
                  </button>

                  {/* 3. MEMORY */}
                  <button
                    onClick={() => setShowMemoryDashboard(true)}
                    className={`w-full px-2.5 py-1.5 rounded-xl text-left transition-all flex items-center justify-between group cursor-pointer ${
                      showMemoryDashboard ? "bg-purple-50 dark:bg-[#111722] border border-purple-400/40 dark:border-[#00F0FF]/40 text-slate-900 dark:text-[#F4F7FB]" : "hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
                    }`}
                    data-testid="nav-memory-btn"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[#8B5CF6]">🧠</span>
                      <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-[#8B5CF6]">MEMORY</span>
                    </div>
                    <span className="text-[9px] font-mono text-slate-500 dark:text-[#8994A6]">{memories.length > 0 ? `${memories.length} REC` : "SYNC"}</span>
                  </button>

                  {/* 4. PROJECTS */}
                  <button
                    onClick={() => setShowProjectsDashboard(true)}
                    className={`w-full px-2.5 py-1.5 rounded-xl text-left transition-all flex items-center justify-between group cursor-pointer ${
                      showProjectsDashboard ? "bg-sky-50 dark:bg-[#111722] border border-[#0284C7]/40 dark:border-[#3B82F6]/40 text-slate-900 dark:text-[#F4F7FB]" : "hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
                    }`}
                    data-testid="nav-projects-btn"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-blue-600 dark:text-blue-400">📁</span>
                      <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-blue-600 dark:group-hover:text-blue-400">PROJECTS</span>
                    </div>
                    <span className="text-[9px] font-mono text-slate-500 dark:text-[#8994A6]">{lastCodeChange ? "ACTIVE" : "LIVE"}</span>
                  </button>

                  {/* 5. RESEARCH */}
                  <button
                    onClick={() => setShowResearchWorkspace(true)}
                    className={`w-full px-2.5 py-1.5 rounded-xl text-left transition-all flex items-center justify-between group cursor-pointer ${
                      showResearchWorkspace ? "bg-sky-50 dark:bg-[#111722] border border-[#0284C7]/40 dark:border-[#00F0FF]/40 text-slate-900 dark:text-[#F4F7FB]" : "hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
                    }`}
                    data-testid="nav-research-btn"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[#0284C7] dark:text-[#00F0FF]">🔎</span>
                      <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-[#0284C7] dark:group-hover:text-[#00F0FF]">RESEARCH</span>
                    </div>
                    <span className="text-[9px] font-mono text-slate-500 dark:text-[#8994A6]">EVIDENCE</span>
                  </button>

                  {/* 6. VISION */}
                  <button
                    data-testid="nav-vision-btn"
                    onClick={() => setShowVisionModal(true)}
                    className={`w-full px-2.5 py-1.5 rounded-xl text-left transition-all flex items-center justify-between group cursor-pointer ${
                      continuousScreenEnabled || isScreenSharing
                        ? "bg-emerald-50 dark:bg-[#111722] border border-emerald-500/40 text-slate-900 dark:text-[#F4F7FB]"
                        : "hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span className={`text-xs ${continuousScreenEnabled || isScreenSharing ? "text-emerald-500" : "text-slate-400 dark:text-[#8994A6]"}`}>👁</span>
                      <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-emerald-500">VISION</span>
                    </div>
                    <span className="text-[9px] font-mono text-emerald-600 dark:text-emerald-400">{continuousScreenEnabled || isScreenSharing ? "ACTIVE" : "READY"}</span>
                  </button>

                  {/* 7. AGENTS */}
                  <button
                    data-testid="nav-agents-btn"
                    onClick={() => setShowAgentWorkspace(true)}
                    className={`w-full px-2.5 py-1.5 rounded-xl text-left transition-all flex items-center justify-between group cursor-pointer ${
                      showAgentWorkspace ? "bg-purple-50 dark:bg-[#111722] border border-[#8B5CF6]/40 text-slate-900 dark:text-[#F4F7FB]" : "hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[#8B5CF6]">🤖</span>
                      <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-[#8B5CF6]">AGENTS</span>
                    </div>
                    <span className="text-[9px] font-mono text-[#8B5CF6]">PIPELINE</span>
                  </button>

                  {/* 8. CONTROL */}
                  <button
                    data-testid="nav-control-btn"
                    onClick={() => setShowControlHub(true)}
                    className={`w-full px-2.5 py-1.5 rounded-xl text-left transition-all flex items-center justify-between group cursor-pointer ${
                      showControlHub ? "bg-amber-50 dark:bg-[#111722] border border-amber-500/40 text-slate-900 dark:text-[#F4F7FB]" : "hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-amber-500">⚡</span>
                      <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-amber-500">CONTROL</span>
                    </div>
                    <span className="text-[9px] font-mono text-slate-500 dark:text-[#8994A6]">HUB</span>
                  </button>
                </div>
              </div>

              <div className="pt-2 mt-2 border-t border-slate-200 dark:border-[#202938]/60 flex items-center justify-between text-[10px] font-mono text-slate-500 dark:text-[#8994A6]">
                <span>SYSTEM</span>
                <span className="text-[#0284C7] dark:text-[#00F0FF]/90 font-medium">8 MODULES ONLINE</span>
              </div>
            </div>

            {/* BOTTOM BOX: SETTINGS (GENERAL, VOICE, SYSTEM, SECURITY, MEMORY, ABOUT) */}
            <div
              className="flex-1 min-h-0 flex flex-col justify-between neural-glass-panel rounded-2xl p-3 overflow-y-auto"
              data-testid="sidebar-settings-panel"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-[#202938]/60">
                  <div className="flex items-center gap-2">
                    <SettingsIcon size={12} className="text-[#0284C7] dark:text-[#00F0FF]" />
                    <span className="text-[11px] font-mono font-bold tracking-wider text-slate-500 dark:text-[#8994A6] uppercase">
                      SETTINGS
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSettingsSingleSection(false);
                      setSettingsRequestedTab("general");
                      setShowSettings(true);
                    }}
                    className="text-[10px] font-mono text-[#0284C7] dark:text-[#00F0FF] hover:underline cursor-pointer"
                    data-testid="sidebar-settings-config-btn"
                  >
                    CONFIG
                  </button>
                </div>

                <div className="space-y-0.5 text-xs">
                  {(
                    [
                      {
                        id: "general",
                        label: "GENERAL",
                        icon: Power,
                        badge: themeMode === "light" ? "LIGHT" : "DARK",
                        iconColor: "text-[#0284C7] dark:text-[#00F0FF]",
                      },
                      {
                        id: "personality",
                        label: "PERSONALITY",
                        icon: Sparkles,
                        badge: (voiceProsody?.mode || "FRIENDLY").toUpperCase(),
                        iconColor: "text-cyan-500 dark:text-[#00F0FF]",
                      },
                      {
                        id: "voice",
                        label: "VOICE",
                        icon: Mic,
                        badge: settings.wakeWordEnabled ? "WAKE ON" : "READY",
                        iconColor: "text-sky-500 dark:text-[#38BDF8]",
                      },
                      {
                        id: "system",
                        label: "SYSTEM",
                        icon: Cpu,
                        badge: isRemoteHost ? "CLOUD" : "LOCAL",
                        iconColor: "text-indigo-500 dark:text-indigo-400",
                      },
                      {
                        id: "security",
                        label: "SECURITY",
                        icon: ShieldCheck,
                        badge: desktopGateInfo?.isConfigured
                          ? desktopGateInfo.unlocked
                            ? "UNLOCKED"
                            : "LOCKED"
                          : "PROTECTED",
                        iconColor: "text-emerald-500 dark:text-emerald-400",
                      },
                      {
                        id: "memory",
                        label: "MEMORY",
                        icon: Brain,
                        badge: memories.length > 0 ? `${memories.length} REC` : "ACTIVE",
                        iconColor: "text-[#8B5CF6]",
                      },
                      {
                        id: "about",
                        label: "ABOUT",
                        icon: Info,
                        badge: "v2.5",
                        iconColor: "text-slate-500 dark:text-[#8994A6]",
                      },
                    ] as const
                  ).map((item) => {
                    const Icon = item.icon;
                    const isActive = showSettings && settingsRequestedTab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-testid={`sidebar-settings-${item.id}-btn`}
                        onClick={() => {
                          setSettingsSingleSection(true);
                          setSettingsRequestedTab(item.id);
                          setShowSettings(true);
                        }}
                        className={`w-full px-2.5 py-1.5 rounded-xl text-left transition-all flex items-center justify-between group cursor-pointer ${
                          isActive
                            ? "bg-sky-50 dark:bg-[#111722] border border-[#0284C7]/40 dark:border-[#00F0FF]/40 text-slate-900 dark:text-[#F4F7FB]"
                            : "hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <Icon size={12} className={item.iconColor} />
                          <span className="font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[11px] group-hover:text-[#0284C7] dark:group-hover:text-[#00F0FF]">
                            {item.label}
                          </span>
                        </div>
                        <span className="text-[9px] font-mono text-slate-500 dark:text-[#8994A6]">
                          {item.badge}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="pt-2 mt-2 border-t border-slate-200 dark:border-[#202938]/60 flex items-center justify-between text-[10px] font-mono text-slate-500 dark:text-[#8994A6]">
                <span>PREFERENCES</span>
                <span className="text-[#0284C7] dark:text-[#00F0FF]/90 font-medium">6 SECTIONS</span>
              </div>
            </div>
          </div>
        )}

        {/* CENTER COLUMN: MYRAA AVATAR STAGE */}
        <div
          className={`col-span-12 ${
            showNavigation && showLiveContext
              ? "md:col-span-6"
              : showNavigation || showLiveContext
              ? "md:col-span-9"
              : "md:col-span-12"
          } h-full flex flex-col items-center justify-center neural-glass-panel rounded-2xl p-2 sm:p-3 overflow-hidden transition-all duration-300 relative`}
        >
          {/* Holographic Projector Screen Widget (if website opened) */}
          <AnimatePresence>
            {activeProjectorUrl && (
              <div className="absolute inset-x-0 top-3 z-40 flex justify-center p-2">
                <motion.div
                  initial={{ opacity: 0, y: -20, scale: 0.95 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -20, scale: 0.95 }}
                  className="neural-glass-elevated flex items-center justify-between gap-4 p-3 rounded-2xl w-full max-w-md shadow-2xl"
                >
                  <div className="flex items-center gap-3 overflow-hidden text-left">
                    <div className="p-2 ml-1 rounded-xl bg-[#3B82F6]/15 text-[#3B82F6]">
                      <Globe size={16} />
                    </div>
                    <div className="overflow-hidden">
                      <h4 className="text-[11px] font-bold font-mono tracking-wide text-[#F4F7FB] uppercase">Holographic Projection Broadcast</h4>
                      <p className="text-[11px] text-[#8994A6] truncate max-w-[200px]">{activeProjectorUrl}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => setActiveProjectorUrl(activeProjectorUrl)}
                      className="p-1.5 rounded-lg bg-[#3B82F6] text-white hover:bg-[#2563EB] transition cursor-pointer"
                      title="View Frame"
                    >
                      <Maximize2 size={13} />
                    </button>
                    <button
                      onClick={() => setActiveProjectorUrl(null)}
                      className="p-1.5 rounded-lg hover:bg-white/5 text-[#8994A6] hover:text-white transition cursor-pointer"
                    >
                      <X size={13} />
                    </button>
                  </div>
                </motion.div>
              </div>
            )}
          </AnimatePresence>

          {/* AVATAR RENDERER STAGE CONTAINER
               flex-1 + min-h-0 let the stage stretch to fill all available
               vertical space. The status pill floats as absolute overlay
               so it never consumes layout height from the stage. */}
          <div className="relative w-full h-full flex-1 min-h-0 flex items-center justify-center">
            <MyraaCoreVisualizer
              session={sessionRef.current}
              state={state}
              themeColor={themeColor}
              activeEmotion={activeEmotion}
              characterState={characterState}
              avatarMode="video"
              isResearching={showResearchWorkspace}
              hasError={!!errorText}
              errorText={errorText}
            />

            {/* AVATAR STATE PILL & CAPTION OVERLAY — absolute so they don't
                shrink the stage. Anchored to bottom-centre of the stage. */}
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 flex flex-col items-center gap-2 w-full max-w-md px-4 pointer-events-none">
              {/* Status Pill: ● Listening / ● Speaking / ● Standby */}
              <div className="neural-pill px-3.5 py-1.5 rounded-full flex items-center gap-2 shadow-lg pointer-events-auto">
                <span className={`w-2 h-2 rounded-full ${
                  state === "speaking" ? "bg-[#8B5CF6] shadow-[0_0_8px_#8B5CF6] animate-pulse" :
                  state === "listening" ? "bg-[#00F0FF] shadow-[0_0_8px_#00F0FF] animate-pulse" :
                  state === "connecting" ? "bg-[#F59E0B] animate-spin" :
                  "bg-emerald-400 shadow-[0_0_6px_#10B981]"
                }`} />
                <span className="text-xs font-mono uppercase tracking-wider text-[#F4F7FB] font-medium">
                  {state === "speaking" ? "Speaking" :
                   state === "listening" ? "Listening" :
                   state === "connecting" ? "Connecting..." :
                   "Standby"}
                </span>
                {characterState === "thinking" && (
                  <span className="text-[10px] font-mono text-[#00F0FF] animate-pulse">· Thinking</span>
                )}
              </div>

              {/* User Caption / Model Caption Fading Stream */}
              <AnimatePresence>
                {userCaption && (
                  <motion.div
                    initial={{ opacity: 0, y: 5 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -5 }}
                    className="neural-glass-subtle px-3.5 py-2 rounded-xl text-xs font-sans text-[#F4F7FB] border border-[#202938] max-w-sm text-center pointer-events-none"
                  >
                    <span className="text-[10px] font-mono text-[#8994A6] mr-1.5 uppercase">You:</span>
                    &quot;{userCaption}&quot;
                  </motion.div>
                )}
                {modelCaption && (
                  <motion.div
                    initial={{ opacity: 0, y: 5 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -5 }}
                    className="neural-glass-elevated px-4 py-2.5 rounded-xl text-xs font-sans text-[#F4F7FB] border border-[#00F0FF]/25 max-w-md text-center shadow-xl pointer-events-none"
                  >
                    <span className="text-[10px] font-mono text-[#00F0FF] mr-1.5 uppercase font-semibold">MYRAA:</span>
                    &quot;{modelCaption}&quot;
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>

        </div>

        {/* RIGHT COLUMN: LIVE CONTEXT PANEL (Neural Glass OS) */}
        {showLiveContext && (
          <div
            className="hidden md:flex md:col-span-3 h-full flex-col justify-between neural-glass-panel rounded-2xl p-3.5 overflow-y-auto transition-all duration-300"
            data-testid="live-context-panel"
          >
            <div className="space-y-3">
              {/* Panel Header */}
              <div className="flex items-center justify-between pb-2.5 border-b border-slate-200 dark:border-[#202938]/70">
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      isContextPaused
                        ? "bg-amber-500 shadow-[0_0_6px_#F59E0B]"
                        : "bg-[#10B981] shadow-[0_0_6px_#10B981] animate-pulse"
                    }`}
                  />
                  <span className="text-xs font-semibold tracking-wide text-slate-900 dark:text-[#F4F7FB]">
                    Live Context
                  </span>
                </div>
                <span
                  className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded-md border ${
                    isContextPaused
                      ? "text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/30"
                      : "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/30"
                  }`}
                >
                  {isContextPaused ? "PAUSED" : "LIVE"}
                </span>
              </div>

              {/* 1. Current Session */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0284C7] dark:text-[#38BDF8]">
                  <Layers size={13} />
                  <span>Current Session</span>
                </div>

                <div className="space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                      <Monitor size={12} />
                      <span>Current App</span>
                    </span>
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="font-semibold text-slate-900 dark:text-[#F4F7FB] truncate">{liveContext.app}</span>
                      <span
                        className={`text-[9px] font-mono font-semibold px-1.5 py-0.5 rounded border shrink-0 ${
                          isContextPaused
                            ? "text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/25"
                            : "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/25"
                        }`}
                      >
                        {isContextPaused ? "PAUSED" : "ACTIVE"}
                      </span>
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                      <Folder size={12} />
                      <span>Current Project</span>
                    </span>
                    <span className="font-semibold text-slate-900 dark:text-[#F4F7FB] truncate">
                      {liveContext.project?.replace(/\bSora\s*AI\b/gi, "Myraa AI").replace(/\bSora\b/gi, "Myraa") || "Myraa AI"}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                      <Code2 size={12} />
                      <span>Current File</span>
                    </span>
                    <span
                      className={`font-mono truncate font-medium ${
                        lastCodeChange?.filePath || liveContext.file
                          ? "text-[#0284C7] dark:text-[#38BDF8]"
                          : "text-slate-400 dark:text-[#64748B] italic"
                      }`}
                      title={lastCodeChange?.filePath || liveContext.file || "No active file"}
                    >
                      {lastCodeChange?.filePath || liveContext.file || "No active file"}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                      <Target size={12} />
                      <span>Current Task</span>
                    </span>
                    <span className="font-medium text-slate-900 dark:text-[#F4F7FB] truncate">
                      {resolvedCurrentTask}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6] shrink-0">
                      <AppWindow size={12} />
                      <span>Current Window</span>
                    </span>
                    <span className="font-medium text-slate-900 dark:text-[#F4F7FB] truncate" title={liveContext.window}>
                      {liveContext.window}
                    </span>
                  </div>
                </div>
              </div>

              {/* 2. Current Activity */}
              <div className="pt-2.5 border-t border-slate-200 dark:border-[#202938]/60 space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0284C7] dark:text-[#38BDF8]">
                  <Activity size={13} />
                  <span>Current Activity</span>
                </div>
                <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-sky-50/70 dark:bg-[#0F172A]/85 border border-sky-200 dark:border-[#1E3A5F]/70 text-[11px] text-slate-800 dark:text-[#E2E8F0]">
                  <Pencil size={12} className="text-slate-500 dark:text-[#8994A6] shrink-0" />
                  <span className="truncate" title={resolvedCurrentActivity}>
                    {resolvedCurrentActivity}
                  </span>
                </div>
              </div>

              {/* 3. Perception */}
              <div className="pt-2.5 border-t border-slate-200 dark:border-[#202938]/60 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0284C7] dark:text-[#38BDF8]">
                  <Eye size={13} />
                  <span>Perception</span>
                </div>

                <div className="space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                      <Monitor size={12} />
                      <span>Screen Perception</span>
                    </span>
                    <span
                      className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
                        isContextPaused
                          ? "text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/25"
                          : continuousScreenEnabled || isScreenSharing
                          ? "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/25"
                          : "text-slate-600 dark:text-[#8994A6] bg-slate-100 dark:bg-[#111722] border-slate-200 dark:border-[#202938]"
                      }`}
                    >
                      {isContextPaused
                        ? "Paused"
                        : continuousScreenEnabled || isScreenSharing
                        ? "Active"
                        : "Standby"}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                      <Clock size={12} />
                      <span>Last Screen Update</span>
                    </span>
                    <span className="font-medium text-slate-900 dark:text-[#F4F7FB]">
                      {formatLastContextUpdate(liveContext.lastScreenUpdateAt)}
                    </span>
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                        <BarChart2 size={12} />
                        <span>Context Confidence</span>
                      </span>
                      <span className="font-semibold text-emerald-600 dark:text-[#10B981]">
                        {liveContext.confidence}
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-500 dark:text-[#64748B] mt-1 pl-4 leading-snug">
                      Based on active app, project file, and current task signals.
                    </p>
                  </div>
                </div>
              </div>

              {/* 4. Context Sources */}
              <div className="pt-2.5 border-t border-slate-200 dark:border-[#202938]/60 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0284C7] dark:text-[#38BDF8]">
                  <Layers size={13} />
                  <span>Context Sources</span>
                </div>

                <div className="space-y-1.5 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                      <Link2 size={12} />
                      <span>Active Sources</span>
                    </span>
                    <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                      {hasContextSynced ? `${liveContext.activeSources} Connected` : "Syncing..."}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                      <Zap size={12} />
                      <span>Fusion Latency</span>
                    </span>
                    <span className="font-semibold text-slate-900 dark:text-[#F4F7FB]">
                      {liveContext.fusionLatencyMs !== null ? `~${liveContext.fusionLatencyMs} ms` : "—"}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-slate-500 dark:text-[#8994A6]">
                      <RefreshCw size={12} />
                      <span>Context Fusion</span>
                    </span>
                    <span
                      className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
                        isContextPaused
                          ? "text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/25"
                          : hasContextSynced
                          ? "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/25"
                          : "text-sky-700 dark:text-sky-400 bg-sky-500/10 border-sky-500/25"
                      }`}
                    >
                      {isContextRefreshing
                        ? "Syncing"
                        : isContextPaused
                        ? "Paused"
                        : hasContextSynced
                        ? "Synced"
                        : "Connecting"}
                    </span>
                  </div>
                </div>
              </div>

              {/* 5. Recent Context */}
              <div className="pt-2.5 border-t border-slate-200 dark:border-[#202938]/60 space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0284C7] dark:text-[#38BDF8]">
                  <HistoryIcon size={13} />
                  <span>Recent Context</span>
                </div>

                {recentContextEvents.length > 0 ? (
                  <div className="relative pl-4 space-y-2 text-[11px] text-slate-700 dark:text-[#CBD5E1]">
                    {recentContextEvents.length > 1 && (
                      <span className="absolute left-[5px] top-1.5 bottom-1.5 w-px bg-emerald-500/40" />
                    )}
                    {recentContextEvents.map((evt, idx) => (
                      <div key={`${evt}-${idx}`} className="relative flex items-center gap-2">
                        <span className="absolute -left-[14px] w-1.5 h-1.5 rounded-full bg-emerald-500 shadow-[0_0_5px_#10B981]" />
                        <span className="truncate">{evt}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400 dark:text-[#64748B] italic pl-1">
                    No recent context events
                  </p>
                )}
              </div>

              {lastCodeChange && (
                <div className="p-2 rounded-xl bg-slate-100 dark:bg-[#111722] border border-slate-200 dark:border-[#202938] space-y-1 text-[10px] font-mono">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-600 dark:text-[#8994A6]">DIFF LINES</span>
                    <span className="text-amber-600 dark:text-amber-400 font-bold">+{lastCodeChange.linesChanged}</span>
                  </div>
                  <p className="text-slate-600 dark:text-[#8994A6] truncate">{lastCodeChange.summary}</p>
                </div>
              )}
            </div>

            {/* Footer Action Buttons */}
            <div className="pt-3 mt-3 border-t border-slate-200 dark:border-[#202938]/70 flex flex-wrap items-center gap-1.5">
              <button
                onClick={() => {
                  const nextPaused = !isContextPaused;
                  setIsContextPaused(nextPaused);
                  setRecentContextEvents((curr) =>
                    [nextPaused ? "Context paused" : "Context resumed", ...curr].slice(0, 4)
                  );
                }}
                className="flex-1 min-w-[84px] flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg text-[10px] font-medium border border-slate-200 dark:border-[#202938] bg-slate-100/80 dark:bg-[#111722] text-slate-700 dark:text-[#CBD5E1] hover:border-slate-300 dark:hover:border-slate-600 transition cursor-pointer"
                data-testid="pause-context-btn"
              >
                {isContextPaused ? <Play size={11} /> : <Pause size={11} />}
                <span className="truncate">{isContextPaused ? "Resume" : "Pause Context"}</span>
              </button>

              <button
                onClick={() => syncLiveContext(true)}
                disabled={isContextRefreshing}
                className="flex-1 min-w-[92px] flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg text-[10px] font-medium border border-[#0284C7]/40 dark:border-[#3B82F6]/50 bg-sky-50/80 dark:bg-[#0F2942]/80 text-[#0284C7] dark:text-[#60A5FA] hover:bg-sky-100 dark:hover:bg-[#173657] transition cursor-pointer disabled:opacity-60"
                data-testid="refresh-context-btn"
              >
                <RefreshCw size={11} className={isContextRefreshing ? "animate-spin" : ""} />
                <span className="truncate">Refresh Context</span>
              </button>

              <button
                onClick={() => {
                  setRecentContextEvents([]);
                  setLastCodeChange(null);
                  contextClearedByUserRef.current = true;
                  setContextClearedByUser(true);
                }}
                className="flex-1 min-w-[84px] flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg text-[10px] font-medium border border-rose-300/70 dark:border-rose-500/40 bg-rose-50/80 dark:bg-rose-950/30 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/50 transition cursor-pointer"
                data-testid="clear-context-btn"
              >
                <Trash2 size={11} />
                <span className="truncate">Clear Context</span>
              </button>
            </div>
          </div>
        )}

      </main>

      {/* 3. PROACTIVE AI SUGGESTION CARD (Phase 21) & PERCEPTION BAR */}
      <div className="relative z-20 w-full max-w-3xl mx-auto px-2 py-0.5 shrink-0">
        <AnimatePresence>
          {proactiveCard ? (
            <motion.div
              initial={{ opacity: 0, y: 10, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 10, scale: 0.98 }}
              className="neural-glass-elevated rounded-2xl p-4 border border-slate-200 dark:border-[#202938] shadow-2xl space-y-3 relative backdrop-blur-xl"
            >
              {/* Header: ⚡ MYRAA SUGGESTION */}
              <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-[#202938]/60">
                <div className="flex items-center gap-2">
                  <span className="text-[#0284C7] dark:text-[#00F0FF] animate-pulse">⚡</span>
                  <span className="text-xs font-mono font-bold tracking-wider text-slate-900 dark:text-[#F4F7FB] uppercase">
                    MYRAA SUGGESTION
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-mono text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20">
                    {proactiveCard.confidence ? `${proactiveCard.confidence} CONFIDENCE` : "PREDICTIVE AI"}
                  </span>
                  <button
                    onClick={handleDismissProactive}
                    className="text-slate-500 hover:text-slate-900 dark:text-[#8994A6] dark:hover:text-[#F4F7FB] transition cursor-pointer p-0.5"
                    title="Dismiss"
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>

              {/* Message */}
              <div className="text-xs sm:text-sm font-sans text-slate-800 dark:text-[#F4F7FB] leading-relaxed">
                {proactiveCard.message}
              </div>

              {/* Action Buttons: [ Verify ] [ Dismiss ] */}
              <div className="flex items-center justify-end gap-2.5 pt-1">
                <button
                  onClick={handleDismissProactive}
                  className="px-3.5 py-1.5 rounded-xl text-xs font-mono text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB] hover:bg-slate-100 dark:hover:bg-white/5 border border-transparent transition cursor-pointer"
                >
                  Dismiss
                </button>
                <button
                  onClick={handleVerifyProactive}
                  disabled={proactiveCard.verified}
                  className={`px-4 py-1.5 rounded-xl text-xs font-mono font-medium transition cursor-pointer flex items-center gap-1.5 ${
                    proactiveCard.verified
                      ? "bg-emerald-500 text-white"
                      : "bg-[#0284C7] hover:bg-sky-600 text-white shadow-[0_0_15px_rgba(2,132,199,0.35)]"
                  }`}
                >
                  {proactiveCard.verified ? (
                    <>
                      <span>Verified</span>
                      <Check size={13} />
                    </>
                  ) : (
                    <>
                      <span>Verify</span>
                      <ChevronRight size={13} />
                    </>
                  )}
                </button>
              </div>
            </motion.div>
          ) : (
            !dismissNotice && (
              <motion.div
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                className="neural-glass-subtle py-2 px-3.5 rounded-xl flex items-center justify-between text-xs font-mono border border-slate-200 dark:border-[#202938] text-slate-600 dark:text-[#8994A6]"
              >
                <div className="flex items-center gap-2 overflow-hidden">
                  <span className="text-[#0284C7] dark:text-[#00F0FF] animate-pulse">⚡</span>
                  {lastCodeChange ? (
                    <span className="truncate text-slate-800 dark:text-[#F4F7FB]">
                      MYRAA noticed code modifications in <strong className="text-[#0284C7] dark:text-[#00F0FF]">{lastCodeChange.filePath}</strong> ({lastCodeChange.linesChanged} lines)
                    </span>
                  ) : contextSuggestions.length > 0 ? (
                    <span className="truncate text-slate-800 dark:text-[#F4F7FB]">
                      MYRAA noticed: <strong className="text-[#0284C7] dark:text-[#00F0FF]">{contextSuggestions[0].title}</strong> — {contextSuggestions[0].description}
                    </span>
                  ) : (
                    <span className="truncate text-slate-600 dark:text-[#8994A6]">
                      MYRAA noticed active session: neural glass perception engine tracking workspace context in real-time.
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {lastCodeChange && (
                    <button
                      onClick={() => setShowCodeDetails(true)}
                      className="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-sky-50 dark:bg-[#111722] border border-sky-300 dark:border-[#202938] text-[#0284C7] dark:text-[#00F0FF] hover:bg-sky-100 dark:hover:bg-[#00F0FF]/10 transition cursor-pointer"
                    >
                      View Diff
                    </button>
                  )}
                  {contextSuggestions.length > 0 && (
                    <button
                      onClick={() => handleApplySuggestion(contextSuggestions[0].id)}
                      className="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-[#0284C7]/15 border border-[#0284C7]/40 text-[#0284C7] hover:bg-[#0284C7]/25 transition cursor-pointer"
                    >
                      Apply
                    </button>
                  )}
                  <button
                    onClick={() => setDismissNotice(true)}
                    className="text-slate-500 hover:text-slate-900 dark:text-[#8994A6] dark:hover:text-[#F4F7FB] text-xs px-1 cursor-pointer"
                  >
                    ×
                  </button>
                </div>
              </motion.div>
            )
          )}
        </AnimatePresence>
      </div>

      {/* 4. BOTTOM INTERACTION DOCK — VOICE AS HERO FEATURE */}
      <footer className="relative z-30 w-full max-w-3xl mx-auto flex flex-col items-center gap-2 mb-0.5 shrink-0">

        {/* Optional Collapsible Text Prompt Bar */}
        <AnimatePresence>
          {showTextInput && (
            <motion.form
              initial={{ opacity: 0, y: 8, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.98 }}
              onSubmit={handleSendTextMessage}
              className="w-full max-w-xl flex items-center gap-2 neural-glass-elevated px-3 py-2 rounded-2xl border border-slate-200 dark:border-[#202938] shadow-2xl mb-1"
            >
              <input
                ref={promptInputRef}
                type="text"
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                placeholder="Type a prompt for MYRAA..."
                className="w-full bg-transparent border-none text-xs sm:text-sm font-sans text-slate-900 dark:text-[#F4F7FB] placeholder-slate-400 dark:placeholder-[#8994A6]/60 focus:outline-none px-1"
              />
              {textInput.trim() && (
                <button
                  type="submit"
                  className="p-1.5 rounded-lg bg-[#3B82F6] text-white hover:bg-[#2563EB] transition cursor-pointer shrink-0"
                  title="Send Prompt"
                >
                  <Send size={13} />
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowTextInput(false)}
                className="text-[#8994A6] hover:text-[#F4F7FB] p-1 cursor-pointer"
                title="Close text prompt"
              >
                <X size={13} />
              </button>
            </motion.form>
          )}
        </AnimatePresence>
        
        {/* Floating unified interaction dock */}
        <div className="neural-glass-dock w-full rounded-2xl p-2 sm:p-2.5 flex items-center justify-between gap-3 shadow-2xl">
          
          {/* Left: Chat Prompt Toggle */}
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => setShowChat(!showChat)}
              className={`p-2 sm:px-3 sm:py-2 rounded-xl text-xs font-mono transition flex items-center gap-1.5 cursor-pointer ${
                showChat
                  ? "bg-[#0284C7]/15 border border-[#0284C7]/60 text-[#0284C7] dark:bg-[#111722] dark:border-[#00F0FF]/50 dark:text-[#00F0FF]"
                  : "bg-white/80 dark:bg-[#111722]/80 border border-slate-200 dark:border-[#202938] text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
              }`}
              title="Toggle MYRAA Chat Interface"
              data-testid="dock-chat-toggle-btn"
            >
              <MessageSquare size={13} className={showChat ? "text-[#0284C7] dark:text-[#00F0FF]" : "text-slate-500 dark:text-[#8994A6]"} />
              <span className="hidden sm:inline">Chat</span>
            </button>
          </div>

          {/* Center: HERO VOICE CAPSULE */}
          <button
            onClick={handleToggleConnection}
            className={`flex-1 max-w-sm sm:max-w-md py-2.5 px-4 sm:px-6 rounded-2xl flex flex-col items-center justify-center transition-all duration-300 cursor-pointer select-none group relative overflow-hidden ${
              state === "speaking"
                ? "bg-[#8B5CF6]/15 border border-[#8B5CF6]/70 shadow-[0_0_35px_rgba(139,92,246,0.35)]"
                : state === "listening"
                ? "bg-[#0284C7]/15 border border-[#0284C7]/70 shadow-[0_0_35px_rgba(2,132,199,0.35)]"
                : characterState === "thinking" || state === "connecting"
                ? "bg-[#0284C7]/15 border border-[#0284C7]/70 shadow-[0_0_30px_rgba(2,132,199,0.3)]"
                : "bg-white/90 dark:bg-[#111722]/90 border border-slate-200 dark:border-[#202938] hover:border-[#0284C7]/40 dark:hover:border-[#00F0FF]/40 shadow-lg hover:shadow-[0_0_20px_rgba(2,132,199,0.15)]"
            }`}
            title={state === "disconnected" ? "Tap to speak with MYRAA" : "Tap to pause voice session"}
          >
            {/* Top Prompt / Status label */}
            <div className="flex items-center gap-2 text-xs sm:text-sm font-medium transition-colors">
              <span className={`text-sm sm:text-base transition-transform group-hover:scale-110 ${
                state === "speaking" ? "text-[#8B5CF6]" :
                state === "listening" ? "text-[#0284C7] dark:text-[#00F0FF]" :
                characterState === "thinking" ? "text-[#0284C7] dark:text-[#3B82F6]" :
                "text-slate-800 dark:text-[#F4F7FB] group-hover:text-[#0284C7]"
              }`}>
                🎙
              </span>
              <span className="text-slate-900 dark:text-[#F4F7FB] font-sans tracking-wide">
                {state === "speaking"
                  ? "MYRAA is speaking..."
                  : state === "listening"
                  ? "Listening to you..."
                  : characterState === "thinking"
                  ? "Thinking..."
                  : state === "connecting"
                  ? "Connecting..."
                  : "Talk to MYRAA..."}
              </span>
            </div>

            {/* Bottom State Indicator Pill */}
            <div className="mt-0.5 flex items-center justify-center text-[10px] sm:text-[11px] font-mono">
              {state === "speaking" ? (
                <span className="flex items-center gap-1.5 text-[#8B5CF6] font-semibold tracking-wider">
                  <span className="tracking-tight text-xs font-bold animate-pulse">)))</span>
                  <span>Speaking...</span>
                </span>
              ) : characterState === "thinking" || state === "connecting" ? (
                <span className="flex items-center gap-1.5 text-[#0284C7] dark:text-[#3B82F6] font-semibold tracking-wider">
                  <span className="w-2.5 h-2.5 rounded-full border-2 border-[#0284C7] dark:border-[#3B82F6] border-t-transparent animate-spin" />
                  <span>Thinking...</span>
                </span>
              ) : state === "listening" ? (
                <span className="flex items-center gap-1.5 text-[#0284C7] dark:text-[#00F0FF] font-semibold tracking-wider">
                  <span className="relative flex h-2 w-2">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#0284C7] dark:bg-[#00F0FF] opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-[#0284C7] dark:bg-[#00F0FF]"></span>
                  </span>
                  <span>Listening...</span>
                </span>
              ) : (
                <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-semibold tracking-wider">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shadow-[0_0_6px_#10B981]" />
                  <span>Ready</span>
                </span>
              )}
            </div>
          </button>

          {/* Right Dock Controls: Vision, Screen & Waveform */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0 border-l border-slate-200 dark:border-[#202938] pl-2 sm:pl-3">
            {/* Vision Pill */}
            <button
              onClick={() => setShowVisionModal(true)}
              className={`px-2.5 py-1.5 sm:px-3 sm:py-2 rounded-xl text-xs font-mono transition flex items-center gap-1.5 cursor-pointer ${
                continuousScreenEnabled || isScreenSharing
                  ? "bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-500/40 text-emerald-700 dark:text-emerald-300 font-semibold"
                  : "bg-white/80 dark:bg-[#111722]/80 border border-slate-200 dark:border-[#202938] text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
              }`}
              title="Continuous Vision"
            >
              <Eye size={12} className={continuousScreenEnabled || isScreenSharing ? "text-emerald-500" : "text-slate-500 dark:text-[#8994A6]"} />
              <span className="hidden sm:inline">Vision</span>
            </button>

            {/* Screen Pill */}
            <button
              onClick={isScreenSharing ? stopScreenSharing : startScreenSharing}
              className={`px-2.5 py-1.5 sm:px-3 sm:py-2 rounded-xl text-xs font-mono transition flex items-center gap-1.5 cursor-pointer ${
                isScreenSharing
                  ? "bg-sky-50 dark:bg-[#00F0FF]/15 border border-sky-400 dark:border-[#00F0FF]/40 text-[#0284C7] dark:text-[#00F0FF] font-semibold"
                  : "bg-white/80 dark:bg-[#111722]/80 border border-slate-200 dark:border-[#202938] text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
              }`}
              title="Share Screen"
            >
              <Monitor size={12} className={isScreenSharing ? "text-[#0284C7] dark:text-[#00F0FF] animate-pulse" : "text-slate-500 dark:text-[#8994A6]"} />
              <span className="hidden sm:inline">Screen</span>
            </button>

            {/* Minimalist Waveform visualizer */}
            <div className="hidden sm:flex items-center gap-0.5 h-6 w-10 justify-center pl-1">
              {[10, 20, 14, 24, 16, 8].map((baseH, idx) => {
                let factor = 0.3;
                if (state === "speaking") {
                  factor = 0.3 + Math.sin(Date.now() * 0.02 + idx * 0.9) * 0.7;
                } else if (state === "listening") {
                  factor = 0.2 + Math.sin(Date.now() * 0.01 + idx * 0.5) * 0.4;
                }
                const h = Math.max(3, baseH * factor);
                return (
                  <div
                    key={idx}
                    className={`w-0.5 rounded-full transition-all duration-200 ${
                      state === "speaking" ? "bg-[#8B5CF6]" : state === "listening" ? "bg-[#00F0FF]" : "bg-[#202938]"
                    }`}
                    style={{ height: `${h}px` }}
                  />
                );
              })}
            </div>
          </div>

        </div>

        {/* Floating Error or Reconnect Banner */}
        <AnimatePresence>
          {reconnectStatus && !errorText && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              className="neural-glass-subtle flex items-center gap-2 px-3 py-1.5 rounded-xl border border-amber-500/30 text-amber-300 text-xs font-mono"
            >
              <span className="animate-spin text-amber-400">↻</span>
              <span>Reconnecting {reconnectStatus}…</span>
            </motion.div>
          )}
          {errorText && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              className="neural-glass-elevated flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl border border-rose-500/30 text-rose-300 text-xs font-mono max-w-xl w-full"
            >
              <div className="flex items-center gap-2 overflow-hidden">
                <CircleAlert size={14} className="text-rose-400 shrink-0" />
                <span className="truncate">
                  {errorText.startsWith("REMOTE_AUTH_REQUIRED")
                    ? "Voice streaming on deployed URL requires authorizing this browser once via Control Hub → Cloud Pairing."
                    : errorText}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {errorText.startsWith("REMOTE_AUTH_REQUIRED") && isRemoteHost && (
                  <button
                    onClick={() => {
                      setErrorText(null);
                      setShowControlHub(true);
                    }}
                    className="px-2 py-0.5 rounded-lg bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 hover:bg-indigo-500/30 transition cursor-pointer"
                  >
                    Open Control Hub
                  </button>
                )}
                <button
                  onClick={() => setErrorText(null)}
                  className="text-rose-400 hover:text-white transition cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

      </footer>

      {/* Code Inspector Diff Modal */}
      <AnimatePresence>
        {showCodeDetails && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-md">
            <motion.div
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="neural-glass-elevated p-5 rounded-2xl max-w-lg w-full text-left shadow-2xl border border-[#202938]"
            >
              <div className="flex items-center justify-between pb-3 border-b border-[#202938]">
                <div className="flex items-center gap-2">
                  <Terminal size={16} className="text-[#00F0FF]" />
                  <h4 className="text-xs font-bold font-mono uppercase tracking-wider text-[#F4F7FB]">Workspace Code Inspector</h4>
                </div>
                <button onClick={() => setShowCodeDetails(false)} className="text-[#8994A6] hover:text-white cursor-pointer">
                  <X size={15} />
                </button>
              </div>
              <div className="mt-3 space-y-2 text-xs font-mono">
                <div className="text-[#8994A6]">Target: <span className="text-[#F4F7FB]">{lastCodeChange?.filePath || "frontend/App.tsx"}</span></div>
                <div className="text-[#8994A6]">Status: <span className="text-[#10B981] font-semibold">{lastCodeChange ? `${lastCodeChange.linesChanged} lines modified` : "Synchronized"}</span></div>
                {lastCodeChange?.previewSnippet && (
                  <pre className="mt-2 text-[11px] text-[#F4F7FB] bg-[#05070D]/90 p-3 rounded-xl overflow-x-auto max-h-48 border border-[#202938] leading-relaxed scrollbar-thin">
                    {lastCodeChange.previewSnippet}
                  </pre>
                )}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Holographic Website frame projections */}
      <AnimatePresence>
        {activeProjectorUrl && (
          <ErrorBoundary
            fallbackTitle="Browser Agent Recovered"
            onReset={() => {
              activeProjectorUrlRef.current = null;
              setActiveProjectorUrl(null);
              setBrowserTrigger(null);
            }}
          >
            <BrowserAgent
              url={activeProjectorUrl}
              onClose={() => {
                activeProjectorUrlRef.current = null;
                setActiveProjectorUrl(null);
                setBrowserTrigger(null);
              }}
              actionTrigger={browserTrigger}
            />
          </ErrorBoundary>
        )}
      </AnimatePresence>

      {/* Dynamic Floating Glassmorphic Screen Sharing Control Hub */}
      <AnimatePresence>
        {isScreenSharing && (
          <motion.div
            initial={{ opacity: 0, scale: 0.85, x: 50 }}
            animate={{ opacity: 1, scale: 1, x: 0 }}
            exit={{ opacity: 0, scale: 0.85, x: 50 }}
            className={`absolute bottom-6 md:bottom-10 right-6 md:right-10 z-50 w-72 p-4 rounded-2xl border ${
              isScreenSharingPaused 
                ? "border-amber-300 bg-white/95 text-slate-900 shadow-2xl dark:border-amber-500/20 dark:bg-slate-950/70 dark:text-slate-200" 
                : "border-sky-300 bg-white/95 text-slate-900 shadow-2xl dark:border-cyan-500/20 dark:bg-slate-950/70 dark:text-slate-200"
            } backdrop-blur-2xl shadow-2xl overflow-hidden`}
          >
            {/* Header / Indicator */}
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <div className={`w-2 h-2 rounded-full ${isScreenSharingPaused ? "bg-amber-500 dark:bg-amber-400" : "bg-sky-500 dark:bg-cyan-400 animate-pulse"}`} />
                <span className="text-[10px] font-bold font-mono tracking-widest text-slate-800 dark:text-slate-200">
                  {isScreenSharingPaused ? "SCREEN VISION PAUSED" : "SCREEN VISION ACTIVE"}
                </span>
              </div>
              <button 
                onClick={stopScreenSharing}
                className="text-slate-400 hover:text-slate-800 dark:hover:text-white transition-colors duration-150 p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-white/5 cursor-pointer"
                title="Stop Sharing"
              >
                <X size={14} />
              </button>
            </div>

            {/* Smart Video PIP Preview Holder */}
            <div className="relative aspect-video w-full rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-white/5 mb-3 flex items-center justify-center group select-none">
              <video
                ref={(el) => {
                  if (el && screenStreamRef.current && el.srcObject !== screenStreamRef.current) {
                    el.srcObject = screenStreamRef.current;
                    el.muted = true;
                    el.play().catch(err => console.log("Mini preview stream play issue:", err));
                  }
                }}
                className={`w-full h-full object-cover transition-opacity duration-300 ${
                  isScreenSharingPaused ? "opacity-30 blur-sm" : "opacity-90"
                }`}
                autoPlay
                playsInline
                muted
              />

              {isScreenSharingPaused && (
                <div className="absolute inset-0 flex items-center justify-center">
                  <span className="text-[10px] uppercase tracking-widest font-mono text-amber-700 dark:text-amber-400 font-bold px-2 py-1 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/20 rounded-md">
                    Transmission Paused
                  </span>
                </div>
              )}
              
              {!isScreenSharingPaused && screenVisionMode && (
                <div className="absolute top-2 left-2 flex items-center gap-1.5 px-2 py-0.5 rounded bg-sky-100/90 dark:bg-cyan-950/50 border border-sky-300 dark:border-cyan-400/20 text-[9px] font-mono text-sky-800 dark:text-cyan-300">
                  <span className="w-1.5 h-1.5 bg-sky-500 dark:bg-cyan-400 rounded-full animate-ping" />
                  <span>Streaming FPS: 0.5</span>
                </div>
              )}
            </div>

            {/* Quick Action Control Strip */}
            <div className="flex items-center justify-between gap-1.5 mb-2.5">
              {isScreenSharingPaused ? (
                <button
                  onClick={resumeScreenSharing}
                  className="flex-1 py-1.5 px-2 bg-sky-50 hover:bg-sky-100 border border-sky-200 dark:bg-cyan-500/10 dark:hover:bg-cyan-500/20 dark:border-cyan-500/20 rounded-lg text-xs font-mono font-semibold text-sky-700 dark:text-cyan-300 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                  title="Resume Streaming Feed"
                >
                  <Play size={10} />
                  <span>Resume</span>
                </button>
              ) : (
                <button
                  onClick={pauseScreenSharing}
                  className="flex-1 py-1.5 px-2 bg-amber-50 hover:bg-amber-100 border border-amber-200 dark:bg-amber-500/10 dark:hover:bg-amber-500/20 dark:border-amber-500/20 rounded-lg text-xs font-mono font-semibold text-amber-700 dark:text-amber-300 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                  title="Pause Streaming Feed"
                >
                  <Pause size={10} />
                  <span>Pause</span>
                </button>
              )}

              <button
                onClick={switchScreenShare}
                className="py-1.5 px-2 bg-slate-100 hover:bg-slate-200 border border-slate-200 text-slate-700 hover:text-slate-900 dark:bg-white/5 dark:hover:bg-white/10 dark:border-white/10 dark:text-slate-300 dark:hover:text-white rounded-lg text-xs font-mono flex items-center justify-center gap-1 transition-all cursor-pointer"
                title="Choose Another Screen or Window"
              >
                <RefreshCw size={11} />
                <span>Switch</span>
              </button>

              <button
                onClick={stopScreenSharing}
                className="py-1.5 px-2 bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 dark:bg-rose-500/10 dark:hover:bg-rose-500/20 dark:border-rose-500/20 dark:text-rose-400 rounded-lg text-xs font-mono flex items-center justify-center gap-1 transition-all cursor-pointer hover:scale-[1.02] active:scale-[0.98]"
                title="Terminate Stream"
              >
                <Square size={9} />
                <span>Stop</span>
              </button>
            </div>

            {/* Core Mode Configuration Toggle */}
            <div className="pt-2 border-t border-slate-200 dark:border-white/5 flex items-center justify-between text-left">
              <div className="flex flex-col">
                <span className="text-[10px] font-bold font-mono text-slate-800 dark:text-slate-200">SCREEN VISION MODE</span>
                <span className="text-[8px] text-slate-500 dark:text-slate-400 uppercase font-mono max-w-[150px]">Gemini Auto-Analysis</span>
              </div>
              <button
                onClick={() => setScreenVisionMode(!screenVisionMode)}
                className={`w-10 h-5 rounded-full p-0.5 transition-colors duration-200 focus:outline-none cursor-pointer ${
                  screenVisionMode ? "bg-sky-500 dark:bg-cyan-500" : "bg-slate-300 dark:bg-white/10"
                }`}
              >
                <div
                  className={`bg-white w-4 h-4 rounded-full shadow-md transform duration-200 ease-in-out ${
                    screenVisionMode ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Recollections sliding core panel */}
      <ErrorBoundary fallbackTitle="Recollections Database Recovered">
        <MemoryDashboard
          isOpen={showMemoryDashboard}
          onClose={() => setShowMemoryDashboard(false)}
          memories={memories}
          onAddMemory={handleAddManualMemory}
          onDeleteMemory={handleDeleteMemory}
          onUpdateMemory={handleUpdateMemory}
          getAuthHeaders={getAuthHeaders}
          onRefreshMemories={refreshMemories}
          themeColor={themeColor}
        />
      </ErrorBoundary>

      {/* Phase 5B: Projects sliding core panel */}
      <ErrorBoundary fallbackTitle="Projects Dashboard Recovered">
        <ProjectsDashboard
          isOpen={showProjectsDashboard}
          onClose={() => setShowProjectsDashboard(false)}
          themeColor={themeColor}
        />
      </ErrorBoundary>

      {/* V2: Settings sliding core panel */}
      <ErrorBoundary fallbackTitle="Settings Panel Recovered">
        <SettingsPanel
          isOpen={showSettings}
          onClose={() => setShowSettings(false)}
          requestedTab={settingsRequestedTab}
          singleSectionMode={settingsSingleSection}
          settings={settings}
          onChange={handleSettingsChange}
          themeColor={themeColor}
          remoteSession={remoteSession}
          onUnpair={handleUnpairDevice}
          onSessionUpdate={(updated) => setRemoteSession(updated)}
          memories={memories}
          onOpenMemoryDashboard={() => setShowMemoryDashboard(true)}
          onPersonaSaved={() => {
            fetch("/api/voice/personality")
              .then((r) => (r.ok ? r.json() : null))
              .then((data) => {
                if (data?.ok && data?.voice) {
                  setVoiceProsody({
                    mode: data.voice.mode,
                    voicePreset: data.voice.voicePreset,
                    rate: data.voice.rateMultiplier,
                    pitch: data.voice.pitchMultiplier,
                    warmth: data.voice.warmth,
                    locale: data.voice.locale,
                  });
                }
              })
              .catch(() => {});
          }}
        />
      </ErrorBoundary>

      {/* Phase 4: Light Theme Chat Interface */}
      <ErrorBoundary fallbackTitle="Chat Interface Recovered">
        <ChatInterface
          isOpen={showChat}
          onClose={() => setShowChat(false)}
          messages={chatMessages}
          onClearMessages={() =>
            setChatMessages([
              {
                id: "greeting",
                role: "model",
                content: "Conversation cleared. How can I help you next?",
                timestamp: Date.now(),
              },
            ])
          }
          sessionState={state}
          characterState={characterState}
          onToggleVoice={handleToggleConnection}
          onSendMessage={(text, attachments) => handleSendTextMessage(undefined, text, attachments)}
          themeColor={themeColor}
          voiceProsody={voiceProsody}
          onOpenVision={() => setShowVisionModal(true)}
          onOpenMemory={() => setShowMemoryDashboard(true)}
        />
      </ErrorBoundary>

      {/* 11. Research Workspace Modal */}
      <ErrorBoundary fallbackTitle="Research Workspace Recovered">
        <ResearchWorkspace
          isOpen={showResearchWorkspace}
          onClose={() => setShowResearchWorkspace(false)}
          themeColor={themeColor}
        />
      </ErrorBoundary>

      {/* 12. Agent Workspace Modal */}
      <ErrorBoundary fallbackTitle="Agent Workspace Recovered">
        <AgentWorkspace
          isOpen={showAgentWorkspace}
          onClose={() => setShowAgentWorkspace(false)}
          themeColor={themeColor}
        />
      </ErrorBoundary>

      {/* 13. Vision Modal (Native Screen Share Controller) */}
      <ErrorBoundary fallbackTitle="Vision Modal Recovered">
        <VisionModal
          isOpen={showVisionModal}
          onClose={() => setShowVisionModal(false)}
          isScreenSharing={isScreenSharing}
          continuousScreenEnabled={continuousScreenEnabled}
          currentApp={liveContext.app || "Chrome"}
          onStartShare={async () => {
            setShowVisionModal(false);
            await startScreenSharing();
          }}
          onStopShare={() => {
            stopScreenSharing();
          }}
        />
      </ErrorBoundary>

      {/* Phase 9/10 Production UX Control Hub Modal */}
      <ErrorBoundary fallbackTitle="Production Control Hub Recovered">
        <ProductionControlHubModal
          isOpen={showControlHub}
          onClose={() => setShowControlHub(false)}
          defaultSurface="desktop"
          getAuthHeaders={getAuthHeaders}
          onOpenCloudPairing={
            isRemoteHost && !remoteSession
              ? () => {
                  setShowControlHub(false);
                  setShowCloudPairing(true);
                }
              : undefined
          }
        />
      </ErrorBoundary>

      {/* Cloud Remote Companion Authentication Modal (opened only from Control Hub pairing) */}
      {isRemoteHost && (
        <CloudPairingModal
          isOpen={showCloudPairing && !remoteSession}
          onClose={() => setShowCloudPairing(false)}
          onPairSuccess={(sess) => {
            setRemoteSession(sess);
            setShowCloudPairing(false);
            if (sessionRef.current) {
              sessionRef.current.setToken(sess.token || sess.accessToken || "");
            }
          }}
          onOpenControlHub={() => setShowControlHub(true)}
        />
      )}

      {/* 14. Project Decision Human Confirmation Modal (SEC-P3-R1.2-03 + SEC-P3-R1.3-01) */}
      <DecisionConfirmationModal
        data={pendingConfirmation}
        connectionError={confirmationError}
        onConfirm={(decisionId, projectId, token) => {
          const sent = Boolean(sessionRef.current?.confirmDecision(decisionId, projectId, token));
          const outcome = evaluateConfirmationActionSend("confirm", sent);
          if (!outcome.shouldCloseModal) {
            setConfirmationError(outcome.errorMessage);
            setErrorText(outcome.errorMessage);
            return;
          }
          setConfirmationError(null);
          setPendingConfirmation(null);
        }}
        onReject={(decisionId, projectId, token) => {
          const sent = Boolean(sessionRef.current?.rejectDecision(decisionId, projectId, token));
          const outcome = evaluateConfirmationActionSend("reject", sent);
          if (!outcome.shouldCloseModal) {
            setConfirmationError(outcome.errorMessage);
            setErrorText(outcome.errorMessage);
            return;
          }
          setConfirmationError(null);
          setPendingConfirmation(null);
        }}
        onDismiss={() => setPendingConfirmation(null)}
      />
    </div>
  );
}
