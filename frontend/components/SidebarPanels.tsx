import React from "react";
import {
  Bot,
  Brain,
  Cpu,
  Eye,
  Folder,
  Home,
  Info,
  MessageSquare,
  Mic,
  Power,
  Search,
  Settings as SettingsIcon,
  ShieldCheck,
  SlidersHorizontal,
  Smile,
  Workflow,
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

  const formatModeLabel = (val?: string) => {
    const raw = (val || "Friendly").trim();
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  };

  const navItems: SidebarRowDef[] = [
    {
      id: "home",
      label: "Home",
      status: "Stage",
      active: isHomeActive,
      icon: <Home size={16} strokeWidth={1.5} />,
      onClick: wrapMobileClose(onNavigateHome),
    },
    {
      id: "chat",
      label: "Chat",
      status: chatMessageCount > 1 ? `${chatMessageCount} msgs` : "Ready",
      active: showChat,
      icon: <MessageSquare size={16} strokeWidth={1.5} />,
      testId: "nav-chat-btn",
      onClick: wrapMobileClose(onToggleChat),
    },
    {
      id: "memory",
      label: "Memory",
      status: memoryCount > 0 ? `${memoryCount}` : "Synced",
      active: showMemoryDashboard,
      icon: <Brain size={16} strokeWidth={1.5} />,
      testId: "nav-memory-btn",
      onClick: wrapMobileClose(onOpenMemory),
    },
    {
      id: "projects",
      label: "Projects",
      status: hasLastCodeChange ? "Active" : "Live",
      active: showProjectsDashboard,
      icon: <Folder size={16} strokeWidth={1.5} />,
      testId: "nav-projects-btn",
      onClick: wrapMobileClose(onOpenProjects),
    },
    {
      id: "research",
      label: "Research",
      status: "Index",
      active: showResearchWorkspace,
      icon: <Search size={16} strokeWidth={1.5} />,
      testId: "nav-research-btn",
      onClick: wrapMobileClose(onOpenResearch),
    },
    {
      id: "vision",
      label: "Vision",
      status: isVisionActive ? "Active" : "Ready",
      statusClass: isVisionActive ? "text-[var(--myraa-positive)] font-medium" : undefined,
      active: isVisionActive || showVisionModal,
      icon: <Eye size={16} strokeWidth={1.5} />,
      testId: "nav-vision-btn",
      onClick: wrapMobileClose(onOpenVision),
    },
    {
      id: "agents",
      label: "Agents",
      status: "Flow",
      active: showAgentWorkspace,
      icon: <Bot size={16} strokeWidth={1.5} />,
      testId: "nav-agents-btn",
      onClick: wrapMobileClose(onOpenAgents),
    },
    ...(onOpenControlPlane
      ? [
          {
            id: "plans",
            label: "Plans & DAG",
            status: "Live",
            active: showControlPlane,
            icon: <Workflow size={16} strokeWidth={1.5} />,
            testId: "nav-control-plane-btn",
            onClick: wrapMobileClose(onOpenControlPlane),
          },
        ]
      : []),
    {
      id: "control",
      label: "Control",
      status: "Hub",
      active: showControlHub,
      icon: <SlidersHorizontal size={16} strokeWidth={1.5} />,
      testId: "nav-control-btn",
      onClick: wrapMobileClose(onOpenControl),
    },
  ];

  const settingsDefinitions: Array<{
    id: SettingsTabId;
    label: string;
    icon: React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>;
    badge: string;
  }> = [
    {
      id: "general",
      label: "General",
      icon: Power,
      badge: themeMode === "light" ? "Light" : "Dark",
    },
    {
      id: "personality",
      label: "Personality",
      icon: Smile,
      badge: formatModeLabel(voiceMode),
    },
    {
      id: "voice",
      label: "Voice",
      icon: Mic,
      badge: wakeWordEnabled ? "Wake on" : "Ready",
    },
    {
      id: "system",
      label: "System",
      icon: Cpu,
      badge: isRemoteHost ? "Cloud" : "Local",
    },
    {
      id: "security",
      label: "Security",
      icon: ShieldCheck,
      badge: desktopGateInfo?.isConfigured
        ? desktopGateInfo.unlocked
          ? "Unlocked"
          : "Locked"
        : "Safe",
    },
    {
      id: "memory",
      label: "Memory",
      icon: Brain,
      badge: memoryCount > 0 ? `${memoryCount}` : "Active",
    },
    {
      id: "about",
      label: "About",
      icon: Info,
      badge: "v2.5",
    },
  ];

  const settingsItems: SidebarRowDef[] = settingsDefinitions.map((item) => {
    const Icon = item.icon;
    return {
      id: item.id,
      label: item.label,
      status: item.badge,
      active: showSettings && settingsRequestedTab === item.id,
      icon: <Icon size={16} strokeWidth={1.5} />,
      testId: `sidebar-settings-${item.id}-btn`,
      onClick: wrapMobileClose(() => onOpenSettingsSection(item.id)),
    };
  });

  const renderRow = (row: SidebarRowDef) => (
    <button
      key={row.id}
      type="button"
      data-testid={row.testId}
      data-nav-label={row.label.toUpperCase()}
      onClick={row.onClick}
      className={`w-full h-8 px-2.5 rounded-lg border text-left transition-colors duration-150 flex items-center gap-2 group cursor-pointer ${
        row.active
          ? "bg-[var(--myraa-surface-raised)] border-[var(--myraa-border-hover)] text-[var(--myraa-text-primary)] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
          : "border-transparent hover:bg-[var(--myraa-surface-raised)]/70 text-[var(--myraa-text-secondary)] hover:text-[var(--myraa-text-primary)]"
      }`}
    >
      <span
        className={`w-4 h-4 shrink-0 flex items-center justify-center transition-colors duration-150 ${
          row.active
            ? "text-[var(--myraa-accent)]"
            : "text-[var(--myraa-text-muted)] group-hover:text-[var(--myraa-text-secondary)]"
        }`}
      >
        {row.icon}
      </span>
      <span
        className={`flex-1 min-w-0 truncate text-[13px] leading-none ${
          row.active ? "font-medium text-[var(--myraa-text-primary)]" : "font-normal"
        }`}
      >
        {row.label}
      </span>
      <span
        className={`hidden lg:inline shrink-0 text-right text-xs font-mono leading-none tabular-nums whitespace-nowrap ${
          row.statusClass ||
          (row.active ? "text-[var(--myraa-accent)] font-medium" : "text-[var(--myraa-text-muted)]")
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
        className="fixed inset-0 z-40 bg-black/40 backdrop-blur-xs md:hidden"
        onClick={onCloseMobileSidebar}
        aria-hidden="true"
      />

      <aside
        className="fixed inset-x-3 top-16 bottom-3 z-50 md:static md:inset-auto md:z-auto md:col-span-3 md:h-full flex flex-col gap-3 min-h-0 overflow-y-auto md:overflow-hidden"
        aria-label="Sidebar Navigation and Settings"
        data-testid="left-sidebar"
      >
        {/* TOP PANEL: NAVIGATION */}
        <div className="md:flex-[8] min-h-0 flex flex-col justify-between myraa-surface rounded-2xl p-2 overflow-y-auto">
          <div>
            <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-2 mb-1 border-b border-[var(--myraa-border-subtle)]">
              <span className="text-xs font-medium text-[var(--myraa-text-muted)] truncate">
                Navigation
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-xs font-mono text-[var(--myraa-text-muted)] tabular-nums whitespace-nowrap">
                  {navItems.length} modules
                </span>
                <button
                  type="button"
                  onClick={onCloseMobileSidebar}
                  className="md:hidden p-1 rounded-md text-[var(--myraa-text-muted)] hover:text-[var(--myraa-text-primary)] cursor-pointer"
                  aria-label="Close sidebar"
                >
                  <X size={16} strokeWidth={1.5} />
                </button>
              </div>
            </div>

            <nav className="space-y-0.5" aria-label="Primary Navigation">
              {navItems.map(renderRow)}
            </nav>
          </div>

          <div className="px-2.5 pt-2 mt-2 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between gap-2 text-xs text-[var(--myraa-text-muted)]">
            <span>Workspace</span>
            <span className="font-mono text-[var(--myraa-positive)] tabular-nums">Online</span>
          </div>
        </div>

        {/* BOTTOM PANEL: SETTINGS */}
        <div
          className="md:flex-[7] min-h-0 flex flex-col justify-between myraa-surface rounded-2xl p-2 overflow-y-auto"
          data-testid="sidebar-settings-panel"
        >
          <div>
            <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-2 mb-1 border-b border-[var(--myraa-border-subtle)]">
              <div className="flex items-center gap-2 min-w-0">
                <SettingsIcon size={14} strokeWidth={1.5} className="text-[var(--myraa-text-muted)] shrink-0" />
                <span className="text-xs font-medium text-[var(--myraa-text-muted)] truncate">
                  Settings
                </span>
              </div>
              <button
                type="button"
                onClick={wrapMobileClose(onOpenAllSettings)}
                className="text-xs font-medium text-[var(--myraa-accent)] hover:underline cursor-pointer whitespace-nowrap"
                data-testid="sidebar-settings-config-btn"
              >
                All settings
              </button>
            </div>

            <div className="space-y-0.5">{settingsItems.map(renderRow)}</div>
          </div>

          <div className="px-2.5 pt-2 mt-2 border-t border-[var(--myraa-border-subtle)] flex items-center justify-between gap-2 text-xs text-[var(--myraa-text-muted)]">
            <span>Preferences</span>
            <span className="font-mono tabular-nums">{settingsItems.length} sections</span>
          </div>
        </div>
      </aside>
    </>
  );
};
