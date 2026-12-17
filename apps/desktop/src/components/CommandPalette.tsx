import { useEffect, useMemo, useRef, useState } from "react";
import type { Project, Task } from "@personal-agent/shared";
import {
  FolderGit2,
  LayoutGrid,
  Moon,
  PanelLeft,
  Search,
  Settings,
  Sparkles,
  Sun,
  FileDiff,
} from "lucide-react";
import { friendlyStatusLabel } from "../lib/labels.ts";
import { projectLabel } from "../lib/project-label.ts";
import { matchesTaskTitleSearch } from "../lib/task-search.ts";
import type { AppView } from "./Sidebar.tsx";
import type { ThemePreference } from "./SettingsSheet.tsx";

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  projects: Project[];
  activeProject: Project | null;
  tasks: Task[];
  activeView: AppView;
  canToggleRightPanel: boolean;
  sidebarCollapsed: boolean;
  theme: ThemePreference;
  onSelectProject: (projectId: string) => void;
  onSelectTask: (taskId: string) => void;
  onSelectView: (view: AppView) => void;
  onToggleSidebar: () => void;
  onToggleRightPanel: () => void;
  onChangeTheme: (next: ThemePreference) => void;
}

interface PaletteItem {
  id: string;
  group: "快捷操作" | "切换项目" | "任务";
  title: string;
  subtitle?: string;
  shortcut?: string;
  icon: "assistant" | "board" | "settings" | "sidebar" | "diff" | "theme" | "project" | "task";
  searchText: string;
  run: () => void;
}

export function CommandPalette({
  open,
  onClose,
  projects,
  activeProject,
  tasks,
  activeView,
  canToggleRightPanel,
  sidebarCollapsed,
  theme,
  onSelectProject,
  onSelectTask,
  onSelectView,
  onToggleSidebar,
  onToggleRightPanel,
  onChangeTheme,
}: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      setQuery("");
      setActiveIndex(0);
      if (!el.open) el.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (el.open) {
      el.close();
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [
      {
        id: "nav-assistant",
        group: "快捷操作",
        title: "切换到超级助理",
        shortcut: "⌘1",
        icon: "assistant",
        searchText: "超级助理 assistant chat 对话",
        run: () => onSelectView("assistant"),
      },
      ...(activeProject
        ? [
            {
              id: "nav-board",
              group: "快捷操作" as const,
              title: "切换到任务看板",
              subtitle: activeProject.name,
              shortcut: "⌘2",
              icon: "board" as const,
              searchText: "任务看板 board kanban",
              run: () => onSelectView("board"),
            },
          ]
        : []),
      {
        id: "nav-settings",
        group: "快捷操作",
        title: "打开设置",
        shortcut: "⌘3",
        icon: "settings",
        searchText: "设置 settings 配置",
        run: () => onSelectView("settings"),
      },
      {
        id: "toggle-sidebar",
        group: "快捷操作",
        title: sidebarCollapsed ? "展开左侧栏" : "收起左侧栏",
        shortcut: "⌘\\",
        icon: "sidebar",
        searchText: "侧栏 sidebar 折叠 展开",
        run: onToggleSidebar,
      },
      ...(canToggleRightPanel
        ? [
            {
              id: "toggle-diff",
              group: "快捷操作" as const,
              title: "展开 / 收起改动审阅栏",
              shortcut: "⌘.",
              icon: "diff" as const,
              searchText: "改动 diff 审阅面板 panel",
              run: onToggleRightPanel,
            },
          ]
        : []),
      {
        id: "toggle-theme",
        group: "快捷操作",
        title: theme === "dark" ? "切换为浅色主题" : "切换为深色主题",
        icon: "theme",
        searchText: "主题 theme 浅色 深色 light dark",
        run: () => onChangeTheme(theme === "dark" ? "light" : "dark"),
      },
    ];

    for (const p of projects) {
      const label = projectLabel(p, projects);
      list.push({
        id: `proj-${p.id}`,
        group: "切换项目",
        title: label,
        subtitle: p.id === activeProject?.id ? `当前项目 · ${p.rootPath}` : p.rootPath,
        icon: "project",
        searchText: `${label} ${p.name} ${p.rootPath}`,
        run: () => onSelectProject(p.id),
      });
    }

    const projectNameMap = new Map(projects.map((p) => [p.id, projectLabel(p, projects)]));
    // Prioritize current project's tasks first
    const sortedTasks = [...tasks].sort((a, b) => {
      const aCur = a.projectId === activeProject?.id ? 0 : 1;
      const bCur = b.projectId === activeProject?.id ? 0 : 1;
      if (aCur !== bCur) return aCur - bCur;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    for (const t of sortedTasks.slice(0, 60)) {
      const pName = t.projectId ? projectNameMap.get(t.projectId) : undefined;
      const status = friendlyStatusLabel(t.status, t.latestResult?.delivery);
      list.push({
        id: `task-${t.id}`,
        group: "任务",
        title: t.title,
        subtitle: [pName, status].filter(Boolean).join(" · "),
        icon: "task",
        searchText: `${t.title} ${pName ?? ""} ${status}`,
        run: () => onSelectTask(t.id),
      });
    }

    return list;
  }, [
    projects,
    activeProject,
    tasks,
    activeView,
    canToggleRightPanel,
    sidebarCollapsed,
    theme,
    onSelectProject,
    onSelectTask,
    onSelectView,
    onToggleSidebar,
    onToggleRightPanel,
    onChangeTheme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim();
    if (!q) return items.slice(0, 24);
    return items.filter((item) => matchesTaskTitleSearch(item.searchText, q)).slice(0, 30);
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const clampedIndex = Math.min(activeIndex, Math.max(0, filtered.length - 1));

  const renderIcon = (kind: PaletteItem["icon"]) => {
    switch (kind) {
      case "assistant":
        return <Sparkles size={14} aria-hidden="true" />;
      case "board":
        return <LayoutGrid size={14} aria-hidden="true" />;
      case "settings":
        return <Settings size={14} aria-hidden="true" />;
      case "sidebar":
        return <PanelLeft size={14} aria-hidden="true" />;
      case "diff":
        return <FileDiff size={14} aria-hidden="true" />;
      case "theme":
        return theme === "dark" ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />;
      case "project":
        return <FolderGit2 size={14} aria-hidden="true" />;
      default:
        return <Search size={13} aria-hidden="true" />;
    }
  };

  const executeItem = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  return (
    <dialog
      ref={dialogRef}
      className="command-palette-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="command-palette-inner">
        <div className="command-palette-search">
          <Search size={15} style={{ color: "var(--ink-muted)", flexShrink: 0 }} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="command-palette-input"
            placeholder="搜索任务、切换项目或执行快捷操作…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((idx) => (filtered.length ? (idx + 1) % filtered.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((idx) => (filtered.length ? (idx - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                executeItem(filtered[clampedIndex]);
              }
            }}
          />
          <kbd className="kbd-chip">Esc</kbd>
        </div>

        <div className="command-palette-list">
          {filtered.length === 0 ? (
            <div className="command-palette-empty">未找到匹配的项目、任务或操作</div>
          ) : (
            filtered.map((item, idx) => {
              const showGroup = idx === 0 || filtered[idx - 1].group !== item.group;
              return (
                <div key={item.id}>
                  {showGroup && <div className="command-palette-group">{item.group}</div>}
                  <button
                    type="button"
                    className={`command-palette-item ${idx === clampedIndex ? "active" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeItem(item)}
                  >
                    <span className="command-palette-item-icon">{renderIcon(item.icon)}</span>
                    <span className="command-palette-item-text">
                      <span className="command-palette-item-title">{item.title}</span>
                      {item.subtitle && <span className="command-palette-item-sub">{item.subtitle}</span>}
                    </span>
                    {item.shortcut && <kbd className="kbd-chip">{item.shortcut}</kbd>}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </dialog>
  );
}
