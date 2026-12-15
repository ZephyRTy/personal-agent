import type { Project, Task } from "@personal-agent/shared";
import { Sparkles } from "lucide-react";
import { friendlyStatusLabel } from "../lib/labels.ts";

interface KanbanBoardViewProps {
  activeProject: Project | null;
  tasks: Task[];
  onOpenTask: (taskId: string) => void;
  onOpenAssistant: () => void;
}

const COLUMNS: Array<{
  key: string;
  label: string;
  dot: "amber" | "blue" | "sage" | "neutral";
  statuses: Task["status"][];
}> = [
  { key: "needs_input", label: "待我处理", dot: "amber", statuses: ["needs_input"] },
  { key: "active", label: "进行中", dot: "blue", statuses: ["running", "queued", "paused", "rate_limited"] },
  { key: "review", label: "待验收", dot: "sage", statuses: ["ready_for_review"] },
  { key: "done", label: "已完成", dot: "neutral", statuses: ["archived", "cancelled", "failed"] },
];

export function KanbanBoardView({ activeProject, tasks, onOpenTask, onOpenAssistant }: KanbanBoardViewProps) {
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
              <button type="button" className="btn btn-primary" disabled={!activeProject} onClick={onOpenAssistant}>
                <Sparkles size={14} aria-hidden="true" />
                <span>去超级助理派发</span>
              </button>
            </div>
            <div className="doc-meta-line">
              <span>
                {activeProject
                  ? `当前项目「${activeProject.name}」的并行子代理进度一览，点击任意卡片进入对应空间追加或审阅`
                  : "请先选择一个本地项目"}
              </span>
            </div>
          </header>

          <div className="kanban-grid">
            {COLUMNS.map((col) => {
              const items = tasks.filter((t) => col.statuses.includes(t.status));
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
                    items.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className="kanban-card"
                        onClick={() => onOpenTask(t.id)}
                      >
                        <div style={{ fontSize: "13.5px", fontWeight: 500, lineHeight: 1.45 }}>{t.title}</div>
                        <div style={{ fontSize: "12px", color: "var(--ink-muted)", display: "flex", gap: 8 }}>
                          <span>{friendlyStatusLabel(t.status)}</span>
                          {t.permLevel === "read_only" && <span>· 只读分析</span>}
                          {t.targetBranch && <span>· {t.targetBranch}</span>}
                        </div>
                      </button>
                    ))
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
