import type { Project, Task } from "@personal-agent/shared";
import { ArrowRight, X } from "lucide-react";
import type { TaskDetailPayload } from "../lib/client.ts";

interface FollowupFormCardProps {
  task: Task;
  project: Project | null;
  acceptances?: TaskDetailPayload["acceptances"];
  value: { note: string; goal: string; round?: string };
  busy: boolean;
  onChangeRound: (roundId: string) => void;
  onChangeNote: (note: string) => void;
  onChangeGoal: (goal: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

export function FollowupFormCard({
  task,
  project,
  acceptances,
  value,
  busy,
  onChangeRound,
  onChangeNote,
  onChangeGoal,
  onCancel,
  onSubmit,
}: FollowupFormCardProps) {
  return (
    <section className="surface-card" aria-label="创建后续任务">
      <div className="surface-card-head">
        <div className="surface-card-title">
          <ArrowRight size={15} style={{ color: "var(--blue)" }} aria-hidden="true" />
          <span>创建后续任务</span>
          <span className="pill">{task.directRoot ? "直接开发" : "隔离开发"}</span>
        </div>
        <button type="button" className="icon-btn" aria-label="取消创建后续任务" onClick={onCancel}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="surface-card-meta">
        来源任务：{task.title}
        {project ? ` · ${project.name}` : ""}
      </div>

      {!!acceptances?.length && (
        <label className="form-field">
          <span>引用验收轮次</span>
          <select
            className="agent-select"
            value={value.round ?? ""}
            onChange={(e) => onChangeRound(e.target.value)}
          >
            {acceptances.map((a, i) => (
              <option key={a.runId} value={a.runId}>
                第 {i + 1} 轮 · {a.at}
              </option>
            ))}
          </select>
        </label>
      )}

      <label className="form-field">
        <span>引用材料（可删减，最多 6000 字）</span>
        <textarea
          className="field-textarea"
          rows={4}
          value={value.note}
          maxLength={6000}
          onChange={(e) => onChangeNote(e.target.value)}
        />
      </label>

      <label className="form-field">
        <span>新任务要求</span>
        <textarea
          className="field-textarea"
          rows={2}
          placeholder="描述接下来要继续推进的目标或修改要求…"
          value={value.goal}
          onChange={(e) => onChangeGoal(e.target.value)}
        />
      </label>

      <div className="delivery-bar-actions" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="btn" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || !value.goal.trim()}
          onClick={onSubmit}
        >
          通过主脑派发 · {task.directRoot ? "直接开发" : "隔离开发"}
        </button>
      </div>
    </section>
  );
}
