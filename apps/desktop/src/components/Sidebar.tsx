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
  Plus,
  Settings,
  Sparkles,
} from "lucide-react";

export type AppView = "new_task" | "task" | "assistant" | "board" | "settings";

interface SidebarProps {
  online: boolean;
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
}

const ACTIVE_GROUPS: Array<{
  key: string;
  label: string;
  dot: "amber" | "blue" | "sage" | "rose";
  statuses: Task["status"][];
}> = [
  { key: "needs_input", label: "待我处理", dot: "amber", statuses: ["needs_input"] },
  { key: "running", label: "进行中", dot: "blue", statuses: ["running", "queued", "paused", "rate_limited"] },
  { key: "review", label: "待验收", dot: "sage", statuses: ["ready_for_review"] },
];

export function Sidebar({
  online,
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
}: SidebarProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [showDone, setShowDone] = useState(false);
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

  const doneTasks = projectTasks.filter(
    (t) => t.status === "archived" || t.status === "cancelled" || t.status === "failed"
  );

  const countPendingForProject = (pid: string) =>
    allTasks.filter(
      (t) => t.projectId === pid && (t.status === "needs_input" || t.status === "running" || t.status === "ready_for_review")
    ).length;

  return (
    <aside className="sidebar" aria-label="项目与任务导航">
      <div className="sidebar-drag-top">
        {!online && (
          <span className="conn-indicator" title="本地服务重连中">
            <span className="conn-indicator-dot offline" aria-hidden="true" />
            <span>重连中</span>
          </span>
        )}
      </div>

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
          <span className="project-switcher-name">
            {activeProject ? activeProject.name : "选择本地项目"}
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
                    role="option"
                    aria-selected={active}
                    className="menu-item"
                    onClick={() => {
                      setSwitcherOpen(false);
                      onSelectProject(p.id);
                    }}
                  >
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {p.name}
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
                await onAddProjectFolder();
              }}
            >
              <FolderPlus size={14} aria-hidden="true" />
              <span>添加本地项目…</span>
            </button>
          </div>
        )}
      </div>

      {/* Project-Scoped Primary Actions */}
      <nav className="sidebar-primary-actions" aria-label="项目内导航">
        <button
          type="button"
          className={`sidebar-action-btn new-task ${activeView === "new_task" ? "active" : ""}`}
          disabled={!activeProject}
          onClick={() => onSelectView("new_task")}
        >
          <Plus size={16} aria-hidden="true" />
          <span>新任务</span>
        </button>
        <button
          type="button"
          className={`sidebar-action-btn ${activeView === "assistant" ? "active" : ""}`}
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

      {/* Current Project's Tasks Only */}
      <div className="sidebar-tasks-scroll">
        {!activeProject ? (
          <div style={{ padding: "16px 10px", fontSize: "12.5px", color: "var(--ink-muted)" }}>
            请先在上方添加一个本地项目目录。
          </div>
        ) : (
          <>
            {ACTIVE_GROUPS.map((g) => {
              const items = projectTasks.filter((t) => g.statuses.includes(t.status));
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
                      return (
                        <li key={t.id}>
                          <button
                            type="button"
                            className={`sidebar-task-btn ${isActive ? "active" : ""}`}
                            onClick={() => onSelectTask(t.id)}
                          >
                            <span className="sidebar-task-title">{t.title}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}

            {projectTasks.length === 0 && (
              <div style={{ padding: "16px 10px", fontSize: "12.5px", color: "var(--ink-muted)" }}>
                {activeProject.name} 暂无任务，点击上方「新任务」即可开始。
              </div>
            )}

            {doneTasks.length > 0 && (
              <div className="sidebar-group">
                <button
                  type="button"
                  className="sidebar-group-toggle"
                  aria-expanded={showDone}
                  onClick={() => setShowDone((v) => !v)}
                >
                  <span>已完成 ({doneTasks.length})</span>
                  {showDone ? (
                    <ChevronDown size={13} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} aria-hidden="true" />
                  )}
                </button>
                {showDone && (
                  <ul className="sidebar-task-list" role="list">
                    {doneTasks.map((t) => {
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
