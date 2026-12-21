import React, { useState, useRef, useEffect, useCallback } from "react";
import {
  X,
  Send,
  Mic,
  MicOff,
  Paperclip,
  Volume2,
  VolumeX,
  Copy,
  Check,
  RotateCcw,
  Sparkles,
  Bot,
  User,
  FileText,
  Image as ImageIcon,
  ThumbsUp,
  ArrowDown,
  CornerDownLeft,
  AlertCircle,
  Eye,
  Folder,
  Brain,
  HelpCircle,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import {
  copyTextToClipboard,
  formatAssistantTranscript,
  formatConversationTranscript,
  type ClipboardCopyResult,
} from "../lib/transcriptClipboard";

export interface ChatAttachment {
  id: string;
  name: string;
  size: number;
  type: string;
  url?: string;
  dataBase64?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "model" | "system";
  content: string;
  timestamp: number;
  attachments?: ChatAttachment[];
  status?: "sending" | "sent" | "streaming" | "error";
  emotion?: string;
}

export interface ChatInterfaceProps {
  isOpen: boolean;
  onClose: () => void;
  messages: ChatMessage[];
  onClearMessages: () => void;
  sessionState: "disconnected" | "connecting" | "connected" | "listening" | "speaking";
  characterState: "idle" | "thinking" | "talking";
  onToggleVoice: () => void;
  onSendMessage: (text: string, attachments?: ChatAttachment[]) => void;
  themeColor?: string;
  onOpenVision?: () => void;
  onOpenMemory?: () => void;
  voiceProsody?: {
    mode?: string;
    voicePreset?: string;
    rate?: number;
    pitch?: number;
    warmth?: string;
    locale?: string;
  } | null;
  copyHandler?: (text: string) => Promise<ClipboardCopyResult>;
}

const QUICK_PROMPTS = [
  { label: "Analyze screen", Icon: Eye, prompt: "Analyze my current screen and tell me what you see." },
  { label: "Project overview", Icon: Folder, prompt: "Give me an overview of our current project status." },
  { label: "Recall memories", Icon: Brain, prompt: "What recent preferences or context do you remember about me?" },
  { label: "Capabilities", Icon: HelpCircle, prompt: "What are your core capabilities as MYRAA AI?" },
];

export const ChatInterface: React.FC<ChatInterfaceProps> = ({
  isOpen,
  onClose,
  messages,
  onClearMessages,
  sessionState,
  characterState,
  onToggleVoice,
  onSendMessage,
  voiceProsody,
  copyHandler,
}) => {
  const [inputText, setInputText] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [isVoiceMuted, setIsVoiceMuted] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const [copyNotice, setCopyNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [likedMessageIds, setLikedMessageIds] = useState<Set<string>>(new Set());

  const isCopyingRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll to bottom on new messages or streaming chunks
  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    messagesEndRef.current?.scrollIntoView({ behavior, block: "end" });
  }, []);

  useEffect(() => {
    if (isOpen) {
      scrollToBottom("auto");
      setTimeout(() => {
        textareaRef.current?.focus();
      }, 150);
    }
  }, [isOpen, scrollToBottom]);

  useEffect(() => {
    if (!showScrollBottom) {
      scrollToBottom();
    }
  }, [messages, showScrollBottom, scrollToBottom]);

  // Handle scroll events to detect if user has scrolled up
  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setShowScrollBottom(!isAtBottom);
  };

  // Close on Escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpen) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  // Handle file additions
  const handleFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const newAttachments: ChatAttachment[] = [];

    Array.from(files).forEach((file) => {
      const reader = new FileReader();
      const isImg = file.type.startsWith("image/");
      const attachObj: ChatAttachment = {
        id: `att-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        name: file.name,
        size: file.size,
        type: file.type,
      };

      if (isImg) {
        reader.onload = () => {
          attachObj.url = reader.result as string;
          attachObj.dataBase64 = (reader.result as string).split(",")[1];
          setAttachments((prev) => [...prev, attachObj]);
        };
        reader.readAsDataURL(file);
      } else {
        newAttachments.push(attachObj);
      }
    });

    if (newAttachments.length > 0) {
      setAttachments((prev) => [...prev, ...newAttachments]);
    }
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  };

  // Handle message sending
  const handleSend = (textToSend?: string) => {
    const text = (textToSend !== undefined ? textToSend : inputText).trim();
    if (!text && attachments.length === 0) return;

    onSendMessage(text, attachments.length > 0 ? [...attachments] : undefined);
    setInputText("");
    setAttachments([]);
    setShowScrollBottom(false);

    // Auto-resize textarea back to single row
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  // Adjust textarea height dynamically
  const handleTextareaInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInputText(e.target.value);
    const target = e.target;
    target.style.height = "auto";
    target.style.height = `${Math.min(target.scrollHeight, 140)}px`;
  };

  const showCopyResult = (result: ClipboardCopyResult, onSuccess: () => void, successMessage: string) => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (result.ok) {
      onSuccess();
      setCopyNotice({ kind: "success", message: successMessage });
      copyTimerRef.current = setTimeout(() => {
        setCopiedId(null);
        setCopiedTranscript(false);
        setCopyNotice(null);
      }, 2200);
    } else {
      const errMsg = "error" in result && result.error ? result.error : "Unable to copy to clipboard.";
      setCopyNotice({
        kind: "error",
        message: errMsg,
      });
      copyTimerRef.current = setTimeout(() => setCopyNotice(null), 4000);
    }
  };

  // Copy single message cleanly with fallback & real result notification
  const handleCopyMessage = async (id: string, text: string) => {
    if (isCopyingRef.current) return;
    isCopyingRef.current = true;
    try {
      const clean = formatAssistantTranscript(text);
      const result = copyHandler ? await copyHandler(clean) : await copyTextToClipboard(clean);
      showCopyResult(result, () => setCopiedId(id), "Message copied to clipboard.");
    } finally {
      isCopyingRef.current = false;
    }
  };

  // Copy full ordered transcript cleanly (excluding internal tool/system blocks & secrets)
  const handleCopyTranscript = async () => {
    if (isCopyingRef.current) return;
    isCopyingRef.current = true;
    try {
      const ordered = messages
        .filter((m): m is ChatMessage & { role: "user" | "model" } => m.role === "user" || m.role === "model")
        .map((m) => ({
          role: m.role,
          content: m.content,
          timestamp: m.timestamp,
          status: m.status,
        }));
      const transcript = formatConversationTranscript(ordered, { includeTimestamps: true });
      const result = copyHandler
        ? await copyHandler(transcript)
        : await copyTextToClipboard(transcript);
      showCopyResult(result, () => setCopiedTranscript(true), "Full transcript copied to clipboard.");
    } finally {
      isCopyingRef.current = false;
    }
  };

  // Cancel active browser TTS cleanly whenever voice mute is enabled
  useEffect(() => {
    if (isVoiceMuted && typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
  }, [isVoiceMuted]);

  // Read message aloud using SpeechProsodyEngine metadata + supported SpeechSynthesisUtterance controls
  const handleSpeakAloud = async (text: string) => {
    if (isVoiceMuted || typeof window === "undefined" || !("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const rawClean = text.replace(/[*#`_~[\]()]/g, " ").replace(/\s+/g, " ").trim();
    if (!rawClean) return;

    let spokenText = rawClean;
    let rate = typeof voiceProsody?.rate === "number" ? voiceProsody.rate : 1.0;
    let pitch = typeof voiceProsody?.pitch === "number" ? voiceProsody.pitch : 1.0;
    let locale = voiceProsody?.locale || "en-IN";

    try {
      const resp = await fetch("/api/voice/prosody", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: rawClean,
          context: {
            personalityMode: voiceProsody?.mode,
            voicePreset: voiceProsody?.voicePreset,
          },
        }),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (typeof data?.expressiveText === "string" && data.expressiveText.trim()) {
          spokenText = data.expressiveText.trim();
        }
        if (typeof data?.profile?.rate === "number") rate = data.profile.rate;
        if (typeof data?.profile?.pitch === "number") pitch = data.profile.pitch;
        if (typeof data?.profile?.locale === "string" && data.profile.locale) {
          locale = data.profile.locale;
        }
      }
    } catch {
      /* Offline/sandbox fallback uses active voiceProsody state */
    }

    if (isVoiceMuted) return;
    const utterance = new SpeechSynthesisUtterance(spokenText);
    // Apply only Web Speech API natively supported controls (rate, pitch, lang/voice)
    utterance.rate = Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
    utterance.pitch = Math.max(0.5, Math.min(2.0, Number(pitch) || 1.0));
    utterance.lang = locale;
    try {
      const availableVoices = window.speechSynthesis.getVoices?.() || [];
      const matchingVoice = availableVoices.find(
        (v) => v.lang && v.lang.toLowerCase().startsWith(locale.split("-")[0].toLowerCase()),
      );
      if (matchingVoice) {
        utterance.voice = matchingVoice;
      }
    } catch {}
    window.speechSynthesis.speak(utterance);
  };

  const toggleLike = (id: string) => {
    setLikedMessageIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const formatTime = (ts: number): string => {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          key="chat-modal-root"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="fixed inset-0 z-50 pointer-events-none overflow-hidden"
        >
          {/* Backdrop Overlay */}
          <motion.div
            key="chat-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            onClick={onClose}
            className="absolute inset-0 bg-black/40 backdrop-blur-xs pointer-events-auto"
            data-testid="chat-backdrop"
          />

          {/* Slide-over Container */}
          <motion.div
            key="chat-slideover-panel"
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-y-0 right-0 w-full max-w-xl md:max-w-2xl myraa-surface-elevated border-l border-[var(--myraa-border)] text-[var(--myraa-text-primary)] flex flex-col pointer-events-auto"
            data-testid="myraa-chat-interface"
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              handleFiles(e.dataTransfer.files);
            }}
          >
            {/* DRAG-AND-DROP OVERLAY INDICATOR */}
            {isDragging && (
              <div className="absolute inset-0 bg-[var(--myraa-accent-soft)] backdrop-blur-xs border-2 border-dashed border-[var(--myraa-accent)] z-50 flex flex-col items-center justify-center pointer-events-none">
                <Paperclip size={32} strokeWidth={1.5} className="text-[var(--myraa-accent)] mb-2" />
                <p className="text-sm font-medium text-[var(--myraa-text-primary)]">Drop files to attach</p>
                <p className="text-xs text-[var(--myraa-text-secondary)]">Images, documents, and code files supported</p>
              </div>
            )}

            {/* 1. CHAT HEADER */}
            <div className="px-5 py-4 border-b border-[var(--myraa-border-subtle)] flex items-center justify-between shrink-0 bg-[var(--myraa-surface)]">
              <div className="flex items-center gap-3">
                <div className="relative">
                  <div className="w-10 h-10 rounded-xl bg-[var(--myraa-surface-raised)] border border-[var(--myraa-border)] flex items-center justify-center text-[var(--myraa-accent)]">
                    <Bot size={20} strokeWidth={1.5} />
                  </div>
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-[var(--myraa-surface)] ${
                      sessionState === "speaking" || sessionState === "listening"
                        ? "bg-[var(--myraa-accent)]"
                        : characterState === "thinking"
                        ? "bg-[var(--myraa-warning)]"
                        : "bg-[var(--myraa-positive)]"
                    }`}
                  />
                </div>

                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-medium text-[var(--myraa-text-primary)] font-sans">
                      MYRAA
                    </h2>
                    <span className="text-xs font-mono px-2 py-0.5 rounded-md bg-[var(--myraa-surface-raised)] text-[var(--myraa-accent)] border border-[var(--myraa-border)]">
                      {sessionState === "speaking"
                        ? "Speaking"
                        : sessionState === "listening"
                        ? "Listening"
                        : characterState === "thinking"
                        ? "Thinking"
                        : "Ready"}
                    </span>
                  </div>
                  <p className="text-xs text-[var(--myraa-text-muted)] font-mono mt-0.5">
                    Gemini Live multimodal conversation
                  </p>
                </div>
              </div>

              {/* Header Action Controls */}
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setIsVoiceMuted(!isVoiceMuted)}
                  className={`h-8 w-8 flex items-center justify-center rounded-lg transition-colors duration-150 cursor-pointer ${
                    isVoiceMuted
                      ? "bg-[var(--myraa-negative)]/10 text-[var(--myraa-negative)] border border-[var(--myraa-negative)]/30"
                      : "text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] hover:bg-[var(--myraa-surface-raised)]"
                  }`}
                  title={isVoiceMuted ? "Unmute spoken voice response" : "Mute spoken voice response"}
                  data-testid="chat-voice-mute-btn"
                >
                  {isVoiceMuted ? <VolumeX size={16} strokeWidth={1.5} /> : <Volume2 size={16} strokeWidth={1.5} />}
                </button>

                <button
                  type="button"
                  onClick={handleCopyTranscript}
                  className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-xs font-medium text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] hover:bg-[var(--myraa-surface-raised)] transition-colors duration-150 cursor-pointer shrink-0"
                  title="Copy complete transcript to clipboard"
                  data-testid="chat-copy-transcript-btn"
                >
                  {copiedTranscript ? (
                    <Check size={15} strokeWidth={1.5} className="text-[var(--myraa-positive)] shrink-0" />
                  ) : (
                    <Copy size={15} strokeWidth={1.5} className="shrink-0" />
                  )}
                  <span className="hidden sm:inline whitespace-nowrap">
                    {copiedTranscript ? "Copied" : "Copy Transcript"}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={onClearMessages}
                  className="h-8 w-8 flex items-center justify-center rounded-lg text-[var(--myraa-text-muted)] hover:text-[var(--myraa-negative)] hover:bg-[var(--myraa-surface-raised)] transition-colors duration-150 cursor-pointer"
                  title="Clear conversation"
                  data-testid="chat-clear-btn"
                >
                  <RotateCcw size={16} strokeWidth={1.5} />
                </button>

                <button
                  type="button"
                  onClick={onClose}
                  className="h-8 w-8 flex items-center justify-center rounded-lg text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] hover:bg-[var(--myraa-surface-raised)] transition-colors duration-150 cursor-pointer"
                  title="Close Chat panel (Esc)"
                  data-testid="chat-close-btn"
                >
                  <X size={16} strokeWidth={1.5} className="pointer-events-none" />
                </button>
              </div>
            </div>

            {/* 2. CONVERSATION MESSAGES CONTAINER */}
            {copyNotice && (
              <div
                role={copyNotice.kind === "error" ? "alert" : "status"}
                aria-live="polite"
                data-testid="chat-copy-notice"
                className={`mx-4 mt-3 px-3 py-1.5 rounded-lg text-xs flex items-center gap-1.5 border ${
                  copyNotice.kind === "success"
                    ? "bg-[var(--myraa-positive)]/10 border-[var(--myraa-positive)]/25 text-[var(--myraa-positive)]"
                    : "bg-[var(--myraa-negative)]/10 border-[var(--myraa-negative)]/25 text-[var(--myraa-negative)]"
                }`}
              >
                {copyNotice.kind === "success" ? <Check size={14} strokeWidth={1.5} /> : <AlertCircle size={14} strokeWidth={1.5} />}
                <span>{copyNotice.message}</span>
              </div>
            )}
            <div
              ref={scrollContainerRef}
              onScroll={handleScroll}
              className="flex-1 overflow-y-auto p-5 space-y-4 relative scroll-smooth"
            >
              {/* Session Start Marker */}
              <div className="flex items-center justify-center my-1">
                <span className="text-xs font-mono text-[var(--myraa-text-muted)] bg-[var(--myraa-surface-raised)] px-3 py-1 rounded-md border border-[var(--myraa-border-subtle)]">
                  Today · Live session
                </span>
              </div>

              {/* Message Bubbles List */}
              {messages.map((message) => {
                const isUser = message.role === "user";
                const isLiked = likedMessageIds.has(message.id);
                const isCopied = copiedId === message.id;

                return (
                  <motion.div
                    key={message.id}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                    className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}
                    data-testid={isUser ? "chat-message-user" : "chat-message-model"}
                  >
                    {/* Role Label & Timestamp Header */}
                    <div className="flex items-center gap-1.5 mb-1 px-1 text-xs font-mono text-[var(--myraa-text-muted)] tabular-nums">
                      {isUser ? (
                        <>
                          <span>{formatTime(message.timestamp)}</span>
                          <span className="font-medium text-[var(--myraa-text-secondary)]">You</span>
                          <User size={12} strokeWidth={1.5} />
                        </>
                      ) : (
                        <>
                          <Bot size={12} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                          <span className="font-medium text-[var(--myraa-accent)]">MYRAA</span>
                          <span>·</span>
                          <span>{formatTime(message.timestamp)}</span>
                        </>
                      )}
                    </div>

                    {/* Message Bubble Body */}
                    <div
                      className={`relative group max-w-[88%] sm:max-w-[82%] text-sm font-sans leading-relaxed ${
                        isUser
                          ? "bg-[#0369A1] dark:bg-[#1E3A5F] text-white rounded-2xl rounded-tr-xs p-3.5 sm:p-4"
                          : "myraa-surface-subtle text-[var(--myraa-text-primary)] rounded-2xl rounded-tl-xs p-3.5 sm:p-4"
                      }`}
                    >
                      {/* Attached Files inside Message Bubble */}
                      {message.attachments && message.attachments.length > 0 && (
                        <div className="mb-2.5 flex flex-wrap gap-2">
                          {message.attachments.map((att) => (
                            <div
                              key={att.id}
                              className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-mono border ${
                                isUser
                                  ? "bg-white/15 border-white/25 text-white"
                                  : "bg-[var(--myraa-surface)] border-[var(--myraa-border)] text-[var(--myraa-text-primary)]"
                              }`}
                            >
                              {att.type.startsWith("image/") ? (
                                <ImageIcon size={13} strokeWidth={1.5} className="shrink-0" />
                              ) : (
                                <FileText size={13} strokeWidth={1.5} className="shrink-0" />
                              )}
                              <span className="max-w-[140px] truncate font-medium">{att.name}</span>
                              <span className="text-xs opacity-75 tabular-nums">({formatFileSize(att.size)})</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Main Message Text */}
                      <div className="whitespace-pre-wrap break-words">{message.content}</div>

                      {/* Streaming Indicator */}
                      {message.status === "streaming" && (
                        <div className="mt-2 flex items-center gap-2 text-xs text-[var(--myraa-accent)]">
                          <span className="w-1.5 h-1.5 rounded-full bg-[var(--myraa-accent)] myraa-live-pulse" />
                          <span className="font-mono">Generating response</span>
                        </div>
                      )}

                      {/* Assistant Bubble Actions Bar */}
                      {!isUser && (
                        <div className="mt-2.5 pt-2 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between text-xs text-[var(--myraa-text-muted)]">
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleCopyMessage(message.id, message.content)}
                              className="p-1.5 rounded-md hover:bg-[var(--myraa-surface)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer"
                              title="Copy message"
                            >
                              {isCopied ? <Check size={13} strokeWidth={1.5} className="text-[var(--myraa-positive)]" /> : <Copy size={13} strokeWidth={1.5} />}
                            </button>

                            <button
                              type="button"
                              onClick={() => handleSpeakAloud(message.content)}
                              className="p-1.5 rounded-md hover:bg-[var(--myraa-surface)] hover:text-[var(--myraa-text-primary)] transition-colors duration-150 cursor-pointer"
                              title="Read response aloud"
                            >
                              <Volume2 size={13} strokeWidth={1.5} />
                            </button>
                          </div>

                          <button
                            type="button"
                            onClick={() => toggleLike(message.id)}
                            className={`p-1.5 rounded-md transition-colors duration-150 cursor-pointer ${
                              isLiked
                                ? "text-[var(--myraa-accent)] bg-[var(--myraa-accent-soft)]"
                                : "hover:bg-[var(--myraa-surface)] hover:text-[var(--myraa-text-primary)]"
                            }`}
                            title={isLiked ? "Helpful" : "Mark as helpful"}
                          >
                            <ThumbsUp size={13} strokeWidth={1.5} />
                          </button>
                        </div>
                      )}
                    </div>
                  </motion.div>
                );
              })}

              {/* Dynamic Thinking State Indicator */}
              {characterState === "thinking" && messages[messages.length - 1]?.role === "user" && (
                <motion.div
                  initial={{ opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                  className="flex items-center gap-2 myraa-surface-subtle px-3.5 py-2.5 rounded-xl max-w-xs"
                >
                  <span className="w-2.5 h-2.5 rounded-full border-2 border-[var(--myraa-accent)] border-t-transparent animate-spin" />
                  <span className="text-xs font-mono text-[var(--myraa-text-secondary)]">MYRAA is thinking</span>
                </motion.div>
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* Scroll-To-Bottom Button */}
            {showScrollBottom && (
              <div className="absolute bottom-36 right-6 z-20">
                <button
                  type="button"
                  onClick={() => scrollToBottom("smooth")}
                  className="myraa-surface-elevated px-3 h-8 rounded-lg text-[var(--myraa-accent)] hover:bg-[var(--myraa-surface-raised)] transition-colors duration-150 cursor-pointer flex items-center gap-1.5 text-xs font-medium"
                  title="Scroll to latest messages"
                >
                  <ArrowDown size={14} strokeWidth={1.5} />
                  <span>Latest</span>
                </button>
              </div>
            )}

            {/* 3. QUICK PROMPT SHELF */}
            <div className="px-5 py-2.5 border-t border-[var(--myraa-border-subtle)] bg-[var(--myraa-surface)] shrink-0 overflow-x-auto no-scrollbar">
              <div className="flex items-center gap-2 min-w-max">
                <span className="text-xs text-[var(--myraa-text-muted)] font-medium">
                  Prompts
                </span>
                {QUICK_PROMPTS.map((qp, idx) => {
                  const Icon = qp.Icon;
                  return (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => handleSend(qp.prompt)}
                      className="myraa-control text-xs font-sans h-7 px-2.5 rounded-lg text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)] cursor-pointer flex items-center gap-1.5"
                    >
                      <Icon size={13} strokeWidth={1.5} className="text-[var(--myraa-text-muted)]" />
                      <span>{qp.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 4. MESSAGE INPUT AREA */}
            <div className="p-4 sm:p-5 border-t border-[var(--myraa-border-subtle)] shrink-0 bg-[var(--myraa-surface)]">
              {/* Attachment Preview Tray */}
              {attachments.length > 0 && (
                <div className="mb-2.5 flex flex-wrap gap-2">
                  {attachments.map((att) => (
                    <div
                      key={att.id}
                      className="myraa-surface-subtle px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-xs text-[var(--myraa-text-primary)]"
                    >
                      {att.type.startsWith("image/") ? (
                        <ImageIcon size={13} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                      ) : (
                        <FileText size={13} strokeWidth={1.5} className="text-[var(--myraa-accent)]" />
                      )}
                      <span className="max-w-[130px] truncate font-medium">{att.name}</span>
                      <span className="text-xs text-[var(--myraa-text-muted)] tabular-nums">({formatFileSize(att.size)})</span>
                      <button
                        type="button"
                        onClick={() => removeAttachment(att.id)}
                        className="text-[var(--myraa-text-muted)] hover:text-[var(--myraa-negative)] transition-colors duration-150 cursor-pointer p-0.5"
                        title="Remove attachment"
                      >
                        <X size={12} strokeWidth={1.5} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Input Box */}
              <div className="rounded-xl border border-[var(--myraa-border)] bg-[var(--myraa-surface-raised)] focus-within:border-[var(--myraa-accent)] p-2 transition-colors duration-150 flex items-end gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  onChange={(e) => handleFiles(e.target.files)}
                  className="hidden"
                  data-testid="chat-file-input"
                />

                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="h-8 w-8 flex items-center justify-center rounded-lg text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] hover:bg-[var(--myraa-surface)] transition-colors duration-150 cursor-pointer shrink-0"
                  title="Attach file or image"
                  data-testid="chat-attachment-btn"
                >
                  <Paperclip size={16} strokeWidth={1.5} />
                </button>

                <textarea
                  ref={textareaRef}
                  value={inputText}
                  onChange={handleTextareaInput}
                  onKeyDown={handleKeyDown}
                  placeholder="Ask MYRAA or press mic to speak"
                  rows={1}
                  className="flex-1 bg-transparent border-none text-[var(--myraa-text-primary)] placeholder:text-[var(--myraa-text-muted)] text-sm font-sans resize-none focus:outline-none max-h-36 py-1 leading-normal"
                  data-testid="chat-input"
                />

                <button
                  type="button"
                  onClick={onToggleVoice}
                  className={`h-8 w-8 flex items-center justify-center rounded-lg transition-colors duration-150 cursor-pointer shrink-0 relative ${
                    sessionState === "listening" || sessionState === "speaking"
                      ? "bg-[#0369A1] text-white dark:bg-[#38BDF8] dark:text-[#111317]"
                      : "text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] hover:bg-[var(--myraa-surface)]"
                  }`}
                  title={
                    sessionState === "disconnected"
                      ? "Start live voice conversation with MYRAA"
                      : "Pause voice session"
                  }
                  data-testid="chat-mic-btn"
                >
                  <Mic size={16} strokeWidth={1.5} />
                  {(sessionState === "listening" || sessionState === "speaking") && (
                    <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-[var(--myraa-positive)] myraa-live-pulse" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => handleSend()}
                  disabled={!inputText.trim() && attachments.length === 0}
                  className={`h-8 w-8 rounded-lg transition-opacity duration-150 cursor-pointer shrink-0 flex items-center justify-center ${
                    inputText.trim() || attachments.length > 0
                      ? "bg-[#0369A1] text-white dark:bg-[#EEF0F5] dark:text-[#111317] hover:opacity-90 active:scale-[0.98]"
                      : "bg-[var(--myraa-surface)] text-[var(--myraa-text-muted)] border border-[var(--myraa-border)] cursor-not-allowed"
                  }`}
                  title="Send message (Enter)"
                  data-testid="chat-send-btn"
                >
                  <Send size={15} strokeWidth={1.5} />
                </button>
              </div>

              {/* Bottom Keyboard Hint */}
              <div className="mt-2 px-1 flex items-center justify-between text-xs text-[var(--myraa-text-muted)]">
                <span className="flex items-center gap-1.5">
                  <span className="myraa-keycap">Enter</span>
                  <span>to send ·</span>
                  <span className="myraa-keycap">Shift+Enter</span>
                  <span>for newline</span>
                </span>
                <span className="font-mono">Gemini Live</span>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
