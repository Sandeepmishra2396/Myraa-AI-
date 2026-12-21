import React, { useState, useEffect, useRef, useCallback } from "react";
import { AvatarRenderer } from "./AvatarRenderer";
import { LiveState } from "../lib/audio";
import { MyraaEmotion } from "./MyraaCoreVisualizer";
import { Mic, Power, Volume2, Maximize2, X, Layers } from "lucide-react";

// Electron window.myraa interface definition
declare global {
  interface Window {
    myraa?: {
      isDesktop?: boolean;
      platform?: string;
      version?: string;
      openFloating?: () => void;
      closeFloating?: () => void;
      toggleFloating?: () => void;
      focusMain?: () => void;
      moveFloatingWindow?: (dx: number, dy: number) => void;
      setAlwaysOnTop?: (val: boolean) => void;
      syncFloatingState?: (state: any) => void;
      requestFloatingState?: () => void;
      onFloatingState?: (callback: (state: any) => void) => () => void;
      onFloatingStateRequest?: (callback: () => void) => () => void;
      toggleMic?: () => void;
      onToggleMic?: (callback: () => void) => () => void;
      showFloatingContextMenu?: (options: any) => void;
      onFloatingSetting?: (callback: (setting: any) => void) => () => void;
    };
  }
}

export const FloatingAvatarApp: React.FC = () => {
  const [characterState, setCharacterState] = useState<"idle" | "thinking" | "talking">("idle");
  const [liveState, setLiveState] = useState<LiveState>("disconnected");
  const [activeEmotion, setActiveEmotion] = useState<MyraaEmotion>("idle");
  const [themeColor, setThemeColor] = useState<string>("charcoal");
  const [, setAudioLevel] = useState<number>(0);
  const [, setAlwaysOnTop] = useState<boolean>(true);
  const [transparentBackground, setTransparentBackground] = useState<boolean>(false);
  const [isHovered, setIsHovered] = useState<boolean>(false);

  // Mouse drag tracking for smooth high-DPI movement
  const isDraggingRef = useRef(false);
  const lastMousePosRef = useRef({ x: 0, y: 0 });

  // Subscribe to state updates from the authoritative Main Window via IPC
  useEffect(() => {
    // Make sure html and body have transparent backgrounds
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";

    if (!window.myraa?.onFloatingState) return;

    const cleanupState = window.myraa.onFloatingState((state) => {
      if (!state) return;
      if (state.characterState) setCharacterState(state.characterState);
      if (state.liveState) setLiveState(state.liveState);
      if (state.activeEmotion) setActiveEmotion(state.activeEmotion);
      if (state.themeColor) setThemeColor(state.themeColor);
      if (typeof state.audioLevel === "number") setAudioLevel(state.audioLevel);
    });

    const cleanupSettings = window.myraa.onFloatingSetting?.((setting) => {
      if (!setting) return;
      if (typeof setting.alwaysOnTop === "boolean") {
        setAlwaysOnTop(setting.alwaysOnTop);
      }
      if (typeof setting.transparentBackground === "boolean") {
        setTransparentBackground(setting.transparentBackground);
      }
    });

    // Request latest state immediately on mount
    window.myraa.requestFloatingState?.();

    return () => {
      cleanupState?.();
      cleanupSettings?.();
    };
  }, []);

  // Window drag handlers (combines native -webkit-app-region with delta fallback)
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return; // only left click drags
    isDraggingRef.current = true;
    lastMousePosRef.current = { x: e.screenX, y: e.screenY };
  }, []);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingRef.current) return;
      const dx = e.screenX - lastMousePosRef.current.x;
      const dy = e.screenY - lastMousePosRef.current.y;
      lastMousePosRef.current = { x: e.screenX, y: e.screenY };

      if (Math.abs(dx) > 0 || Math.abs(dy) > 0) {
        window.myraa?.moveFloatingWindow?.(dx, dy);
      }
    };

    const handleMouseUp = () => {
      isDraggingRef.current = false;
    };

    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp);

    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
    };
  }, []);

  // Double click avatar focuses the main MYRAA app
  const handleDoubleClick = () => {
    window.myraa?.focusMain?.();
  };

  // Right-click opens native context menu
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    window.myraa?.showFloatingContextMenu?.({
      transparentBackground,
    });
  };

  // Toggle mic action relays to main window
  const handleToggleMic = () => {
    window.myraa?.toggleMic?.();
  };

  const toggleBackgroundRemoval = () => {
    setTransparentBackground((prev) => !prev);
  };

  return (
    <div
      className="relative w-screen h-screen overflow-hidden bg-transparent select-none flex flex-col items-center justify-between p-2"
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      {/* 1. Subtle Stage Backdrop (Only in feathered mode) */}
      {!transparentBackground && (
        <div className="absolute inset-4 rounded-full opacity-25 pointer-events-none bg-[radial-gradient(circle,rgba(56,189,248,0.16)_0%,transparent_72%)]" />
      )}

      {/* 2. AVATAR STAGE */}
      <div className="relative w-full flex-1 flex items-center justify-center pointer-events-none">
        <div className="w-[280px] h-[310px] relative flex items-center justify-center">
          <AvatarRenderer
            characterState={characterState}
            liveState={liveState}
            activeEmotion={activeEmotion}
            themeColor={themeColor}
            isFloatingMode={true}
            enableChromaKey={transparentBackground}
          />
        </div>
      </div>

      {/* 3. FLOATING CONTROL STRIP */}
      <div
        className={`relative z-30 transition-[opacity,transform] duration-200 flex items-center gap-2 px-3 py-1.5 rounded-xl border border-white/10 bg-[#171A20]/90 backdrop-blur-md shadow-lg ${
          isHovered || liveState !== "disconnected" ? "opacity-95 translate-y-0" : "opacity-45 translate-y-1"
        }`}
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        onMouseDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {/* Mic / Connection Toggle */}
        <button
          onClick={handleToggleMic}
          className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors duration-150 cursor-pointer ${
            liveState === "disconnected"
              ? "bg-white/10 hover:bg-white/15 text-white/80"
              : liveState === "listening" || liveState === "speaking"
              ? "bg-[#38BDF8] text-[#111317]"
              : "bg-[#F59E0B] text-[#111317]"
          }`}
          title={
            liveState === "disconnected"
              ? "Awake Myraa Voice"
              : liveState === "listening"
              ? "Listening (Click to sleep)"
              : "Speaking"
          }
        >
          {liveState === "disconnected" ? (
            <Power size={14} strokeWidth={1.5} />
          ) : liveState === "connecting" ? (
            <div className="w-3.5 h-3.5 border-2 border-[#111317] border-t-transparent rounded-full animate-spin" />
          ) : liveState === "listening" ? (
            <Mic size={14} strokeWidth={1.5} />
          ) : (
            <Volume2 size={14} strokeWidth={1.5} />
          )}
        </button>

        {/* State Label */}
        <span className="text-xs font-mono text-[#EEF0F5] px-1 font-medium">
          {characterState === "talking"
            ? "Talking"
            : characterState === "thinking"
            ? "Thinking"
            : liveState === "listening"
            ? "Listening"
            : "Idle"}
        </span>

        {/* Transparent Background Toggle Button */}
        <button
          onClick={toggleBackgroundRemoval}
          className={`p-1.5 rounded-lg transition-colors duration-150 cursor-pointer ${
            transparentBackground
              ? "text-[#38BDF8] bg-[#38BDF8]/15 hover:bg-[#38BDF8]/25"
              : "text-white/60 hover:text-white hover:bg-white/10"
          }`}
          title={
            transparentBackground
              ? "Transparent Background: ON (Chroma Key)"
              : "Transparent Background: OFF (Feathered Mask)"
          }
        >
          <Layers size={14} strokeWidth={1.5} />
        </button>

        {/* Open Main Window */}
        <button
          onClick={() => window.myraa?.focusMain?.()}
          className="p-1.5 rounded-lg text-white/60 hover:text-white hover:bg-white/10 transition-colors duration-150 cursor-pointer"
          title="Open Full MYRAA Application"
        >
          <Maximize2 size={14} strokeWidth={1.5} />
        </button>

        {/* Close/Hide Floating Window */}
        <button
          onClick={() => window.myraa?.closeFloating?.()}
          className="p-1.5 rounded-lg text-white/60 hover:text-[#E5484D] hover:bg-white/10 transition-colors duration-150 cursor-pointer"
          title="Hide Floating Avatar"
        >
          <X size={14} strokeWidth={1.5} />
        </button>
      </div>
    </div>
  );
};
export default FloatingAvatarApp;
