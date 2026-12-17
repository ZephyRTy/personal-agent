import {projectLabel} from "../lib/project-label.ts";
import { useEffect, useRef, useState } from "react";
import type { Project, Task } from "@personal-agent/shared";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  FolderGit2,
  FolderPlus,
  LayoutGrid,
  PanelLeftClose,
  Search,
  Settings,
  Sparkles,
} from "lucide-react";

import type { DaemonConnection } from "../lib/client.ts";
import {
  ACTIVE_TASK_GROUPS,
  CLOSED_TASK_STATUSES,
  friendlyStatusLabel,
  isProjectBadgeTaskStatus,
} from "../lib/labels.ts";

export type AppView = "assistant" | "task" | "board" | "settings";

interface SidebarProps {
  online: boolean;
  connection: DaemonConnection;
  projects: Project[];
  activeProject: Project | null;
  allTasks: Task[];
  projectTasks: Task[];
  activeView: AppView;
  selectedTaskId: string | null;
  onSelectProject: (projectId: string) => void;
  onAddProjectFolder: () => Promise<void>;
  onSelectView: (view: AppView) => void;
  onSelectTask: (taskId: string) => void;
  onCollapseSidebar: () => void;
  onOpenPalette: () => void;
}

export function Sidebar({
  online,
  connection,
  projects,
  activeProject,
  allTasks,
  projectTasks,
  activeView,
  selectedTaskId,
  onSelectProject,
  onAddProjectFolder,
  onSelectView,
  onSelectTask,
  onCollapseSidebar,
  onOpenPalette,
}: SidebarProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [pickerError, setPickerError] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [onlyNeedsAction, setOnlyNeedsAction] = useState(false);
  const switcherRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!switcherOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) {
        setSwitcherOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSwitcherOpen(false);
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [switcherOpen]);

  const closedTasks = projectTasks.filter((t) => CLOSED_TASK_STATUSES.includes(t.status));
  const needsActionStatuses: Task["status"][] = ["needs_input", "failed", "rate_limited", "paused", "ready_for_review"];
  const needsActionCount = projectTasks.filter((t) => needsActionStatuses.includes(t.status)).length;
  const visibleProjectTasks = onlyNeedsAction
    ? projectTasks.filter((t) => needsActionStatuses.includes(t.status))
    : projectTasks;

  const countPendingForProject = (pid: string) =>
    allTasks.filter((t) => t.projectId === pid && isProjectBadgeTaskStatus(t.status)).length;

  return (
    <aside className="sidebar" aria-label="项目与子代理导航">
      <div className="sidebar-drag-top">
        {!online && (
          <span className="conn-indicator" title="本地服务重连中">
            <span className="conn-indicator-dot offline" aria-hidden="true" />
            <span>重连中</span>
          </span>
        )}
        <button
          type="button"
          className="icon-btn"
          style={{ inlineSize: 26, blockSize: 26 }}
          title="收起侧栏 (⌘\)"
          aria-label="收起侧栏"
          onClick={onCollapseSidebar}
        >
          <PanelLeftClose size={14} aria-hidden="true" />
        </button>
      </div>

      {/* S0: Explicit Instance Identity Banner for Candidate / Isolated Builds */}
      {connection.instanceLabel && (
        <div
          style={{
            margin: "0 10px 8px",
            padding: "5px 9px",
            borderRadius: "var(--radius-sm)",
            background: "var(--amber-bg)",
            border: "1px solid var(--amber-border)",
            color: "var(--amber)",
            fontSize: "11.5px",
            fontWeight: 600,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
          title={`隔离实例：端口 ${connection.port ?? "—"} · PID ${connection.pid ?? "—"} · 数据目录 ${connection.dataDir}`}
        >
          <span>{connection.instanceLabel}</span>
          <span className="mono" style={{ fontSize: "11px" }}>
            {connection.port ? `:${connection.port}` : ""}
            {connection.commitSha ? ` · ${connection.commitSha}` : ""}
          </span>
        </div>
      )}

      {/* Project Switcher (Top Primary Context Anchor) */}
      <div className="sidebar-project-switcher" ref={switcherRef}>
        <button
          type="button"
          className="project-switcher-btn"
          aria-haspopup="listbox"
          aria-expanded={switcherOpen}
          onClick={() => setSwitcherOpen((o) => !o)}
        >
          <FolderGit2 size={15} style={{ color: "var(--ink-secondary)", flexShrink: 0 }} aria-hidden="true" />
          <span className="project-switcher-name" title={activeProject?.rootPath}>
            {activeProject ? projectLabel(activeProject,projects) : "选择本地项目"}
          </span>
          <ChevronsUpDown size={14} style={{ color: "var(--ink-muted)", flexShrink: 0 }} aria-hidden="true" />
        </button>

        {switcherOpen && (
          <div className="project-popover" role="listbox" aria-label="切换项目">
            {projects.length === 0 ? (
              <div style={{ padding: "8px 10px", fontSize: "12.5px", color: "var(--ink-muted)" }}>
                还没有添加本地项目
              </div>
            ) : (
              projects.map((p) => {
                const active = activeProject?.id === p.id;
                const badgeCount = countPendingForProject(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="option" title={p.rootPath}
                    aria-selected={active}
                    className="menu-item"
                    onClick={() => {
                      setSwitcherOpen(false);
                      setPickerError("");
                      onSelectProject(p.id);
                    }}
                  >
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {projectLabel(p,projects)}
                    </span>
                    {badgeCount > 0 && <span className="pill">{badgeCount}</span>}
                    {active && <Check size={14} aria-hidden="true" />}
                  </button>
                );
              })
            )}
            <div className="project-popover-divider" />
            <button
              type="button"
              className="menu-item"
              onClick={async () => {
                setSwitcherOpen(false);
                setPickerError("");
                try {
                  await onAddProjectFolder();
                } catch (error) {
                  setPickerError(error instanceof Error ? error.message : "添加本地项目失败，请重试。");
                }
              }}
            >
              <FolderPlus size={14} aria-hidden="true" />
              <span>添加本地项目…</span>
            </button>
          </div>
        )}
      </div>

      {pickerError && <div className="delivery-bar rose" role="alert">{pickerError}</div>}
      {/* Super Assistant (Single Dispatch Entry) + Project Board */}
      <nav className="sidebar-primary-actions" aria-label="项目主入口">
        <button
          type="button"
          className={`sidebar-action-btn new-task ${activeView === "assistant" ? "active" : ""}`}
          onClick={() => onSelectView("assistant")}
        >
          <Sparkles size={15} aria-hidden="true" />
          <span>超级助理</span>
        </button>
        <button
          type="button"
          className={`sidebar-action-btn ${activeView === "board" ? "active" : ""}`}
          disabled={!activeProject}
          onClick={() => onSelectView("board")}
        >
          <LayoutGrid size={15} aria-hidden="true" />
          <span>任务看板</span>
        </button>
      </nav>

      {/* Current Project's Dispatched Subagent Tasks */}
      <div className="sidebar-tasks-scroll">
        {!activeProject ? (
          <div style={{ padding: "16px 10px", fontSize: "12.5px", color: "var(--ink-muted)" }}>
            请先在上方添加一个本地项目目录。
          </div>
        ) : (
          <>
            {projectTasks.length > 0 && (
              <div style={{ padding: "0 4px 6px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <button
                  type="button"
                  className={`chip-toggle ${onlyNeedsAction ? "active" : ""}`}
                  style={{ fontSize: "11.5px", padding: "2px 8px" }}
                  aria-pressed={onlyNeedsAction}
                  onClick={() => setOnlyNeedsAction((v) => !v)}
                >
                  <span>只看需处理 ({needsActionCount})</span>
                </button>
              </div>
            )}

            {ACTIVE_TASK_GROUPS.map((g) => {
              const items = visibleProjectTasks.filter((t) => g.statuses.includes(t.status));
              if (items.length === 0) return null;
              return (
                <div key={g.key} className="sidebar-group">
                  <div className="sidebar-group-title">
                    <span className={`dot ${g.dot}`} aria-hidden="true" />
                    <span>{g.label}</span>
                  </div>
                  <ul className="sidebar-task-list" role="list">
                    {items.map((t) => {
                      const isActive = activeView === "task" && selectedTaskId === t.id;
                      const needsSubLabel =
                        t.status === "failed" || t.status === "rate_limited" || t.status === "paused";
                      return (
                        <li key={t.id}>
                          <button
                            type="button"
                            className={`sidebar-task-btn ${isActive ? "active" : ""}`}
                            onClick={() => onSelectTask(t.id)}
                          >
                            <span className="sidebar-task-title">{t.title}</span>
                            {needsSubLabel && (
                              <span
                                style={{
                                  fontSize: "11px",
                                  flexShrink: 0,
                                  color: t.status === "paused" ? "var(--ink-muted)" : "var(--rose)",
                                }}
                              >
                                {friendlyStatusLabel(t.status, t.latestResult?.delivery)}
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}

            {projectTasks.length === 0 && (
              <div style={{ padding: "16px 10px", fontSize: "12.5px", color: "var(--ink-muted)", lineHeight: 1.55 }}>
                {activeProject.name} 暂无子代理任务，在「超级助理」中对话即可派发。
              </div>
            )}

            {closedTasks.length > 0 && (
              <div className="sidebar-group">
                <button
                  type="button"
                  className="sidebar-group-toggle"
                  aria-expanded={showDone}
                  onClick={() => setShowDone((v) => !v)}
                >
                  <span>已结束 ({closedTasks.length})</span>
                  {showDone ? (
                    <ChevronDown size={13} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} aria-hidden="true" />
                  )}
                </button>
                {showDone && (
                  <ul className="sidebar-task-list" role="list">
                    {closedTasks.map((t) => {
                      const isActive = activeView === "task" && selectedTaskId === t.id;
                      return (
                        <li key={t.id}>
                          <button
                            type="button"
                            className={`sidebar-task-btn ${isActive ? "active" : ""}`}
                            style={{ color: "var(--ink-secondary)" }}
                            onClick={() => onSelectTask(t.id)}
                          >
                            <span className="sidebar-task-title">{t.title}</span>
                            {t.status === "cancelled" && (
                              <span style={{ fontSize: "11px", flexShrink: 0, color: "var(--ink-muted)" }}>
                                已取消
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <div className="sidebar-footer">
        <button
          type="button"
          className="sidebar-action-btn"
          style={{ justifyContent: "space-between", color: "var(--ink-secondary)" }}
          title="快速搜索项目、任务与命令 (⌘K)"
          onClick={onOpenPalette}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 9 }}>
            <Search size={14} aria-hidden="true" />
            <span>快速跳转</span>
          </span>
          <kbd className="kbd-chip">⌘K</kbd>
        </button>
        <button
          type="button"
          className={`sidebar-action-btn ${activeView === "settings" ? "active" : ""}`}
          onClick={() => onSelectView("settings")}
        >
          <Settings size={15} aria-hidden="true" />
          <span>设置</span>
        </button>
      </div>
    </aside>
  );
}
