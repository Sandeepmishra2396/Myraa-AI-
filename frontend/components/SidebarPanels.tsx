import React from "react";
import {
  Brain,
  Cpu,
  Info,
  Mic,
  Power,
  Settings as SettingsIcon,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";

export type SettingsTabId =
  | "general"
  | "personality"
  | "voice"
  | "system"
  | "security"
  | "memory"
  | "about";

export interface SidebarPanelsProps {
  showChat: boolean;
  showMemoryDashboard: boolean;
  showProjectsDashboard: boolean;
  showResearchWorkspace: boolean;
  showAgentWorkspace: boolean;
  showControlPlane?: boolean;
  showControlHub: boolean;
  showVisionModal: boolean;
  showSettings: boolean;
  settingsRequestedTab: SettingsTabId;
  continuousScreenEnabled: boolean;
  isScreenSharing: boolean;
  chatMessageCount: number;
  memoryCount: number;
  hasLastCodeChange: boolean;
  themeMode: "light" | "dark";
  voiceMode?: string;
  wakeWordEnabled: boolean;
  isRemoteHost: boolean;
  desktopGateInfo: { unlocked: boolean; isConfigured: boolean } | null;
  onNavigateHome: () => void;
  onToggleChat: () => void;
  onOpenMemory: () => void;
  onOpenProjects: () => void;
  onOpenResearch: () => void;
  onOpenVision: () => void;
  onOpenAgents: () => void;
  onOpenControlPlane?: () => void;
  onOpenControl: () => void;
  onOpenAllSettings: () => void;
  onOpenSettingsSection: (tab: SettingsTabId) => void;
  onCloseMobileSidebar: () => void;
}

interface SidebarRowDef {
  id: string;
  label: string;
  status: string;
  statusClass?: string;
  active: boolean;
  activeBorderClass: string;
  hoverLabelClass: string;
  icon: React.ReactNode;
  testId?: string;
  onClick: () => void;
}

export const SidebarPanels: React.FC<SidebarPanelsProps> = ({
  showChat,
  showMemoryDashboard,
  showProjectsDashboard,
  showResearchWorkspace,
  showAgentWorkspace,
  showControlPlane = false,
  showControlHub,
  showVisionModal,
  showSettings,
  settingsRequestedTab,
  continuousScreenEnabled,
  isScreenSharing,
  chatMessageCount,
  memoryCount,
  hasLastCodeChange,
  themeMode,
  voiceMode,
  wakeWordEnabled,
  isRemoteHost,
  desktopGateInfo,
  onNavigateHome,
  onToggleChat,
  onOpenMemory,
  onOpenProjects,
  onOpenResearch,
  onOpenVision,
  onOpenAgents,
  onOpenControlPlane,
  onOpenControl,
  onOpenAllSettings,
  onOpenSettingsSection,
  onCloseMobileSidebar,
}) => {
  const wrapMobileClose = (action: () => void) => () => {
    action();
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      onCloseMobileSidebar();
    }
  };

  const isHomeActive =
    !showChat &&
    !showMemoryDashboard &&
    !showProjectsDashboard &&
    !showResearchWorkspace &&
    !showAgentWorkspace &&
    !showControlPlane &&
    !showControlHub &&
    !showVisionModal &&
    !showSettings;

  const isVisionActive = continuousScreenEnabled || isScreenSharing;

  const navItems: SidebarRowDef[] = [
    {
      id: "home",
      label: "HOME",
      status: "HOME",
      active: isHomeActive,
      activeBorderClass:
        "bg-sky-50 dark:bg-[#111722] border-[#0284C7]/40 dark:border-[#00F0FF]/40",
      hoverLabelClass: "group-hover:text-[#0284C7] dark:group-hover:text-[#00F0FF]",
      icon: <span className="text-xs leading-none text-[#0284C7] dark:text-[#00F0FF]">🏠</span>,
      onClick: wrapMobileClose(onNavigateHome),
    },
    {
      id: "chat",
      label: "CHAT",
      status: chatMessageCount > 1 ? `${chatMessageCount} MSGS` : "READY",
      active: showChat,
      activeBorderClass:
        "bg-sky-50 dark:bg-[#111722] border-[#0284C7]/40 dark:border-[#3B82F6]/50",
      hoverLabelClass: "group-hover:text-[#0284C7] dark:group-hover:text-[#3B82F6]",
      icon: <span className="text-xs leading-none text-[#0284C7] dark:text-[#3B82F6]">💬</span>,
      testId: "nav-chat-btn",
      onClick: wrapMobileClose(onToggleChat),
    },
    {
      id: "memory",
      label: "MEMORY",
      status: memoryCount > 0 ? `${memoryCount}` : "SYNC",
      active: showMemoryDashboard,
      activeBorderClass:
        "bg-purple-50 dark:bg-[#111722] border-purple-400/40 dark:border-[#00F0FF]/40",
      hoverLabelClass: "group-hover:text-[#8B5CF6]",
      icon: <span className="text-xs leading-none text-[#8B5CF6]">🧠</span>,
      testId: "nav-memory-btn",
      onClick: wrapMobileClose(onOpenMemory),
    },
    {
      id: "projects",
      label: "PROJECTS",
      status: hasLastCodeChange ? "ACTIVE" : "LIVE",
      active: showProjectsDashboard,
      activeBorderClass:
        "bg-sky-50 dark:bg-[#111722] border-[#0284C7]/40 dark:border-[#3B82F6]/40",
      hoverLabelClass: "group-hover:text-blue-600 dark:group-hover:text-blue-400",
      icon: <span className="text-xs leading-none text-blue-600 dark:text-blue-400">📁</span>,
      testId: "nav-projects-btn",
      onClick: wrapMobileClose(onOpenProjects),
    },
    {
      id: "research",
      label: "RESEARCH",
      status: "DATA",
      active: showResearchWorkspace,
      activeBorderClass:
        "bg-sky-50 dark:bg-[#111722] border-[#0284C7]/40 dark:border-[#00F0FF]/40",
      hoverLabelClass: "group-hover:text-[#0284C7] dark:group-hover:text-[#00F0FF]",
      icon: <span className="text-xs leading-none text-[#0284C7] dark:text-[#00F0FF]">🔎</span>,
      testId: "nav-research-btn",
      onClick: wrapMobileClose(onOpenResearch),
    },
    {
      id: "vision",
      label: "VISION",
      status: isVisionActive ? "ACTIVE" : "READY",
      statusClass: "text-emerald-600 dark:text-emerald-400",
      active: isVisionActive || showVisionModal,
      activeBorderClass:
        "bg-emerald-50 dark:bg-[#111722] border-emerald-500/40",
      hoverLabelClass: "group-hover:text-emerald-500",
      icon: (
        <span
          className={`text-xs leading-none ${
            isVisionActive ? "text-emerald-500" : "text-slate-400 dark:text-[#8994A6]"
          }`}
        >
          👁
        </span>
      ),
      testId: "nav-vision-btn",
      onClick: wrapMobileClose(onOpenVision),
    },
    {
      id: "agents",
      label: "AGENTS",
      status: "FLOW",
      statusClass: "text-[#8B5CF6]",
      active: showAgentWorkspace,
      activeBorderClass:
        "bg-purple-50 dark:bg-[#111722] border-[#8B5CF6]/40",
      hoverLabelClass: "group-hover:text-[#8B5CF6]",
      icon: <span className="text-xs leading-none text-[#8B5CF6]">🤖</span>,
      testId: "nav-agents-btn",
      onClick: wrapMobileClose(onOpenAgents),
    },
    ...(onOpenControlPlane
      ? [
          {
            id: "plans",
            label: "PLANS & DAG",
            status: "LIVE",
            statusClass: "text-sky-600 dark:text-[#00F0FF]",
            active: showControlPlane,
            activeBorderClass:
              "bg-sky-50 dark:bg-[#111722] border-sky-500/40 dark:border-[#00F0FF]/40",
            hoverLabelClass: "group-hover:text-sky-600 dark:group-hover:text-[#00F0FF]",
            icon: <span className="text-xs leading-none text-sky-600 dark:text-[#00F0FF]">🧭</span>,
            testId: "nav-control-plane-btn",
            onClick: wrapMobileClose(onOpenControlPlane),
          },
        ]
      : []),
    {
      id: "control",
      label: "CONTROL",
      status: "HUB",
      active: showControlHub,
      activeBorderClass:
        "bg-amber-50 dark:bg-[#111722] border-amber-500/40",
      hoverLabelClass: "group-hover:text-amber-500",
      icon: <span className="text-xs leading-none text-amber-500">⚡</span>,
      testId: "nav-control-btn",
      onClick: wrapMobileClose(onOpenControl),
    },
  ];

  const settingsDefinitions: Array<{
    id: SettingsTabId;
    label: string;
    icon: React.ComponentType<{ size?: number; className?: string }>;
    badge: string;
    iconColor: string;
  }> = [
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
      badge: (voiceMode || "FRIENDLY").toUpperCase(),
      iconColor: "text-cyan-500 dark:text-[#00F0FF]",
    },
    {
      id: "voice",
      label: "VOICE",
      icon: Mic,
      badge: wakeWordEnabled ? "WAKE ON" : "READY",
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
        : "SAFE",
      iconColor: "text-emerald-500 dark:text-emerald-400",
    },
    {
      id: "memory",
      label: "MEMORY",
      icon: Brain,
      badge: memoryCount > 0 ? `${memoryCount}` : "ACTIVE",
      iconColor: "text-[#8B5CF6]",
    },
    {
      id: "about",
      label: "ABOUT",
      icon: Info,
      badge: "v2.5",
      iconColor: "text-slate-500 dark:text-[#8994A6]",
    },
  ];

  const settingsItems: SidebarRowDef[] = settingsDefinitions.map((item) => {
    const Icon = item.icon;
    return {
      id: item.id,
      label: item.label,
      status: item.badge,
      active: showSettings && settingsRequestedTab === item.id,
      activeBorderClass:
        "bg-sky-50 dark:bg-[#111722] border-[#0284C7]/40 dark:border-[#00F0FF]/40",
      hoverLabelClass: "group-hover:text-[#0284C7] dark:group-hover:text-[#00F0FF]",
      icon: <Icon size={13} className={item.iconColor} />,
      testId: `sidebar-settings-${item.id}-btn`,
      onClick: wrapMobileClose(() => onOpenSettingsSection(item.id)),
    };
  });

  const renderRow = (row: SidebarRowDef) => (
    <button
      key={row.id}
      type="button"
      data-testid={row.testId}
      onClick={row.onClick}
      className={`w-full h-6 px-2 rounded-lg border text-left transition-colors flex items-center gap-1.5 lg:gap-2 group cursor-pointer ${
        row.active
          ? `${row.activeBorderClass} text-slate-900 dark:text-[#F4F7FB]`
          : "border-transparent hover:bg-slate-100 dark:hover:bg-[#111722]/80 text-slate-600 dark:text-[#8994A6] hover:text-slate-900 dark:hover:text-[#F4F7FB]"
      }`}
    >
      <span className="w-4 h-4 shrink-0 flex items-center justify-center">{row.icon}</span>
      <span
        className={`flex-1 min-w-0 truncate font-mono font-semibold tracking-wider text-slate-900 dark:text-[#F4F7FB] text-[10.5px] leading-none ${row.hoverLabelClass}`}
      >
        {row.label}
      </span>
      <span
        className={`w-12 lg:w-16 shrink-0 text-right text-[9px] font-mono leading-none tabular-nums whitespace-nowrap truncate ${
          row.statusClass || "text-slate-500 dark:text-[#8994A6]"
        }`}
      >
        {row.status}
      </span>
    </button>
  );

  return (
    <>
      {/* Mobile backdrop */}
      <div
        className="fixed inset-0 z-40 bg-black/55 backdrop-blur-xs md:hidden"
        onClick={onCloseMobileSidebar}
        aria-hidden="true"
      />

      <aside
        className="fixed inset-x-3 top-14 bottom-3 z-50 md:static md:inset-auto md:z-auto md:col-span-3 md:h-full flex flex-col gap-2 min-h-0 overflow-y-auto md:overflow-hidden"
        aria-label="Sidebar Navigation and Settings"
        data-testid="left-sidebar"
      >
        {/* TOP BOX: NAVIGATION */}
        <div className="md:flex-[8] min-h-0 flex flex-col justify-between neural-glass-panel rounded-2xl p-2 overflow-y-auto">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 px-2 pb-1.5 border-b border-slate-200 dark:border-[#202938]/60">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-4 shrink-0 flex items-center justify-center">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#0284C7] dark:bg-[#00F0FF] shadow-[0_0_6px_#0284C7]" />
                </span>
                <span className="text-[10.5px] font-mono font-bold tracking-wider text-slate-500 dark:text-[#8994A6] uppercase truncate">
                  NAVIGATION
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="w-12 lg:w-16 text-right text-[9.5px] font-mono text-slate-500 dark:text-[#8994A6] whitespace-nowrap">
                  ONLINE
                </span>
                <button
                  type="button"
                  onClick={onCloseMobileSidebar}
                  className="md:hidden p-1 rounded-lg text-slate-500 hover:text-slate-900 dark:text-[#8994A6] dark:hover:text-[#F4F7FB] cursor-pointer"
                  aria-label="Close sidebar"
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            <nav className="space-y-0.5" aria-label="Primary Navigation">
              {navItems.map(renderRow)}
            </nav>
          </div>

          <div className="px-2 pt-1.5 mt-1 border-t border-slate-200 dark:border-[#202938]/60 flex items-center justify-between gap-2 text-[9.5px] font-mono text-slate-500 dark:text-[#8994A6]">
            <span>SYSTEM</span>
            <span className="w-12 lg:w-16 text-right text-[#0284C7] dark:text-[#00F0FF]/90 font-medium tabular-nums whitespace-nowrap">
              {navItems.length} ONLINE
            </span>
          </div>
        </div>

        {/* BOTTOM BOX: SETTINGS */}
        <div
          className="md:flex-[7] min-h-0 flex flex-col justify-between neural-glass-panel rounded-2xl p-2 overflow-y-auto"
          data-testid="sidebar-settings-panel"
        >
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 px-2 pb-1.5 border-b border-slate-200 dark:border-[#202938]/60">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-4 shrink-0 flex items-center justify-center">
                  <SettingsIcon size={12} className="text-[#0284C7] dark:text-[#00F0FF]" />
                </span>
                <span className="text-[10.5px] font-mono font-bold tracking-wider text-slate-500 dark:text-[#8994A6] uppercase truncate">
                  SETTINGS
                </span>
              </div>
              <button
                type="button"
                onClick={wrapMobileClose(onOpenAllSettings)}
                className="w-12 lg:w-16 shrink-0 text-right text-[9.5px] font-mono text-[#0284C7] dark:text-[#00F0FF] hover:underline cursor-pointer whitespace-nowrap"
                data-testid="sidebar-settings-config-btn"
              >
                CONFIG
              </button>
            </div>

            <div className="space-y-0.5">{settingsItems.map(renderRow)}</div>
          </div>

          <div className="px-2 pt-1.5 mt-1 border-t border-slate-200 dark:border-[#202938]/60 flex items-center justify-between gap-2 text-[9.5px] font-mono text-slate-500 dark:text-[#8994A6]">
            <span>PREFERENCES</span>
            <span className="w-12 lg:w-16 text-right text-[#0284C7] dark:text-[#00F0FF]/90 font-medium tabular-nums whitespace-nowrap">
              {settingsItems.length} ITEMS
            </span>
          </div>
        </div>
      </aside>
    </>
  );
};
