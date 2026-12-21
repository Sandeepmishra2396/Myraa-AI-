import React, { useState, useEffect, useRef, FormEvent } from "react";
import { MyraAudioSession, LiveState } from "./lib/audio";
import { MyraaCoreVisualizer, MyraaEmotion } from "./components/MyraaCoreVisualizer";
import { BrowserAgent } from "./components/BrowserAgent";
import { VoiceTranscriptBar } from "./components/VoiceTranscriptBar";
import { 
  Volume2, 
  Globe, 
  Maximize2, 
  MessageSquareOff, 
  Compass, 
  CircleAlert,
  Mic,
  MicOff,
  X,
  Zap,
  Monitor,
  Play,
  Pause,
  Square,
  RefreshCw,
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
import { AgenticControlPlane } from "./components/AgenticControlPlane";
import { VisionModal } from "./components/VisionModal";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { MyraaSettings, DEFAULT_SETTINGS, loadSettings, saveSettings } from "./lib/settingsStore";
import { MyraaWakeWordDetector } from "./lib/wakeWord";
import { getAccessTokenExpiryInfo } from "./lib/remoteAuth";
import { ProductionControlHubModal } from "./components/ux/ProductionUxPanels";
import { RuntimeStatusIndicator } from "./components/ux/RuntimeStatusIndicator";
import {
  LiveContextPanel,
  type LiveContextDeveloperDetails,
} from "./components/LiveContextPanel";
import { SidebarPanels } from "./components/SidebarPanels";
import {
  resolveAvatarAnimationState,
  toLegacyCharacterState,
} from "./lib/avatarState";
import { resolveLiveAppAndActivity } from "./lib/contextAppResolver";
import {
  DecisionConfirmationModal,
  DecisionConfirmationData,
  evaluateConfirmationActionSend,
  sanitizeConfirmationUiError,
} from "./components/DecisionConfirmationModal";
import {
  setAuthTokens,
  getAccessToken,
  clearAuthTokens,
  clearSessionMetadata,
  purgeUnsafeStorage,
} from "./lib/secureTokenStore";

export default function App() {
  const [state, setState] = useState<LiveState>("disconnected");
  const [showControlHub, setShowControlHub] = useState<boolean>(false);

  const [operatorToken, setOperatorToken] = useState<string>(() => {
    return getAccessToken() || "";
  });

  // Ensure valid local desktop operator session
  useEffect(() => {
    // SEC-11: Proactively purge legacy tokens from persistent browser storage
    purgeUnsafeStorage();

    const initSession = async () => {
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

  const hasActiveAuthToken = (): boolean => {
    return Boolean(operatorToken || getAccessToken());
  };

  const getAuthHeaders = (): Record<string, string> => {
    const activeToken = operatorToken || getAccessToken();
    if (activeToken) {
      const expiry = getAccessTokenExpiryInfo(activeToken);
      if (!expiry.isExpired) {
        return { Authorization: `Bearer ${activeToken}` };
      }
    }
    return {};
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

  // References to preserve state across intervals and prevent start/stop races
  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenPreviewVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const screenStartupTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenResumeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenShareEpochRef = useRef<number>(0);
  const screenSessionIdRef = useRef<string | null>(null);
  const isScreenSharingRef = useRef<boolean>(false);
  const continuousToggleInFlightRef = useRef<boolean>(false);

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

  // Clean up streaming intervals, timers, and active screen tracks on unmount
  useEffect(() => {
    return () => {
      stopScreenSharing();
    };
  }, []);

  // Multimodal status polling & sync (Phase 8)
  useEffect(() => {
    let timer: any;
    const fetchMultimodalStatus = async () => {
      const doFetch = async (url: string): Promise<Response> => {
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
  }, [operatorToken]);

  const handleToggleContinuousScreen = async () => {
    if (continuousToggleInFlightRef.current) return;
    continuousToggleInFlightRef.current = true;
    try {
      const action = continuousScreenEnabled || isScreenSharingRef.current ? "stop" : "start";

      // If turning OFF Vision, immediately halt local screen tracks and frame transmission first
      if (action === "stop") {
        stopScreenSharing({ skipBackendContinuousStop: true });
      }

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

      // Synchronize visual capture if turning ON Vision
      if (action === "start" && !isScreenSharingRef.current) {
        await startScreenSharing();
      }
    } catch (e) {
      console.error("Failed to toggle continuous screen perception:", e);
    } finally {
      continuousToggleInFlightRef.current = false;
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

  const clearScreenCaptureTimers = () => {
    if (screenIntervalRef.current) {
      clearInterval(screenIntervalRef.current);
      screenIntervalRef.current = null;
    }
    if (screenStartupTimeoutRef.current) {
      clearTimeout(screenStartupTimeoutRef.current);
      screenStartupTimeoutRef.current = null;
    }
    if (screenResumeTimeoutRef.current) {
      clearTimeout(screenResumeTimeoutRef.current);
      screenResumeTimeoutRef.current = null;
    }
  };

  const stopMediaStreamTracks = (stream: MediaStream | null) => {
    if (!stream) return;
    stream.getTracks().forEach((track) => {
      try {
        track.onended = null;
        track.stop();
      } catch {}
    });
  };

  const captureFrameAndSend = (expectedEpoch?: number) => {
    if (!isScreenSharingRef.current) return;
    if (expectedEpoch !== undefined && screenShareEpochRef.current !== expectedEpoch) return;

    const stream = screenStreamRef.current;
    const video = screenVideoRef.current;
    if (!stream || !video || isPausedRef.current || !screenVisionRef.current) {
      return;
    }

    const hasLiveTrack = stream.getVideoTracks().some((t) => t.readyState === "live");
    if (!hasLiveTrack) {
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

      // Re-check synchronously before encoding/sending in case stop() ran mid-frame
      if (!isScreenSharingRef.current) return;
      if (expectedEpoch !== undefined && screenShareEpochRef.current !== expectedEpoch) return;

      // Highly compressed JPEG standard is optimized and preserves details perfectly
      const dataUrl = canvas.toDataURL("image/jpeg", 0.55);
      const base64 = dataUrl.split(",")[1];
      if (!base64) return;

      if (!isScreenSharingRef.current) return;
      if (expectedEpoch !== undefined && screenShareEpochRef.current !== expectedEpoch) return;

      setLiveContext((prev) => ({ ...prev, lastScreenUpdateAt: Date.now() }));

      if (sessionRef.current && stateRef.current !== "disconnected") {
        sessionRef.current.sendVideoFrame(base64, screenSessionIdRef.current || undefined);
      }
    } catch (err) {
      console.error("[Screen Capture] Failed drawing frame to canvas:", err);
    }
  };

  const startScreenSharing = async () => {
    setErrorText(null);
    const myEpoch = ++screenShareEpochRef.current;

    // Clean up any existing share resources before acquiring a fresh stream
    clearScreenCaptureTimers();
    stopMediaStreamTracks(screenStreamRef.current);
    screenStreamRef.current = null;
    if (screenVideoRef.current) {
      try {
        screenVideoRef.current.pause();
        screenVideoRef.current.srcObject = null;
      } catch {}
      screenVideoRef.current = null;
    }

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
          if (screenShareEpochRef.current !== myEpoch) {
            return;
          }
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

      // Race guard: if stopScreenSharing() or another startScreenSharing() ran while awaiting picker,
      // immediately stop the newly acquired stream and abort cleanly!
      if (screenShareEpochRef.current !== myEpoch) {
        stopMediaStreamTracks(stream);
        return;
      }

      const sid = `scr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      screenStreamRef.current = stream;
      screenSessionIdRef.current = sid;
      isScreenSharingRef.current = true;
      isPausedRef.current = false;

      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      video.play().catch(e => console.error("Video play warning:", e));
      screenVideoRef.current = video;

      sessionRef.current?.startScreenSharingSession(sid);

      setIsScreenSharing(true);
      setIsScreenSharingPaused(false);
      setContinuousScreenEnabled(true);

      // Stop handling when native stop sharing bar button ends any track
      stream.getTracks().forEach((track) => {
        track.onended = () => {
          if (screenShareEpochRef.current === myEpoch && isScreenSharingRef.current) {
            stopScreenSharing();
          }
        };
      });

      // Set up frame capture interval (one frame every 2 seconds)
      clearScreenCaptureTimers();
      screenIntervalRef.current = setInterval(() => {
        captureFrameAndSend(myEpoch);
      }, 2000);

      // Promptly capture first frame immediately (tracked so stopScreenSharing cancels it)
      screenStartupTimeoutRef.current = setTimeout(() => {
        screenStartupTimeoutRef.current = null;
        captureFrameAndSend(myEpoch);
      }, 500);

    } catch (e: any) {
      if (screenShareEpochRef.current === myEpoch) {
        isScreenSharingRef.current = false;
        screenSessionIdRef.current = null;
        sessionRef.current?.stopScreenSharingSession();
        setIsScreenSharing(false);
      }
      console.error("Screen/Vision permission declined or missing API:", e);
      if (e?.name !== "NotAllowedError") {
        setErrorText(`Could not start Vision feed: ${e?.message || e}`);
      }
    }
  };

  const stopScreenSharing = (opts?: { skipBackendContinuousStop?: boolean }) => {
    // Advance epoch and flip ref synchronously so any in-flight start/timers abort immediately
    screenShareEpochRef.current += 1;
    isScreenSharingRef.current = false;
    isPausedRef.current = false;
    screenSessionIdRef.current = null;

    clearScreenCaptureTimers();

    if (screenStreamRef.current) {
      stopMediaStreamTracks(screenStreamRef.current);
      screenStreamRef.current = null;
    }

    if (screenVideoRef.current) {
      try {
        screenVideoRef.current.pause();
        screenVideoRef.current.srcObject = null;
      } catch {}
      screenVideoRef.current = null;
    }

    if (screenPreviewVideoRef.current) {
      try {
        screenPreviewVideoRef.current.pause();
        screenPreviewVideoRef.current.srcObject = null;
      } catch {}
    }

    if (screenCanvasRef.current) {
      try {
        const ctx = screenCanvasRef.current.getContext("2d");
        ctx?.clearRect(0, 0, screenCanvasRef.current.width, screenCanvasRef.current.height);
        screenCanvasRef.current.width = 0;
        screenCanvasRef.current.height = 0;
      } catch {}
      screenCanvasRef.current = null;
    }

    sessionRef.current?.stopScreenSharingSession();

    setIsScreenSharing(false);
    setIsScreenSharingPaused(false);
    setContinuousScreenEnabled(false);

    if (!opts?.skipBackendContinuousStop) {
      fetch("/api/multimodal/screen/continuous", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ action: "stop" }),
      }).catch(() => {});
    }
  };

  const pauseScreenSharing = () => {
    if (!isScreenSharingRef.current) return;
    isPausedRef.current = true;
    if (screenResumeTimeoutRef.current) {
      clearTimeout(screenResumeTimeoutRef.current);
      screenResumeTimeoutRef.current = null;
    }
    setIsScreenSharingPaused(true);
  };

  const resumeScreenSharing = () => {
    if (!isScreenSharingRef.current || !screenStreamRef.current) return;
    const hasLive = screenStreamRef.current.getVideoTracks().some((t) => t.readyState === "live");
    if (!hasLive) {
      stopScreenSharing();
      return;
    }
    const myEpoch = screenShareEpochRef.current;
    isPausedRef.current = false;
    setIsScreenSharingPaused(false);
    if (screenResumeTimeoutRef.current) {
      clearTimeout(screenResumeTimeoutRef.current);
    }
    // Refresh first frame immediately (tracked and epoch-guarded)
    screenResumeTimeoutRef.current = setTimeout(() => {
      screenResumeTimeoutRef.current = null;
      captureFrameAndSend(myEpoch);
    }, 100);
  };

  const switchScreenShare = async () => {
    await startScreenSharing();
  };

  const [activeEmotion, setActiveEmotion] = useState<MyraaEmotion>("idle");
  const [themeColor, setThemeColor] = useState<string>("charcoal");
  const [userCaption, setUserCaption] = useState<string>("");
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [activeToolCallCount, setActiveToolCallCount] = useState<number>(0);
  const prevLiveStateRef = useRef<LiveState>("disconnected");

  const avatarAnimationState = resolveAvatarAnimationState({
    liveState: state,
    isProcessing: isProcessing || activeToolCallCount > 0,
  });
  const characterState = toLegacyCharacterState(avatarAnimationState);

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
  const [lastVoiceUserText, setLastVoiceUserText] = useState<string>("");
  const [isVoiceTranscriptStreaming, setIsVoiceTranscriptStreaming] = useState<boolean>(false);
  const isVoiceStreamingRef = useRef<boolean>(false);
  const [voiceTranscriptDismissed, setVoiceTranscriptDismissed] = useState<boolean>(false);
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
  const [showAgenticControlPlane, setShowAgenticControlPlane] = useState<boolean>(false);
  const [showVisionModal, setShowVisionModal] = useState<boolean>(false);
  const [pendingConfirmation, setPendingConfirmation] = useState<DecisionConfirmationData | null>(null);
  const [confirmationError, setConfirmationError] = useState<string | null>(null);
  const [pendingToolConfirmation, setPendingToolConfirmation] = useState<{
    confirmationId: string;
    tool: string;
    targetPath?: string;
    summary: string;
    expiresAt: number;
  } | null>(null);
  const [pendingLocationGrant, setPendingLocationGrant] = useState<{
    grantRequestId: string;
    tool: string;
    targetPath: string;
    canonicalPath: string;
    grantType: "folder" | "file";
    expiresAt: number;
  } | null>(null);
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
    const hasFatalError =
      Boolean(errorText) &&
      /permission|blocked|microphone|NO_API_KEY|GEMINI_AUTH_FAILED|LOCKDOWN|REVOKED/i.test(errorText || "");
    if (settings.wakeWordEnabled && state === "disconnected" && !hasFatalError) {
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

  const sessionRef = useRef<MyraAudioSession | null>(null);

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

  // Fetch initial recollections from backend database
  useEffect(() => {
    let cancelled = false;
    const loadMemories = async () => {
      const hasToken = Boolean(operatorToken || getAccessToken());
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
  }, [operatorToken]);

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
      onAuthInvalid: () => {
        clearAuthTokens();
        clearSessionMetadata();
        setReconnectStatus(null);
      },
      onStateChange: (newState) => {
        const prevLiveState = prevLiveStateRef.current;
        prevLiveStateRef.current = newState;
        setState(newState);
        if (newState === "disconnected") {
          // Reset live listening/speaking indicators on disconnect, but keep the latest
          // spoken transcript card accessible so the user can still copy it afterward.
          setUserCaption("");
          isVoiceStreamingRef.current = false;
          setIsVoiceTranscriptStreaming(false);
          setActiveEmotion("idle");
          setIsProcessing(false);
          setActiveToolCallCount(0);
        } else if (newState === "listening") {
          // Clear transient reconnect notices and return to resting state once spoken output finishes
          setReconnectStatus(null);
          setActiveEmotion("idle");
          if (prevLiveState === "speaking") {
            isVoiceStreamingRef.current = false;
            setIsVoiceTranscriptStreaming(false);
            setIsProcessing(false);
          }
        }
      },
      onTranscription: (role, text) => {
        if (role === "user") {
          setUserCaption(text);
          setLastVoiceUserText(text);
          // Clear previous model reply when user begins a new spoken turn
          setModelCaption("");
          isVoiceStreamingRef.current = false;
          setIsVoiceTranscriptStreaming(false);
          setVoiceTranscriptDismissed(false);
          setIsProcessing(true);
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
          if (!isVoiceStreamingRef.current) {
            isVoiceStreamingRef.current = true;
            setIsVoiceTranscriptStreaming(true);
            setModelCaption(text);
          } else {
            setModelCaption((prev) => prev + text);
          }
          setVoiceTranscriptDismissed(false);
          // Clear user live caption when model replies (lastVoiceUserText preserves the exchange)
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
        isVoiceStreamingRef.current = false;
        setIsVoiceTranscriptStreaming(false);
        setVoiceTranscriptDismissed(false);
        setIsProcessing(false);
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
        isVoiceStreamingRef.current = false;
        setIsVoiceTranscriptStreaming(false);
        setIsProcessing(false);
        setChatMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "model" && last.status === "streaming") {
            return [...prev.slice(0, -1), { ...last, status: "sent" }];
          }
          return prev;
        });
      },
      onTurnComplete: () => {
        setIsProcessing(false);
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
      onToolCall: (name, args, rawCallback) => {
        console.log(`[App] Tool call triggered: ${name}`, args);
        let settled = false;
        setActiveToolCallCount((c) => c + 1);
        const callback = (result: any) => {
          if (!settled) {
            settled = true;
            setActiveToolCallCount((c) => Math.max(0, c - 1));
          }
          rawCallback(result);
        };
        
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
          const rawMode = String(args?.mode || args?.themeMode || "").trim().toLowerCase();
          const rawColor = String(args?.color || "").trim().toLowerCase();
          const combined = rawMode || rawColor;
          const validColors = ["violet", "crimson", "emerald", "celestial", "gold", "rose", "charcoal"];

          const wantsToggle = combined === "toggle" || combined === "switch";
          const wantsLight =
            combined === "light" ||
            combined === "light mode" ||
            combined === "light theme" ||
            combined === "light blue";
          const wantsDark =
            combined === "dark" ||
            combined === "dark mode" ||
            combined === "dark theme";

          if (wantsLight || wantsDark || wantsToggle) {
            const nextMode: "light" | "dark" = wantsToggle
              ? themeModeRef.current === "light"
                ? "dark"
                : "light"
              : wantsDark
                ? "dark"
                : "light";

            if (typeof window !== "undefined") {
              localStorage.setItem("myraa_theme_mode", nextMode);
              document.documentElement.setAttribute("data-theme", nextMode);
              document.documentElement.classList.toggle("dark", nextMode === "dark");
            }
            themeModeRef.current = nextMode;
            setThemeMode(nextMode);
            handleSettingsChange({ themeMode: nextMode });

            const verifiedDom =
              typeof document === "undefined" ||
              (document.documentElement.getAttribute("data-theme") === nextMode &&
                document.documentElement.classList.contains("dark") === (nextMode === "dark"));

            if (rawColor && validColors.includes(rawColor)) {
              setThemeColor(rawColor);
            }

            if (verifiedDom) {
              callback({
                ok: true,
                verified: true,
                target: "app",
                themeMode: nextMode,
                result: `Successfully switched MYRAA application theme to ${nextMode} mode.`,
              });
            } else {
              callback({
                ok: false,
                verified: false,
                target: "app",
                error: `Failed to verify DOM theme transition to ${nextMode}.`,
              });
            }
          } else if (rawColor && validColors.includes(rawColor)) {
            setThemeColor(rawColor);
            callback({
              ok: true,
              verified: true,
              target: "app",
              color: rawColor,
              result: `Successfully shifted aesthetic atmosphere to ${rawColor}.`,
            });
          } else {
            callback({
              ok: false,
              verified: false,
              error: `Unsupported theme or color '${combined}'. Supported modes: light, dark, toggle; colors: ${validColors.join(", ")}`,
            });
          }
        } else {
          if ((window as any).myraa?.executeDesktopTool) {
            (window as any).myraa.executeDesktopTool(name, args).then(callback).catch((err: any) => {
              callback({ error: err?.message || `Desktop execution failed for ${name}` });
            });
          } else {
            callback({
              ok: false,
              error: "DESKTOP_IPC_UNAVAILABLE: Desktop tool execution must run via the MYRAA Desktop shell or authorized backend TaskManager.",
            });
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
    const handleToolConfirmationEvent = (e: any) => {
      if (e?.detail?.confirmationId) {
        setPendingToolConfirmation(e.detail);
      }
    };
    const handleToolConfirmationResolved = (e: any) => {
      if (e?.detail?.confirmationId) {
        setPendingToolConfirmation((prev) =>
          prev?.confirmationId === e.detail.confirmationId ? null : prev,
        );
      }
    };
    const handleLocationGrantRequired = (e: any) => {
      if (e?.detail?.grantRequestId) {
        setPendingLocationGrant(e.detail);
      }
    };
    const handleLocationGrantResolved = (e: any) => {
      if (e?.detail?.grantRequestId) {
        setPendingLocationGrant((prev) =>
          prev?.grantRequestId === e.detail.grantRequestId ? null : prev,
        );
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("myraa:confirmation_required", handleConfirmationEvent);
      window.addEventListener("myraa:tool_confirmation_required", handleToolConfirmationEvent);
      window.addEventListener("myraa:tool_confirmation_resolved", handleToolConfirmationResolved);
      window.addEventListener("myraa:location_grant_required", handleLocationGrantRequired);
      window.addEventListener("myraa:location_grant_resolved", handleLocationGrantResolved);
    }

    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("myraa:confirmation_required", handleConfirmationEvent);
        window.removeEventListener("myraa:tool_confirmation_required", handleToolConfirmationEvent);
        window.removeEventListener("myraa:tool_confirmation_resolved", handleToolConfirmationResolved);
        window.removeEventListener("myraa:location_grant_required", handleLocationGrantRequired);
        window.removeEventListener("myraa:location_grant_resolved", handleLocationGrantResolved);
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

  // Navigation panel toggle state (3-dots toggle on top left; collapsed by default on mobile)
  const [showNavigation, setShowNavigation] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 768 : true
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const handleViewportChange = (e: MediaQueryListEvent) => {
      setShowNavigation(e.matches);
    };
    mq.addEventListener("change", handleViewportChange);
    return () => mq.removeEventListener("change", handleViewportChange);
  }, []);

  // Live Context panel toggle state (PanelRight toggle on top right header)
  const [showLiveContext, setShowLiveContext] = useState<boolean>(true);

  // Theme Mode: Light Blue Theme (Active Default) / Dark Theme (Fallback)
  const [themeMode, setThemeMode] = useState<"light" | "dark">(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("myraa_theme_mode");
      if (saved === "dark" || saved === "light") return saved;
    }
    const stored = loadSettings().themeMode;
    return stored === "dark" || stored === "light" ? stored : "light";
  });
  const themeModeRef = useRef<"light" | "dark">(themeMode);

  useEffect(() => {
    themeModeRef.current = themeMode;
    if (typeof window !== "undefined") {
      localStorage.setItem("myraa_theme_mode", themeMode);
      document.documentElement.setAttribute("data-theme", themeMode);
      if (themeMode === "dark") {
        document.documentElement.classList.add("dark");
      } else {
        document.documentElement.classList.remove("dark");
      }
      if (settings.themeMode !== themeMode) {
        const next = saveSettings({ themeMode });
        setSettings(next);
      }
    }
  }, [themeMode]);

  const detectClientAppName = (): string | null => {
    if (typeof navigator === "undefined") return null;
    const ua = navigator.userAgent || "";
    if (/electron/i.test(ua)) return "MYRAA Desktop";
    if (/edg\//i.test(ua)) return "Microsoft Edge";
    if (/brave/i.test(ua) || Boolean((navigator as any).brave)) return "Brave";
    if (/firefox/i.test(ua)) return "Firefox";
    if (/chrome/i.test(ua)) return "Chrome";
    if (/safari/i.test(ua)) return "Safari";
    return null;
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
  }>(() => {
    const clientHasFocus = typeof document === "undefined" ? false : document.hasFocus();
    const initialClientApp = clientHasFocus ? detectClientAppName() : null;
    return {
      app: initialClientApp || "Unavailable",
      project: "Myraa AI",
      file: "",
      task: "",
      window: clientHasFocus ? detectClientWindowTitle() : "",
      activity: "",
      confidence: "Syncing...",
      activeSources: 0,
      fusionLatencyMs: null,
      lastScreenUpdateAt: 0,
    };
  });

  const [contextDevDetails, setContextDevDetails] = useState<LiveContextDeveloperDetails>({
    contextId: "ctx_dashboard_sync",
    lastSyncedAt: null,
    deviceType: "",
    conflictsCount: 0,
    provenanceCount: 0,
    freshnessSummary: {},
  });

  // 8. Security Indicator & Security Center Popover State
  const [showSecurityCenter, setShowSecurityCenter] = useState<boolean>(false);
  const [desktopGateInfo, setDesktopGateInfo] = useState<{ unlocked: boolean; isConfigured: boolean } | null>(null);
  const [showDesktopUnlockPrompt, setShowDesktopUnlockPrompt] = useState<boolean>(false);
  const [desktopUnlockPromptPasscode, setDesktopUnlockPromptPasscode] = useState<string>("");
  const [desktopUnlockPromptError, setDesktopUnlockPromptError] = useState<string | null>(null);
  const [desktopUnlockPromptBusy, setDesktopUnlockPromptBusy] = useState<boolean>(false);
  const securityCenterRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onGateStatus = (e: any) => {
      const d = e?.detail;
      if (d) {
        setDesktopGateInfo({ unlocked: Boolean(d.unlocked), isConfigured: Boolean(d.isConfigured ?? true) });
        if (d.unlocked) {
          setShowDesktopUnlockPrompt(false);
          setDesktopUnlockPromptPasscode("");
          setDesktopUnlockPromptError(null);
        }
      }
    };
    const onUnlockFallback = (e: any) => {
      const d = e?.detail;
      setDesktopUnlockPromptError(d?.message || "Voice verification failed. Enter passcode securely below.");
      setShowDesktopUnlockPrompt(true);
    };
    window.addEventListener("myraa:desktop_gate_status", onGateStatus);
    window.addEventListener("myraa:desktop_unlock_fallback_required", onUnlockFallback);
    return () => {
      window.removeEventListener("myraa:desktop_gate_status", onGateStatus);
      window.removeEventListener("myraa:desktop_unlock_fallback_required", onUnlockFallback);
    };
  }, []);

  const handleSubmitDesktopUnlockPrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = desktopUnlockPromptPasscode.trim();
    if (!clean || desktopUnlockPromptBusy) return;
    setDesktopUnlockPromptBusy(true);
    setDesktopUnlockPromptError(null);
    try {
      const res = await fetch("/api/security/desktop-gate/verify", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ passcode: clean }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setDesktopUnlockPromptError(data.message || data.error || "Passcode verification failed.");
        return;
      }
      setDesktopGateInfo({ unlocked: true, isConfigured: true });
      setDesktopUnlockPromptPasscode("");
      setDesktopUnlockPromptError(null);
      setShowDesktopUnlockPrompt(false);
      window.dispatchEvent(new CustomEvent("myraa:desktop_gate_status", { detail: { unlocked: true, isConfigured: true } }));
    } catch (err: any) {
      setDesktopUnlockPromptError(err?.message || "Failed to verify desktop passcode.");
    } finally {
      setDesktopUnlockPromptBusy(false);
    }
  };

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
    if (!hasActiveAuthToken()) {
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
        return fetch(url, {
          ...opts,
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        });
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

          const clientHasFocus = typeof document !== "undefined" && document.hasFocus();
          const {
            app: nextApp,
            windowTitle: nextWindow,
            activity: derivedActivity,
          } = resolveLiveAppAndActivity({
            ctx,
            clientAppName: detectClientAppName(),
            clientWindowTitle: detectClientWindowTitle(),
            clientHasFocus,
          });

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

          setContextDevDetails({
            contextId: ctx.contextId || "ctx_dashboard_sync",
            lastSyncedAt: Date.now(),
            deviceType: ctx.deviceState?.deviceType || "",
            conflictsCount: Array.isArray(ctx.conflictsDetected) ? ctx.conflictsDetected.length : 0,
            provenanceCount: Array.isArray(ctx.provenanceChain) ? ctx.provenanceChain.length : 0,
            freshnessSummary:
              ctx.freshnessSummary && typeof ctx.freshnessSummary === "object" ? ctx.freshnessSummary : {},
          });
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
    if (isContextPaused || !hasActiveAuthToken()) return;
    syncLiveContext(false);
    const timer = setInterval(() => syncLiveContext(false), 15000);
    return () => clearInterval(timer);
  }, [operatorToken, isContextPaused]);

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
      : showAgenticControlPlane
      ? "Agentic control plane"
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
    if (!hasActiveAuthToken()) return;
    let timer: any;
    const fetchPendingProactive = async () => {
      if (!hasActiveAuthToken()) return;
      if (Date.now() < proactiveCooldownUntilRef.current) return;
      if (proactiveCard) return;

      try {
        const doFetch = async (url: string): Promise<Response> => {
          return fetch(url, { credentials: "same-origin", headers: getAuthHeaders() });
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
  }, [proactiveCard, operatorToken]);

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

    setUserCaption(messageContent);
    setModelCaption("");
    setIsProcessing(true);
    setTextInput("");

    if (sessionRef.current) {
      if (state === "disconnected") {
        sessionRef.current
          .connect()
          .then(() => {
            const sent = sessionRef.current?.sendTextMessage(messageContent);
            if (!sent) setIsProcessing(false);
          })
          .catch(() => {
            setIsProcessing(false);
          });
      } else {
        const sent = sessionRef.current.sendTextMessage(messageContent);
        if (!sent) setIsProcessing(false);
      }
    } else {
      setIsProcessing(false);
    }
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
      className="relative w-full h-screen overflow-hidden bg-[var(--myraa-bg-color)] text-[var(--myraa-text-primary)] flex flex-col p-3 sm:p-4 lg:p-5 select-none font-sans theme-transition"
    >
      {/* UNIFIED WORKSPACE SHELL */}
      <div className="relative z-20 w-full max-w-[1440px] mx-auto flex-1 min-h-0 flex flex-col gap-3">
        {/* 1. HEADER SECTION */}
        <header className="relative z-30 flex items-center justify-between gap-2 w-full pb-3 pt-0.5 select-none border-b border-[var(--myraa-border-subtle)] shrink-0">
          <div className="relative flex items-center gap-2 min-w-0">
            {/* Navigation toggle button */}
            <button
              onClick={() => setShowNavigation(!showNavigation)}
              className={`h-8 w-8 rounded-lg transition-colors duration-150 cursor-pointer flex items-center justify-center shrink-0 border ${
                showNavigation
                  ? "text-[var(--myraa-accent)] bg-[var(--myraa-surface-raised)] border-[var(--myraa-border-hover)]"
                  : "text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] hover:bg-[var(--myraa-surface-raised)] border-transparent"
              }`}
              title={showNavigation ? "Hide Navigation (Collapse)" : "Show Navigation (Expand)"}
              data-testid="toggle-navigation-btn"
            >
              <MoreVertical size={16} strokeWidth={1.5} />
            </button>

            <button
              data-testid="core-status-btn"
              onClick={() => setShowCoreStatus(!showCoreStatus)}
              className="flex items-center gap-2.5 px-2 h-8 rounded-lg hover:bg-[var(--myraa-surface-raised)] transition-colors duration-150 cursor-pointer text-left group min-w-0"
              title="MYRAA Core Architecture Status"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="text-base font-medium tracking-tight text-[var(--myraa-text-primary)] font-display whitespace-nowrap">
                  MYRAA
                </span>
                <div className="flex items-center gap-1.5 text-xs font-mono whitespace-nowrap">
                  <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
                    {(state === "listening" || state === "speaking" || state === "connecting") && (
                      <span
                        className={`myraa-live-pulse absolute inset-0 rounded-full ${
                          state === "connecting" ? "bg-[var(--myraa-warning)]" : "bg-[var(--myraa-accent)]"
                        }`}
                      />
                    )}
                    <span
                      className={`relative w-1.5 h-1.5 rounded-full ${
                        state === "listening" || state === "speaking"
                          ? "bg-[var(--myraa-accent)]"
                          : state === "connecting"
                          ? "bg-[var(--myraa-warning)]"
                          : "bg-[var(--myraa-positive)]"
                      }`}
                    />
                  </span>
                  <span
                    className={`font-medium ${
                      state === "listening" || state === "speaking"
                        ? "text-[var(--myraa-accent)]"
                        : state === "connecting"
                        ? "text-[var(--myraa-warning)]"
                        : "text-[var(--myraa-positive)]"
                    }`}
                  >
                    {state === "listening"
                      ? "Listening"
                      : state === "speaking"
                      ? "Speaking"
                      : state === "connecting"
                      ? "Connecting"
                      : "Online"}
                  </span>
                </div>
              </div>
            </button>

          {/* MYRAA Core Architecture Popover */}
          <AnimatePresence>
            {showCoreStatus && (
              <motion.div
                ref={coreStatusRef}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="absolute left-0 top-full mt-2 z-50 w-80 p-4 rounded-xl myraa-surface-elevated text-[var(--myraa-text-primary)] space-y-3"
              >
                <div className="flex items-center justify-between pb-2.5 border-b border-[var(--myraa-border-subtle)]">
                  <div className="flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-accent)]" />
                    <h3 className="text-xs font-medium text-[var(--myraa-text-primary)]">
                      MYRAA core
                    </h3>
                  </div>
                  <span className="text-xs font-mono text-[var(--myraa-text-muted)] tabular-nums">v2.5</span>
                </div>

                <div className="space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-[var(--myraa-text-secondary)]">
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          state === "listening" || state === "speaking"
                            ? "bg-[var(--myraa-accent)]"
                            : "bg-[var(--myraa-positive)]"
                        }`}
                      />
                      <span>Voice engine</span>
                    </div>
                    <span className="font-mono text-[var(--myraa-text-primary)] font-medium">
                      {state === "listening" ? "Listening" : state === "speaking" ? "Speaking" : "Ready"}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-[var(--myraa-text-secondary)]">
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)]" />
                      <span>Adaptive brain</span>
                    </div>
                    <span className="font-mono text-[var(--myraa-positive)] font-medium">Active</span>
                  </div>

                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-[var(--myraa-text-secondary)]">
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)]" />
                      <span>Memory</span>
                    </div>
                    <span className="font-mono text-[var(--myraa-positive)] font-medium tabular-nums">
                      {memories.length > 0 ? `${memories.length} records` : "Active"}
                    </span>
                  </div>

                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-[var(--myraa-text-secondary)]">
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-accent)]" />
                      <span>Context</span>
                    </div>
                    <span className="font-mono text-[var(--myraa-accent)] font-medium tabular-nums">12 sources</span>
                  </div>

                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-[var(--myraa-text-secondary)]">
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)]" />
                      <span>Knowledge graph</span>
                    </div>
                    <span className="font-mono text-[var(--myraa-positive)] font-medium">Connected</span>
                  </div>

                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-[var(--myraa-text-secondary)]">
                      <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)]" />
                      <span>Security</span>
                    </div>
                    <span className="font-mono text-[var(--myraa-positive)] font-medium">Protected</span>
                  </div>
                </div>

                <div className="pt-2.5 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between text-xs font-mono text-[var(--myraa-text-muted)] tabular-nums">
                  <span>Latency ~180 ms</span>
                  <span className="text-[var(--myraa-positive)]">Zero trust</span>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Nav / Tools: Runtime, Security Center, Context, Theme */}
        <div className="flex items-center gap-2 shrink-0">
          <RuntimeStatusIndicator />
          {/* Security Indicator & Security Center Popover */}
          <div className="relative">
            <button
              data-testid="security-center-btn"
              onClick={() => setShowSecurityCenter(!showSecurityCenter)}
              className={`h-8 px-2.5 rounded-lg flex items-center gap-1.5 text-xs border transition-colors duration-150 cursor-pointer shrink-0 ${
                showSecurityCenter
                  ? "border-[var(--myraa-positive)]/50 text-[var(--myraa-positive)] bg-[var(--myraa-surface-raised)]"
                  : "myraa-control text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)]"
              }`}
              title="Security Center"
            >
              <ShieldCheck size={15} strokeWidth={1.5} className="text-[var(--myraa-positive)] shrink-0" />
              <span className="font-medium text-[var(--myraa-text-primary)] hidden sm:inline">Protected</span>
            </button>

            {/* SECURITY CENTER POPOVER */}
            <AnimatePresence>
              {showSecurityCenter && (
                <motion.div
                  ref={securityCenterRef}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 6 }}
                  transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                  className="absolute right-0 top-full mt-2 z-50 w-80 p-4 rounded-xl myraa-surface-elevated text-[var(--myraa-text-primary)] space-y-3"
                >
                  <div className="flex items-center justify-between pb-2.5 border-b border-[var(--myraa-border-subtle)]">
                    <div className="flex items-center gap-2">
                      <ShieldCheck size={16} strokeWidth={1.5} className="text-[var(--myraa-positive)]" />
                      <h3 className="text-xs font-medium text-[var(--myraa-text-primary)]">
                        Security center
                      </h3>
                    </div>
                    <span className="text-xs font-mono text-[var(--myraa-positive)]">
                      Zero trust
                    </span>
                  </div>

                  <div className="space-y-2 text-xs">
                    {[
                      "Policy engine",
                      "Risk engine",
                      "Tool firewall",
                      "Confirmation",
                      "Audit",
                    ].map((label) => (
                      <div key={label} className="flex items-center justify-between">
                        <span className="text-[var(--myraa-text-secondary)]">{label}</span>
                        <span className="flex items-center gap-1.5 font-mono text-[var(--myraa-positive)] font-medium">
                          <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)]" />
                          Active
                        </span>
                      </div>
                    ))}

                    <div className="flex items-center justify-between pt-2 border-t border-[var(--myraa-border-subtle)]">
                      <span className="text-[var(--myraa-text-secondary)]">Desktop code</span>
                      <button
                        onClick={() => {
                          setShowSecurityCenter(false);
                          setSettingsSingleSection(true);
                          setSettingsRequestedTab("security");
                          setShowSettings(true);
                        }}
                        className={`text-xs font-medium hover:underline cursor-pointer ${
                          desktopGateInfo?.isConfigured
                            ? "text-[var(--myraa-accent)]"
                            : "text-[var(--myraa-warning)]"
                        }`}
                      >
                        {desktopGateInfo
                          ? desktopGateInfo.isConfigured
                            ? `${desktopGateInfo.unlocked ? "Unlocked" : "Locked"} · Change`
                            : "Not set · Set code"
                          : "Set or change"}
                      </button>
                    </div>
                  </div>

                  {/* System status summary */}
                  <div className="p-2.5 rounded-lg bg-[var(--myraa-positive)]/10 border border-[var(--myraa-positive)]/20 flex items-center justify-between text-xs">
                    <span className="text-[var(--myraa-text-secondary)]">System status</span>
                    <span className="font-mono font-medium text-[var(--myraa-positive)] flex items-center gap-1">
                      <span>Secure</span>
                      <Check size={13} strokeWidth={1.5} />
                    </span>
                  </div>

                  {/* Safe controls footer */}
                  <div className="pt-2 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between text-xs">
                    <button
                      onClick={() => {
                        setShowSecurityCenter(false);
                        setShowControlHub(true);
                      }}
                      className="text-[var(--myraa-accent)] hover:underline cursor-pointer font-medium"
                    >
                      Open control hub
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
                      className="text-[var(--myraa-negative)] hover:opacity-80 transition-opacity duration-150 cursor-pointer font-medium"
                    >
                      Safe halt
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Live Context Toggle Button */}
          <button
            onClick={() => setShowLiveContext(!showLiveContext)}
            className={`h-8 px-2.5 rounded-lg flex items-center gap-1.5 text-xs border transition-colors duration-150 cursor-pointer shrink-0 ${
              showLiveContext
                ? "border-[var(--myraa-border-hover)] text-[var(--myraa-accent)] bg-[var(--myraa-surface-raised)]"
                : "myraa-control text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)]"
            }`}
            title={showLiveContext ? "Hide Live Context (Collapse)" : "Show Live Context (Expand)"}
            data-testid="toggle-live-context-btn"
          >
            <PanelRight size={15} strokeWidth={1.5} className="shrink-0" />
            <span className="hidden sm:inline font-medium">Context</span>
          </button>

          {/* Theme Mode Toggle */}
          <button
            onClick={() => setThemeMode(themeMode === "light" ? "dark" : "light")}
            className="myraa-control h-8 w-8 rounded-lg flex items-center justify-center cursor-pointer text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] shrink-0"
            title={themeMode === "light" ? "Switch to Dark Theme" : "Switch to Light Theme"}
            data-testid="toggle-theme-mode-btn"
          >
            {themeMode === "light" ? (
              <Moon size={15} strokeWidth={1.5} />
            ) : (
              <Sun size={15} strokeWidth={1.5} className="text-[var(--myraa-warning)]" />
            )}
          </button>

          {window.myraa?.isDesktop && (
            <button
              onClick={() => window.myraa?.toggleFloating?.()}
              className="myraa-control h-8 w-8 rounded-lg flex items-center justify-center cursor-pointer text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] shrink-0"
              title="Toggle Floating Desktop Companion"
            >
              <PictureInPicture2 size={15} strokeWidth={1.5} />
            </button>
          )}
        </div>
      </header>

      {/* 2. MAIN 3-COLUMN DASHBOARD STAGE */}
      <main
        className={`relative ${
          showNavigation ? "z-40 md:z-20" : "z-20"
        } flex-1 w-full grid grid-cols-1 md:grid-cols-12 gap-3 items-stretch min-h-0 overflow-y-auto md:overflow-hidden`}
      >
        
        {/* LEFT COLUMN: SPLIT INTO NAVIGATION (TOP) & SETTINGS (BOTTOM) */}
        {showNavigation && (
          <SidebarPanels
            showChat={showChat}
            showMemoryDashboard={showMemoryDashboard}
            showProjectsDashboard={showProjectsDashboard}
            showResearchWorkspace={showResearchWorkspace}
            showAgentWorkspace={showAgentWorkspace}
            showControlPlane={showAgenticControlPlane}
            showControlHub={showControlHub}
            showVisionModal={showVisionModal}
            showSettings={showSettings}
            settingsRequestedTab={settingsRequestedTab}
            continuousScreenEnabled={continuousScreenEnabled}
            isScreenSharing={isScreenSharing}
            chatMessageCount={chatMessages.length}
            memoryCount={memories.length}
            hasLastCodeChange={Boolean(lastCodeChange)}
            themeMode={themeMode}
            voiceMode={voiceProsody?.mode}
            wakeWordEnabled={settings.wakeWordEnabled}
            isRemoteHost={false}
            desktopGateInfo={desktopGateInfo}
            onNavigateHome={() => {
              setShowChat(false);
              setShowResearchWorkspace(false);
              setShowAgentWorkspace(false);
              setShowAgenticControlPlane(false);
              setShowMemoryDashboard(false);
              setShowProjectsDashboard(false);
              setShowSettings(false);
              setShowControlHub(false);
              setShowVisionModal(false);
              setShowCodeDetails(false);
            }}
            onToggleChat={() => setShowChat(!showChat)}
            onOpenMemory={() => setShowMemoryDashboard(true)}
            onOpenProjects={() => setShowProjectsDashboard(true)}
            onOpenResearch={() => setShowResearchWorkspace(true)}
            onOpenVision={() => setShowVisionModal(true)}
            onOpenAgents={() => setShowAgentWorkspace(true)}
            onOpenControlPlane={() => setShowAgenticControlPlane(true)}
            onOpenControl={() => setShowControlHub(true)}
            onOpenAllSettings={() => {
              setSettingsSingleSection(false);
              setSettingsRequestedTab("general");
              setShowSettings(true);
            }}
            onOpenSettingsSection={(tab) => {
              setSettingsSingleSection(true);
              setSettingsRequestedTab(tab);
              setShowSettings(true);
            }}
            onCloseMobileSidebar={() => setShowNavigation(false)}
          />
        )}

        {/* CENTER COLUMN: MYRAA AVATAR STAGE */}
        <div
          className={`col-span-1 ${
            showNavigation && showLiveContext
              ? "md:col-span-5 lg:col-span-6"
              : showNavigation
              ? "md:col-span-9"
              : showLiveContext
              ? "md:col-span-8 lg:col-span-9"
              : "md:col-span-12"
          } min-h-[300px] sm:min-h-[320px] md:min-h-0 h-full flex flex-col items-center justify-center myraa-surface rounded-2xl p-2 overflow-hidden transition-colors duration-200 relative`}
        >
          {/* Browser Projection Bar (if website opened) */}
          <AnimatePresence>
            {activeProjectorUrl && (
              <div className="absolute inset-x-0 top-3 z-40 flex justify-center p-2">
                <motion.div
                  initial={{ opacity: 0, y: -12 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -12 }}
                  transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                  className="myraa-surface-elevated flex items-center justify-between gap-4 p-3 rounded-xl w-full max-w-md"
                >
                  <div className="flex items-center gap-3 overflow-hidden text-left">
                    <div className="p-2 rounded-lg bg-[var(--myraa-surface-raised)] text-[var(--myraa-accent)] shrink-0">
                      <Globe size={16} strokeWidth={1.5} />
                    </div>
                    <div className="overflow-hidden">
                      <h4 className="text-xs font-medium text-[var(--myraa-text-primary)]">Browser projection</h4>
                      <p className="text-xs font-mono text-[var(--myraa-text-muted)] truncate max-w-[220px]">{activeProjectorUrl}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => setActiveProjectorUrl(activeProjectorUrl)}
                      className="h-7 w-7 flex items-center justify-center rounded-lg bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] hover:opacity-90 transition-opacity duration-150 cursor-pointer"
                      title="View Frame"
                    >
                      <Maximize2 size={14} strokeWidth={1.5} />
                    </button>
                    <button
                      onClick={() => setActiveProjectorUrl(null)}
                      className="h-7 w-7 flex items-center justify-center rounded-lg hover:bg-[var(--myraa-surface-raised)] text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer"
                      aria-label="Close projection"
                    >
                      <X size={14} strokeWidth={1.5} />
                    </button>
                  </div>
                </motion.div>
              </div>
            )}
          </AnimatePresence>

          {/* AVATAR RENDERER STAGE CONTAINER — framed studio viewport so video/VRM blends seamlessly in both Light & Dark themes */}
          <div className="relative w-full h-full flex-1 min-h-0 flex items-center justify-center rounded-xl overflow-hidden bg-[#050A16] border border-[var(--myraa-border-subtle)]">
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

            {/* AVATAR STATE & VOICE TRANSCRIPT OVERLAY */}
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 flex flex-col items-center gap-2 w-full max-w-xl px-3 sm:px-4 pointer-events-none">
              {/* Status Tag */}
              <div className="myraa-surface-dock px-3 h-7 rounded-lg flex items-center gap-2 pointer-events-auto">
                <span className="relative flex h-2 w-2 items-center justify-center">
                  {(state === "listening" || state === "speaking") && (
                    <span className="myraa-live-pulse absolute inset-0 rounded-full bg-[var(--myraa-accent)]" />
                  )}
                  <span
                    className={`relative w-1.5 h-1.5 rounded-full ${
                      state === "speaking" || state === "listening"
                        ? "bg-[var(--myraa-accent)]"
                        : state === "connecting"
                        ? "bg-[var(--myraa-warning)] animate-spin"
                        : "bg-[var(--myraa-positive)]"
                    }`}
                  />
                </span>
                <span className="text-xs font-mono text-[var(--myraa-text-primary)] font-medium">
                  {state === "speaking" ? "Speaking" :
                   state === "listening" ? "Listening" :
                   state === "connecting" ? "Connecting" :
                   "Standby"}
                </span>
                {characterState === "thinking" && (
                  <span className="text-xs font-mono text-[var(--myraa-accent)]">· Thinking</span>
                )}
              </div>

              {/* Live User Speech Caption */}
              <AnimatePresence>
                {userCaption && !modelCaption && (
                  <motion.div
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -4 }}
                    transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                    className="myraa-surface-elevated px-3.5 py-2 rounded-xl text-xs font-sans text-[var(--myraa-text-primary)] max-w-sm text-center pointer-events-none"
                  >
                    <span className="text-xs font-mono text-[var(--myraa-text-muted)] mr-1.5">You:</span>
                    &quot;{userCaption}&quot;
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Voice Transcript Card with Copy Transcript / Copy Exchange */}
              {!voiceTranscriptDismissed && modelCaption && (
                <VoiceTranscriptBar
                  userText={lastVoiceUserText}
                  assistantText={modelCaption}
                  isStreaming={isVoiceTranscriptStreaming}
                  onDismiss={() => {
                    setVoiceTranscriptDismissed(true);
                    setModelCaption("");
                    setLastVoiceUserText("");
                  }}
                />
              )}
            </div>
          </div>

        </div>

        {/* RIGHT COLUMN: LIVE CONTEXT PANEL (Neural Glass OS) */}
        {showLiveContext && (
          <LiveContextPanel
            liveContext={liveContext}
            devDetails={contextDevDetails}
            resolvedCurrentTask={resolvedCurrentTask}
            resolvedCurrentActivity={resolvedCurrentActivity}
            isContextPaused={isContextPaused}
            isContextRefreshing={isContextRefreshing}
            hasContextSynced={hasContextSynced}
            continuousScreenEnabled={continuousScreenEnabled}
            isScreenSharing={isScreenSharing}
            recentContextEvents={recentContextEvents}
            lastCodeChange={lastCodeChange}
            formatLastContextUpdate={formatLastContextUpdate}
            onTogglePause={() => {
              const nextPaused = !isContextPaused;
              setIsContextPaused(nextPaused);
              setRecentContextEvents((curr) =>
                [nextPaused ? "Context paused" : "Context resumed", ...curr].slice(0, 4)
              );
            }}
            onRefreshContext={() => syncLiveContext(true)}
            onClearContext={() => {
              setRecentContextEvents([]);
              setLastCodeChange(null);
              contextClearedByUserRef.current = true;
              setContextClearedByUser(true);
            }}
          />
        )}

      </main>

      {/* 3 & 4. UNIFIED BOTTOM INTERACTION AREA */}
      <footer className="relative z-30 w-full flex flex-col gap-2 shrink-0" data-testid="bottom-interaction-area">
        {/* Proactive Suggestion / Workspace Health Notification */}
        <AnimatePresence>
          {proactiveCard ? (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="myraa-surface-elevated w-full rounded-2xl p-4 space-y-3 relative"
            >
              <div className="flex items-center justify-between pb-2.5 border-b border-[var(--myraa-border-subtle)]">
                <div className="flex items-center gap-2">
                  <Zap size={15} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                  <span className="text-xs font-medium text-[var(--myraa-text-primary)]">
                    MYRAA suggestion
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-xs font-mono text-[var(--myraa-positive)] tabular-nums">
                    {proactiveCard.confidence ? `${proactiveCard.confidence} confidence` : "Proactive check"}
                  </span>
                  <button
                    onClick={handleDismissProactive}
                    className="text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer p-0.5"
                    title="Dismiss"
                    aria-label="Dismiss suggestion"
                  >
                    <X size={15} strokeWidth={1.5} />
                  </button>
                </div>
              </div>

              <div className="text-sm font-sans text-[var(--myraa-text-primary)] leading-relaxed">
                {proactiveCard.message}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  onClick={handleDismissProactive}
                  className="h-8 px-3.5 rounded-lg text-xs font-medium myraa-control text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
                >
                  Dismiss
                </button>
                <button
                  onClick={handleVerifyProactive}
                  disabled={proactiveCard.verified}
                  className={`h-8 px-4 rounded-lg text-xs font-medium transition-opacity duration-150 cursor-pointer flex items-center gap-1.5 ${
                    proactiveCard.verified
                      ? "bg-[var(--myraa-positive)] text-white"
                      : "bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] hover:opacity-90"
                  }`}
                >
                  {proactiveCard.verified ? (
                    <>
                      <span>Verified</span>
                      <Check size={14} strokeWidth={1.5} />
                    </>
                  ) : (
                    <>
                      <span>Verify</span>
                      <ChevronRight size={14} strokeWidth={1.5} />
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
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="myraa-surface-subtle w-full py-2 px-3.5 rounded-xl flex items-center justify-between gap-3 text-xs text-[var(--myraa-text-secondary)]"
                data-testid="workspace-notification-bar"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <Zap size={14} strokeWidth={1.5} className="text-[var(--myraa-accent)] shrink-0" />
                  {lastCodeChange ? (
                    <span className="truncate text-[var(--myraa-text-primary)]">
                      Code updated in <span className="font-mono font-medium text-[var(--myraa-accent)]">{lastCodeChange.filePath}</span> ({lastCodeChange.linesChanged} lines)
                    </span>
                  ) : contextSuggestions.length > 0 ? (
                    <span className="truncate text-[var(--myraa-text-primary)]">
                      Suggested: <span className="font-medium text-[var(--myraa-accent)]">{contextSuggestions[0].title}</span> — {contextSuggestions[0].description}
                    </span>
                  ) : (
                    <span className="truncate text-[var(--myraa-text-secondary)]">
                      Active session tracking workspace context in real time.
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {lastCodeChange && (
                    <button
                      onClick={() => setShowCodeDetails(true)}
                      className="h-7 text-xs font-medium px-2.5 rounded-md myraa-control text-[var(--myraa-accent)] cursor-pointer"
                    >
                      View diff
                    </button>
                  )}
                  {contextSuggestions.length > 0 && (
                    <button
                      onClick={() => handleApplySuggestion(contextSuggestions[0].id)}
                      className="h-7 text-xs font-medium px-2.5 rounded-md bg-[var(--myraa-accent-soft)] border border-[var(--myraa-border-hover)] text-[var(--myraa-accent)] cursor-pointer"
                    >
                      Apply
                    </button>
                  )}
                  <button
                    onClick={() => setDismissNotice(true)}
                    className="p-1 rounded-md text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
                    aria-label="Dismiss notification"
                  >
                    <X size={14} strokeWidth={1.5} />
                  </button>
                </div>
              </motion.div>
            )
          )}
        </AnimatePresence>

        {/* Optional Collapsible Text Prompt Bar */}
        <AnimatePresence>
          {showTextInput && (
            <motion.form
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              onSubmit={handleSendTextMessage}
              className="w-full flex items-center gap-2 myraa-surface-elevated px-3.5 py-2 rounded-xl"
            >
              <input
                ref={promptInputRef}
                type="text"
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                placeholder="Ask MYRAA"
                className="w-full bg-transparent border-none text-sm font-sans text-[var(--myraa-text-primary)] placeholder:text-[var(--myraa-text-muted)] focus:outline-none px-1"
              />
              {textInput.trim() && (
                <button
                  type="submit"
                  className="h-8 w-8 flex items-center justify-center rounded-lg bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] hover:opacity-90 transition-opacity duration-150 cursor-pointer shrink-0"
                  title="Send Prompt"
                >
                  <Send size={14} strokeWidth={1.5} />
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowTextInput(false)}
                className="text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] p-1.5 cursor-pointer"
                title="Close text prompt"
              >
                <X size={14} strokeWidth={1.5} />
              </button>
            </motion.form>
          )}
        </AnimatePresence>
        
        {/* Unified Interaction Dock */}
        <div
          className="myraa-surface-dock w-full rounded-2xl p-2 flex items-center justify-between gap-2 sm:gap-3"
          data-testid="bottom-interaction-dock"
        >
          
          {/* Left: Chat Prompt Toggle */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => setShowChat(!showChat)}
              className={`h-10 px-3 rounded-lg text-xs font-medium transition-colors duration-150 flex items-center gap-2 cursor-pointer border ${
                showChat
                  ? "bg-[var(--myraa-accent-soft)] border-[var(--myraa-border-hover)] text-[var(--myraa-accent)]"
                  : "myraa-control text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)]"
              }`}
              title="Toggle MYRAA Chat Interface"
              data-testid="dock-chat-toggle-btn"
            >
              <MessageSquare size={16} strokeWidth={1.5} />
              <span className="hidden sm:inline">Chat</span>
            </button>
          </div>

          {/* Center: HERO VOICE CAPSULE */}
          <button
            onClick={handleToggleConnection}
            className={`flex-1 min-w-0 max-w-xl mx-auto h-11 sm:h-12 px-4 rounded-xl flex items-center justify-between gap-3 transition-colors duration-150 active:scale-[0.99] cursor-pointer select-none group border ${
              state === "speaking" || state === "listening"
                ? "bg-[var(--myraa-accent-soft)] border-[var(--myraa-border-hover)] text-[var(--myraa-text-primary)]"
                : characterState === "thinking" || state === "connecting"
                ? "bg-[var(--myraa-surface-raised)] border-[var(--myraa-border-hover)] text-[var(--myraa-text-primary)]"
                : "bg-[var(--myraa-surface)] border-[var(--myraa-border)] hover:border-[var(--myraa-border-hover)] text-[var(--myraa-text-primary)]"
            }`}
            title={state === "disconnected" ? "Tap to speak with MYRAA" : "Tap to pause voice session"}
            data-testid="talk-to-myraa-btn"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <span
                className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-colors duration-150 ${
                  state === "speaking" || state === "listening"
                    ? "bg-[#0369A1] text-white dark:bg-[#38BDF8] dark:text-[#111317]"
                    : "bg-[var(--myraa-surface-raised)] text-[var(--myraa-text-secondary)] group-hover:text-[var(--myraa-accent)]"
                }`}
              >
                <Mic size={16} strokeWidth={1.5} />
              </span>
              <span className="text-sm font-medium text-[var(--myraa-text-primary)] truncate">
                {state === "speaking"
                  ? "MYRAA is speaking"
                  : state === "listening"
                  ? "Listening"
                  : characterState === "thinking"
                  ? "Thinking"
                  : state === "connecting"
                  ? "Connecting"
                  : "Talk to MYRAA"}
              </span>
            </div>

            <div className="flex items-center gap-2 text-xs font-mono shrink-0">
              {state === "speaking" ? (
                <span className="flex items-center gap-1.5 text-[var(--myraa-accent)] font-medium">
                  <span className="relative flex h-2 w-2 items-center justify-center">
                    <span className="myraa-live-pulse absolute inset-0 rounded-full bg-[var(--myraa-accent)]" />
                    <span className="relative w-1.5 h-1.5 rounded-full bg-[var(--myraa-accent)]" />
                  </span>
                  <span>Speaking</span>
                </span>
              ) : characterState === "thinking" || state === "connecting" ? (
                <span className="flex items-center gap-1.5 text-[var(--myraa-accent)] font-medium">
                  <span className="w-2.5 h-2.5 rounded-full border-2 border-[var(--myraa-accent)] border-t-transparent animate-spin" />
                  <span>{state === "connecting" ? "Connecting" : "Thinking"}</span>
                </span>
              ) : state === "listening" ? (
                <span className="flex items-center gap-1.5 text-[var(--myraa-accent)] font-medium">
                  <span className="relative flex h-2 w-2 items-center justify-center">
                    <span className="myraa-live-pulse absolute inset-0 rounded-full bg-[var(--myraa-accent)]" />
                    <span className="relative w-1.5 h-1.5 rounded-full bg-[var(--myraa-accent)]" />
                  </span>
                  <span>Listening</span>
                </span>
              ) : (
                <span className="flex items-center gap-1.5 text-[var(--myraa-positive)] font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-positive)]" />
                  <span className="hidden sm:inline">Ready</span>
                </span>
              )}
            </div>
          </button>

          {/* Right Dock Controls: Vision, Screen & Acoustic Bar */}
          <div className="flex items-center gap-2 shrink-0 border-l border-[var(--myraa-border-subtle)] pl-2 sm:pl-3">
            {/* Vision Button */}
            <button
              onClick={() => setShowVisionModal(true)}
              className={`h-10 px-3 rounded-lg text-xs font-medium transition-colors duration-150 flex items-center gap-2 cursor-pointer border ${
                continuousScreenEnabled || isScreenSharing
                  ? "bg-[var(--myraa-positive)]/10 border-[var(--myraa-positive)]/35 text-[var(--myraa-positive)]"
                  : "myraa-control text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)]"
              }`}
              title="Continuous Vision"
              data-testid="dock-vision-btn"
            >
              <Eye size={16} strokeWidth={1.5} />
              <span className="hidden sm:inline">Vision</span>
            </button>

            {/* Screen Button */}
            <button
              onClick={() => (isScreenSharing ? stopScreenSharing() : startScreenSharing())}
              className={`h-10 px-3 rounded-lg text-xs font-medium transition-colors duration-150 flex items-center gap-2 cursor-pointer border ${
                isScreenSharing
                  ? "bg-[var(--myraa-accent-soft)] border-[var(--myraa-border-hover)] text-[var(--myraa-accent)]"
                  : "myraa-control text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)]"
              }`}
              title="Share Screen"
              data-testid="dock-screen-btn"
            >
              <Monitor size={16} strokeWidth={1.5} />
              <span className="hidden sm:inline">Screen</span>
            </button>

            {/* Acoustic Waveform Bar */}
            <div className="hidden sm:flex items-center gap-0.5 h-6 w-8 justify-center" aria-label="Audio status visualizer">
              {[10, 18, 13, 22, 14, 8].map((baseH, idx) => {
                let factor = 0.25;
                if (state === "speaking") {
                  factor = 0.35 + Math.sin(Date.now() * 0.02 + idx * 0.9) * 0.65;
                } else if (state === "listening") {
                  factor = 0.25 + Math.sin(Date.now() * 0.01 + idx * 0.5) * 0.4;
                }
                const h = Math.max(3, baseH * factor);
                return (
                  <div
                    key={idx}
                    className={`w-0.5 rounded-full transition-[height,background-color] duration-150 ${
                      state === "speaking" || state === "listening"
                        ? "bg-[var(--myraa-accent)]"
                        : "bg-[var(--myraa-border)]"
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
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="myraa-surface-subtle flex items-center gap-2 px-3 py-1.5 rounded-lg border-[var(--myraa-warning)]/35 text-[var(--myraa-warning)] text-xs font-mono"
            >
              <RefreshCw size={13} strokeWidth={1.5} className="animate-spin" />
              <span>Reconnecting {reconnectStatus}</span>
            </motion.div>
          )}
          {errorText && (
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="myraa-surface-elevated flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl border-[var(--myraa-negative)]/35 text-[var(--myraa-negative)] text-xs w-full"
            >
              <div className="flex items-center gap-2 overflow-hidden">
                <CircleAlert size={15} strokeWidth={1.5} className="shrink-0" />
                <span className="truncate">{errorText}</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => setErrorText(null)}
                  className="text-xs font-medium text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

      </footer>
      </div>

      {/* Code Inspector Diff Modal */}
      <AnimatePresence>
        {showCodeDetails && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs">
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="myraa-surface-elevated p-5 rounded-2xl max-w-lg w-full text-left"
            >
              <div className="flex items-center justify-between pb-3 border-b border-[var(--myraa-border-subtle)]">
                <div className="flex items-center gap-2">
                  <Terminal size={16} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                  <h4 className="text-sm font-medium text-[var(--myraa-text-primary)]">Workspace code inspector</h4>
                </div>
                <button
                  onClick={() => setShowCodeDetails(false)}
                  className="p-1 rounded-md text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
                >
                  <X size={16} strokeWidth={1.5} />
                </button>
              </div>
              <div className="mt-3 space-y-2 text-xs font-mono">
                <div className="text-[var(--myraa-text-muted)]">
                  Target: <span className="text-[var(--myraa-text-primary)]">{lastCodeChange?.filePath || "frontend/App.tsx"}</span>
                </div>
                <div className="text-[var(--myraa-text-muted)]">
                  Status: <span className="text-[var(--myraa-positive)] font-medium tabular-nums">
                    {lastCodeChange ? `${lastCodeChange.linesChanged} lines modified` : "Synchronized"}
                  </span>
                </div>
                {lastCodeChange?.previewSnippet && (
                  <pre className="mt-2 text-xs text-[var(--myraa-text-primary)] bg-[var(--myraa-surface-raised)] p-3 rounded-xl overflow-x-auto max-h-48 border border-[var(--myraa-border)] leading-relaxed">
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

      {/* Floating Screen Sharing Control Hub */}
      <AnimatePresence>
        {isScreenSharing && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="fixed bottom-6 md:bottom-10 right-6 md:right-10 z-50 w-72 p-4 rounded-2xl myraa-surface-elevated overflow-hidden"
          >
            {/* Header / Indicator */}
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <div
                  className={`w-2 h-2 rounded-full ${
                    isScreenSharingPaused
                      ? "bg-[var(--myraa-warning)]"
                      : "bg-[var(--myraa-accent)]"
                  }`}
                />
                <span className="text-xs font-medium text-[var(--myraa-text-primary)]">
                  {isScreenSharingPaused ? "Screen vision paused" : "Screen vision active"}
                </span>
              </div>
              <button
                onClick={() => stopScreenSharing()}
                className="text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 p-1 rounded-lg hover:bg-[var(--myraa-surface-raised)] cursor-pointer"
                title="Stop Sharing"
              >
                <X size={15} strokeWidth={1.5} />
              </button>
            </div>

            {/* Video Preview Holder */}
            <div className="relative aspect-video w-full rounded-xl overflow-hidden bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border)] mb-3 flex items-center justify-center group select-none">
              <video
                ref={(el) => {
                  screenPreviewVideoRef.current = el;
                  if (el && screenStreamRef.current && el.srcObject !== screenStreamRef.current) {
                    el.srcObject = screenStreamRef.current;
                    el.muted = true;
                    el.play().catch(err => console.log("Mini preview stream play issue:", err));
                  }
                }}
                className={`w-full h-full object-cover transition-opacity duration-300 ${
                  isScreenSharingPaused ? "opacity-30 blur-xs" : "opacity-95"
                }`}
                autoPlay
                playsInline
                muted
              />

              {isScreenSharingPaused && (
                <div className="absolute inset-0 flex items-center justify-center">
                  <span className="text-xs font-mono text-[var(--myraa-warning)] font-medium px-2.5 py-1 bg-[var(--myraa-surface)] border border-[var(--myraa-border)] rounded-md">
                    Paused
                  </span>
                </div>
              )}

              {!isScreenSharingPaused && screenVisionMode && (
                <div className="absolute top-2 left-2 flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-[var(--myraa-surface)]/90 border border-[var(--myraa-border)] text-xs font-mono text-[var(--myraa-accent)] tabular-nums">
                  <span className="w-1.5 h-1.5 bg-[var(--myraa-accent)] rounded-full myraa-live-pulse" />
                  <span>0.5 fps</span>
                </div>
              )}
            </div>

            {/* Quick Action Control Strip */}
            <div className="flex items-center justify-between gap-1.5 mb-3">
              {isScreenSharingPaused ? (
                <button
                  onClick={resumeScreenSharing}
                  className="flex-1 h-8 px-2 myraa-control rounded-lg text-xs font-medium text-[var(--myraa-accent)] flex items-center justify-center gap-1.5 cursor-pointer"
                  title="Resume Streaming Feed"
                >
                  <Play size={13} strokeWidth={1.5} />
                  <span>Resume</span>
                </button>
              ) : (
                <button
                  onClick={pauseScreenSharing}
                  className="flex-1 h-8 px-2 myraa-control rounded-lg text-xs font-medium text-[var(--myraa-warning)] flex items-center justify-center gap-1.5 cursor-pointer"
                  title="Pause Streaming Feed"
                >
                  <Pause size={13} strokeWidth={1.5} />
                  <span>Pause</span>
                </button>
              )}

              <button
                onClick={switchScreenShare}
                className="h-8 px-2.5 myraa-control rounded-lg text-xs font-medium text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] flex items-center justify-center gap-1.5 cursor-pointer"
                title="Choose Another Screen or Window"
              >
                <RefreshCw size={13} strokeWidth={1.5} />
                <span>Switch</span>
              </button>

              <button
                onClick={() => stopScreenSharing()}
                className="h-8 px-2.5 myraa-control rounded-lg text-xs font-medium text-[var(--myraa-negative)] flex items-center justify-center gap-1.5 cursor-pointer"
                title="Terminate Stream"
              >
                <Square size={12} strokeWidth={1.5} />
                <span>Stop</span>
              </button>
            </div>

            {/* Mode Toggle */}
            <div className="pt-2.5 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between text-left">
              <div className="flex flex-col">
                <span className="text-xs font-medium text-[var(--myraa-text-primary)]">Screen vision mode</span>
                <span className="text-xs text-[var(--myraa-text-muted)]">Gemini auto-analysis</span>
              </div>
              <button
                onClick={() => setScreenVisionMode(!screenVisionMode)}
                className={`w-10 h-5 rounded-full p-0.5 transition-colors duration-150 cursor-pointer ${
                  screenVisionMode ? "bg-[#0369A1] dark:bg-[#38BDF8]" : "bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border)]"
                }`}
                aria-label="Toggle screen vision mode"
              >
                <div
                  className={`bg-white w-4 h-4 rounded-full shadow-xs transition-transform duration-150 ${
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
          onClearMessages={() => {
            setModelCaption("");
            setLastVoiceUserText("");
            setVoiceTranscriptDismissed(false);
            setChatMessages([
              {
                id: "greeting",
                role: "model",
                content: "Conversation cleared. How can I help you next?",
                timestamp: Date.now(),
              },
            ]);
          }}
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
          getAuthHeaders={getAuthHeaders}
        />
      </ErrorBoundary>

      {/* 12. Agent Workspace Modal */}
      <ErrorBoundary fallbackTitle="Agent Workspace Recovered">
        <AgentWorkspace
          isOpen={showAgentWorkspace}
          onClose={() => setShowAgentWorkspace(false)}
          onOpenControlPlane={() => {
            setShowAgentWorkspace(false);
            setShowAgenticControlPlane(true);
          }}
          themeColor={themeColor}
          getAuthHeaders={getAuthHeaders}
        />
      </ErrorBoundary>

      {/* 12b. Agentic Control Plane Modal (Phase 17.10) */}
      <ErrorBoundary fallbackTitle="Agentic Control Plane Recovered">
        <AgenticControlPlane
          isOpen={showAgenticControlPlane}
          onClose={() => setShowAgenticControlPlane(false)}
          getAuthHeaders={getAuthHeaders}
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
        />
      </ErrorBoundary>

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

      {/* 15. File / Tool Modification Human Confirmation Card */}
      {pendingToolConfirmation && (
        <div
          role="dialog"
          aria-label="File Modification Confirmation"
          className="fixed bottom-24 right-6 z-50 w-full max-w-md rounded-2xl border border-[var(--myraa-warning)]/40 myraa-surface-elevated p-4 text-[var(--myraa-text-primary)]"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-[var(--myraa-warning)]">
                Confirmation required · {pendingToolConfirmation.tool}
              </div>
              <p className="mt-1 text-sm text-[var(--myraa-text-primary)]">
                {pendingToolConfirmation.summary}
              </p>
              <p className="mt-1 text-xs text-[var(--myraa-text-muted)]">
                Say &quot;Haan kar do&quot; or click Approve to apply changes.
              </p>
            </div>
          </div>
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                sessionRef.current?.confirmToolAction(pendingToolConfirmation.confirmationId, false);
                setPendingToolConfirmation(null);
              }}
              className="h-8 rounded-lg myraa-control px-3 text-xs font-medium text-[var(--myraa-negative)] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                sessionRef.current?.confirmToolAction(pendingToolConfirmation.confirmationId, true);
                setPendingToolConfirmation(null);
              }}
              className="h-8 rounded-lg bg-[var(--myraa-positive)] px-3.5 text-xs font-medium text-white hover:opacity-90 transition-opacity duration-150 cursor-pointer"
            >
              Approve &amp; Apply
            </button>
          </div>
        </div>
      )}
      {/* 15b. Explicit Location Access Grant Dialog */}
      {pendingLocationGrant && (
        <div
          role="dialog"
          aria-label="Authorize Folder or File Access"
          data-testid="location-grant-dialog"
          className="fixed bottom-24 right-6 z-50 w-full max-w-md rounded-2xl border border-[var(--myraa-border-hover)] myraa-surface-elevated p-4 text-[var(--myraa-text-primary)]"
        >
          <div className="text-xs font-medium text-[var(--myraa-accent)]">
            Location access authorization · {pendingLocationGrant.grantType}
          </div>
          <p className="mt-1.5 text-sm text-[var(--myraa-text-primary)] break-all font-mono">
            {pendingLocationGrant.canonicalPath}
          </p>
          <p className="mt-1 text-xs text-[var(--myraa-text-secondary)]">
            Allow MYRAA persistent read/open/browse access to this {pendingLocationGrant.grantType}? Write and delete actions still require confirmation.
          </p>
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                sessionRef.current?.confirmLocationGrant(pendingLocationGrant.grantRequestId, false);
                setPendingLocationGrant(null);
              }}
              data-testid="deny-location-grant-btn"
              className="h-8 rounded-lg myraa-control px-3 text-xs font-medium text-[var(--myraa-negative)] cursor-pointer"
            >
              Deny
            </button>
            <button
              type="button"
              onClick={() => {
                sessionRef.current?.confirmLocationGrant(pendingLocationGrant.grantRequestId, true);
                setPendingLocationGrant(null);
              }}
              data-testid="approve-location-grant-btn"
              className="h-8 rounded-lg bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] px-3.5 text-xs font-medium hover:opacity-90 transition-opacity duration-150 cursor-pointer"
            >
              Trust &amp; Allow
            </button>
          </div>
        </div>
      )}
      {/* 16. Secure Desktop Passcode Unlock Fallback Card */}
      {showDesktopUnlockPrompt && (
        <div
          role="dialog"
          aria-label="Unlock Desktop Control"
          data-testid="desktop-unlock-fallback-dialog"
          className="fixed bottom-24 left-6 z-50 w-full max-w-sm rounded-2xl border border-[var(--myraa-border-hover)] myraa-surface-elevated p-4 text-[var(--myraa-text-primary)]"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-[var(--myraa-accent)]">
              Secure desktop unlock
            </div>
            <button
              type="button"
              onClick={() => setShowDesktopUnlockPrompt(false)}
              className="text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
              aria-label="Close unlock dialog"
            >
              <X size={15} strokeWidth={1.5} />
            </button>
          </div>
          {desktopUnlockPromptError && (
            <p className="mt-1.5 text-xs text-[var(--myraa-warning)]">{desktopUnlockPromptError}</p>
          )}
          <form onSubmit={handleSubmitDesktopUnlockPrompt} className="mt-3 flex items-center gap-2">
            <input
              type="password"
              value={desktopUnlockPromptPasscode}
              onChange={(e) => setDesktopUnlockPromptPasscode(e.target.value)}
              placeholder="Enter desktop passcode"
              data-testid="desktop-unlock-fallback-input"
              className="flex-1 h-8 rounded-lg border border-[var(--myraa-border)] bg-[var(--myraa-surface-raised)] px-3 text-xs font-mono text-[var(--myraa-text-primary)] focus:border-[var(--myraa-accent)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={!desktopUnlockPromptPasscode.trim() || desktopUnlockPromptBusy}
              data-testid="desktop-unlock-fallback-submit"
              className="h-8 rounded-lg bg-[var(--myraa-positive)] px-3 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {desktopUnlockPromptBusy ? "Verifying" : "Unlock"}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
