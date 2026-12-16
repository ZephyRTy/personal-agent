import { useState } from "react";
import type { Project, Task } from "@personal-agent/shared";
import { Sparkles, Trash2 } from "lucide-react";
import { friendlyStatusLabel, statusTone, TASK_GROUPS } from "../lib/labels.ts";

interface KanbanBoardViewProps {
  activeProject: Project | null;
  tasks: Task[];
  onOpenTask: (taskId: string) => void;
  onRequestDeleteTask: (taskId: string) => void;
  onOpenAssistant: () => void;
}

function nextStepHint(status: Task["status"]): string | null {
  switch (status) {
    case "needs_input":
      return "等待确认";
    case "failed":
      return "需查看原因或重试";
    case "rate_limited":
      return "可切换助理继续";
    case "paused":
      return "未消耗资源";
    case "ready_for_review":
      return "进入验收";
    default:
      return null;
  }
}

export function KanbanBoardView({
  activeProject,
  tasks,
  onOpenTask,
  onRequestDeleteTask,
  onOpenAssistant,
}: KanbanBoardViewProps) {
  const [onlyNeedsAction, setOnlyNeedsAction] = useState(false);
  const needsActionStatuses: Task["status"][] = ["needs_input", "failed", "rate_limited", "paused", "ready_for_review"];
  const needsActionCount = tasks.filter((t) => needsActionStatuses.includes(t.status)).length;
  const visibleTasks = onlyNeedsAction
    ? tasks.filter((t) => needsActionStatuses.includes(t.status))
    : tasks;

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-scroll">
        <div className="wide-column">
          <header className="doc-header">
            <div className="doc-title-row">
              <h1 className="doc-title">
                {activeProject ? `${activeProject.name} · 任务看板` : "任务看板"}
              </h1>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <button
                  type="button"
                  className={`chip-toggle ${onlyNeedsAction ? "active" : ""}`}
                  aria-pressed={onlyNeedsAction}
                  onClick={() => setOnlyNeedsAction((v) => !v)}
                >
                  只看需处理 ({needsActionCount})
                </button>
                <button type="button" className="btn btn-primary" disabled={!activeProject} onClick={onOpenAssistant}>
                  <Sparkles size={14} aria-hidden="true" />
                  <span>去超级助理派发</span>
                </button>
              </div>
            </div>
            <div className="doc-meta-line">
              <span>
                {activeProject
                  ? `当前项目「${activeProject.name}」的卡点、运行与待验收状态一览，点击卡片进入对应空间审阅或处理`
                  : "请先选择一个本地项目"}
              </span>
            </div>
          </header>

          <div className="kanban-grid">
            {TASK_GROUPS.map((col) => {
              const items = visibleTasks.filter((t) => col.statuses.includes(t.status));
              return (
                <section key={col.key} className="kanban-col" aria-label={col.label}>
                  <div className="kanban-col-head">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <span className={`dot ${col.dot === "neutral" ? "" : col.dot}`} aria-hidden="true" />
                      <span>{col.label}</span>
                    </span>
                    <span>{items.length}</span>
                  </div>

                  {items.length === 0 ? (
                    <div style={{ padding: "12px 6px", fontSize: "12.5px", color: "var(--ink-muted)" }}>暂无</div>
                  ) : (
                    items.map((t) => {
                      const isRunning = t.status === "running" || t.status === "needs_input";
                      const tone = statusTone(t.status);
                      const hint = nextStepHint(t.status);
                      return (
                        <div key={t.id} className="kanban-card-wrap">
                          <button
                            type="button"
                            className="kanban-card"
                            title={t.title}
                            onClick={() => onOpenTask(t.id)}
                          >
                            <div className="kanban-card-title">{t.title}</div>
                            {t.progress && <div className="task-progress">{t.progress.summary}</div>}
                            <div className="kanban-card-meta">
                              <span
                                style={{
                                  color:
                                    tone === "rose"
                                      ? "var(--rose)"
                                      : tone === "amber"
                                        ? "var(--amber)"
                                        : tone === "sage"
                                          ? "var(--sage)"
                                          : tone === "blue"
                                            ? "var(--blue)"
                                            : "var(--ink-muted)",
                                  fontWeight: tone === "rose" || tone === "amber" ? 500 : 400,
                                }}
                              >
                                {friendlyStatusLabel(t.status, t.latestResult?.delivery)}
                              </span>
                              {hint && <span>· {hint}</span>}
                              {t.targetBranch && <span className="kanban-card-meta-branch">· {t.targetBranch}</span>}
                            </div>
                          </button>
                          {!isRunning && (
                            <div className="kanban-card-quick-actions">
                              <button
                                type="button"
                                className="icon-btn"
                                style={{ inlineSize: 24, blockSize: 24, color: "var(--rose)" }}
                                title="删除任务（需二次确认）"
                                aria-label={`删除任务：${t.title}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onRequestDeleteTask(t.id);
                                }}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
