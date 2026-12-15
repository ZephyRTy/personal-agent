import type { Project, Task } from "@personal-agent/shared";
import { FolderGit2, Settings2, SquareTerminal } from "lucide-react";

export type MainViewMode = "command" | "task" | "projects" | "settings";

interface TaskSidebarProps {
  online: boolean;
  projects: Project[];
  selectedProjectFilter: string;
  onSelectProjectFilter: (projectId: string) => void;
  tasks: Task[];
  selectedTaskId: string | null;
  viewMode: MainViewMode;
  onSelectTask: (taskId: string) => void;
  onChangeView: (mode: MainViewMode) => void;
}

const GROUPS: Array<{ key: string; label: string; statuses: Task["status"][] }> = [
  { key: "needs_input", label: "待你确认", statuses: ["needs_input"] },
  { key: "active", label: "执行中", statuses: ["running", "queued"] },
  { key: "review", label: "待验收", statuses: ["ready_for_review"] },
  { key: "paused", label: "已暂停 / 限流", statuses: ["paused", "rate_limited"] },
  { key: "done", label: "已归档 / 结束", statuses: ["archived", "cancelled", "failed"] },
];

export function TaskSidebar({
  online,
  projects,
  selectedProjectFilter,
  onSelectProjectFilter,
  tasks,
  selectedTaskId,
  viewMode,
  onSelectTask,
  onChangeView,
}: TaskSidebarProps) {
  const projectNameMap = new Map(projects.map((p) => [p.id, p.name]));
  const filteredTasks = selectedProjectFilter
    ? tasks.filter((t) => t.projectId === selectedProjectFilter)
    : tasks;

  return (
    <aside className="sidebar" aria-label="活任务看板">
      <div className="titlebar-drag">
        <span className="brand-label">Agent Harness</span>
        <span
          className={`conn-dot ${online ? "" : "offline"}`}
          title={online ? "Core Daemon 已连接" : "Core Daemon 离线重连中"}
        />
      </div>

      <div className="sidebar-filter">
        <label htmlFor="sidebar-project-filter" className="visually-hidden">
          按项目筛选任务
        </label>
        <select
          id="sidebar-project-filter"
          className="select-input"
          value={selectedProjectFilter}
          onChange={(e) => onSelectProjectFilter(e.target.value)}
        >
          <option value="">全部项目 ({tasks.length})</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      <div className="sidebar-scroll">
        {filteredTasks.length === 0 ? (
          <div style={{ padding: "18px 10px", color: "var(--text-muted)", fontSize: "12.5px" }}>
            暂无任务。在主指挥台输入研发目标即可派发执行器。
          </div>
        ) : (
          GROUPS.map((g) => {
            const items = filteredTasks.filter((t) => g.statuses.includes(t.status));
            if (items.length === 0) return null;
            return (
              <div key={g.key} className="task-group">
                <div className="task-group-header">
                  <span>{g.label}</span>
                  <span>{items.length}</span>
                </div>
                <ul className="task-list" role="list">
                  {items.map((t) => {
                    const isSelected = viewMode === "task" && selectedTaskId === t.id;
                    const projName = t.projectId ? projectNameMap.get(t.projectId) : "全局";
                    return (
                      <li key={t.id}>
                        <button
                          type="button"
                          className={`task-item-btn ${isSelected ? "active" : ""}`}
                          onClick={() => onSelectTask(t.id)}
                        >
                          <div className="task-item-row">
                            <span className={`status-dot ${t.status}`} aria-hidden="true" />
                            <span className="task-item-title">{t.title}</span>
                          </div>
                          <div className="task-item-meta">
                            <span>{projName}</span>
                            {t.targetBranch && <span>{t.targetBranch}</span>}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })
        )}
      </div>

      <nav className="sidebar-nav" aria-label="主视图切换">
        <button
          type="button"
          className={`nav-btn ${viewMode === "command" ? "active" : ""}`}
          onClick={() => onChangeView("command")}
        >
          <SquareTerminal size={15} aria-hidden="true" />
          <span>主指挥对话台</span>
        </button>
        <button
          type="button"
          className={`nav-btn ${viewMode === "projects" ? "active" : ""}`}
          onClick={() => onChangeView("projects")}
        >
          <FolderGit2 size={15} aria-hidden="true" />
          <span>本地项目 ({projects.length})</span>
        </button>
        <button
          type="button"
          className={`nav-btn ${viewMode === "settings" ? "active" : ""}`}
          onClick={() => onChangeView("settings")}
        >
          <Settings2 size={15} aria-hidden="true" />
          <span>执行器与安全设置</span>
        </button>
      </nav>
    </aside>
  );
}
