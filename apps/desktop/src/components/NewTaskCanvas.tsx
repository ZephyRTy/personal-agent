import { useState } from "react";
import type { ExecutorConfig, Project } from "@personal-agent/shared";
import { ArrowUp, FolderPlus } from "lucide-react";
import type { HarnessApiClient } from "../lib/client.ts";
import { friendlyExecutorName } from "../lib/labels.ts";

interface NewTaskCanvasProps {
  client: HarnessApiClient;
  projects: Project[];
  executors: ExecutorConfig[];
  onCreatedTask: (taskId: string) => Promise<void>;
  onProjectsChanged: () => Promise<void>;
}

export function NewTaskCanvas({
  client,
  projects,
  executors,
  onCreatedTask,
  onProjectsChanged,
}: NewTaskCanvasProps) {
  const [text, setText] = useState("");
  const [projectId, setProjectId] = useState<string>(projects[0]?.id ?? "");
  const [executorId, setExecutorId] = useState<string>("agy-acp");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handlePickNewFolder = async () => {
    const picked = await window.harnessDesktop?.pickDirectory();
    if (!picked) return;
    setError(null);
    try {
      const existing = projects.find((p) => p.rootPath === picked);
      if (existing) {
        setProjectId(existing.id);
        return;
      }
      const name = picked.split("/").filter(Boolean).pop() ?? "project";
      const created = await client.createProject({
        name,
        rootPath: picked,
        scopePartition: "work",
        defaultExecutorId: executorId,
        defaultPermLevel: "worktree_write",
      });
      await onProjectsChanged();
      setProjectId(created.project.id);
    } catch (err: any) {
      setError(err?.message ?? String(err));
    }
  };

  const handleStart = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const idempotencyKey = `new_task_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const res = await client.submitCommand({
        idempotencyKey,
        text: trimmed,
        projectId: projectId || undefined,
        executorId,
      });
      if (res.action === "task_created") {
        setText("");
        await onCreatedTask(res.task.id);
      }
    } catch (err: any) {
      setError(err?.message ?? String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-scroll" style={{ display: "flex", alignItems: "center" }}>
        <div className="reading-column" style={{ inlineSize: "100%", paddingBlockEnd: 64 }}>
          <div>
            <h1 className="doc-title" style={{ marginBlockEnd: 8 }}>
              想推进什么新工作？
            </h1>
            <p style={{ margin: 0, color: "var(--ink-secondary)", fontSize: "14px" }}>
              每个任务会在独立空间中持续推进，不会打断你手头其他代码，完成后由你审阅再合并。
            </p>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className={`btn ${projectId === "" ? "btn-primary" : ""}`}
              onClick={() => setProjectId("")}
            >
              通用 / 不绑定目录
            </button>
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`btn ${projectId === p.id ? "btn-primary" : ""}`}
                onClick={() => setProjectId(p.id)}
              >
                {p.name}
              </button>
            ))}
            <button type="button" className="btn btn-ghost" onClick={() => void handlePickNewFolder()}>
              <FolderPlus size={14} aria-hidden="true" />
              <span>选择本地目录…</span>
            </button>
          </div>

          {error && (
            <div className="delivery-bar rose" role="alert">
              <span style={{ fontSize: "13px" }}>{error}</span>
            </div>
          )}

          <div className="composer-box" style={{ maxInlineSize: "none", marginInline: 0 }}>
            <label htmlFor="new-task-input" className="visually-hidden">
              输入新任务目标
            </label>
            <textarea
              id="new-task-input"
              className="composer-input"
              rows={3}
              placeholder="例如：排查导出月度报表时接口超过 8 秒的原因，优化性能并补齐单元测试…"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleStart();
                }
              }}
            />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingBlockStart: 4 }}>
              <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>Enter 发送 · Shift + Enter 换行</span>
              <div className="composer-tools">
                <select
                  aria-label="选择首选助理"
                  className="agent-select"
                  value={executorId}
                  onChange={(e) => setExecutorId(e.target.value)}
                >
                  {executors
                    .filter((ex) => ex.enabled)
                    .map((ex) => (
                      <option key={ex.executorId} value={ex.executorId}>
                        {friendlyExecutorName(ex.executorId)}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  className="send-circle-btn"
                  aria-label="开始任务"
                  disabled={submitting || !text.trim()}
                  onClick={() => void handleStart()}
                >
                  <ArrowUp size={16} aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
