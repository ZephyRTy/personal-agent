import { useState } from "react";
import type { Project, Task } from "@personal-agent/shared";
import {
  ChevronDown,
  ChevronRight,
  FolderOpen,
  LayoutGrid,
  Plus,
  Settings,
  Sparkles,
} from "lucide-react";

export type AppView = "new_task" | "task" | "global" | "board" | "projects" | "settings";

interface SidebarProps {
  online: boolean;
  projects: Project[];
  tasks: Task[];
  activeView: AppView;
  selectedTaskId: string | null;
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
  tasks,
  activeView,
  selectedTaskId,
  onSelectView,
  onSelectTask,
}: SidebarProps) {
  const [showDone, setShowDone] = useState(false);

  const doneTasks = tasks.filter(
    (t) => t.status === "archived" || t.status === "cancelled" || t.status === "failed"
  );

  return (
    <aside className="sidebar" aria-label="任务导航">
      <div className="sidebar-drag-top">
        {!online && (
          <span className="conn-indicator" title="本地服务重连中">
            <span className="conn-indicator-dot offline" aria-hidden="true" />
            <span>重连中</span>
          </span>
        )}
      </div>

      <nav className="sidebar-primary-actions" aria-label="主要入口">
        <button
          type="button"
          className={`sidebar-action-btn new-task ${activeView === "new_task" ? "active" : ""}`}
          onClick={() => onSelectView("new_task")}
        >
          <Plus size={16} aria-hidden="true" />
          <span>新任务</span>
        </button>
        <button
          type="button"
          className={`sidebar-action-btn ${activeView === "global" ? "active" : ""}`}
          onClick={() => onSelectView("global")}
        >
          <Sparkles size={15} aria-hidden="true" />
          <span>全局助理</span>
        </button>
        <button
          type="button"
          className={`sidebar-action-btn ${activeView === "board" ? "active" : ""}`}
          onClick={() => onSelectView("board")}
        >
          <LayoutGrid size={15} aria-hidden="true" />
          <span>任务看板</span>
        </button>
      </nav>

      <div className="sidebar-tasks-scroll">
        {ACTIVE_GROUPS.map((g) => {
          const items = tasks.filter((t) => g.statuses.includes(t.status));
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

        {tasks.length === 0 && (
          <div style={{ padding: "16px 10px", fontSize: "12.5px", color: "var(--ink-muted)" }}>
            点击上方「新任务」开始你的第一件事。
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
              {showDone ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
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
      </div>

      <div className="sidebar-footer">
        <button
          type="button"
          className={`sidebar-action-btn ${activeView === "projects" ? "active" : ""}`}
          onClick={() => onSelectView("projects")}
        >
          <FolderOpen size={15} aria-hidden="true" />
          <span>本地项目 ({projects.length})</span>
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
