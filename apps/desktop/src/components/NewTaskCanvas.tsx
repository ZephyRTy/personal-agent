import { useEffect, useState } from "react";
import type { ExecutorConfig, Project } from "@personal-agent/shared";
import { ArrowUp, FolderGit2, FolderPlus } from "lucide-react";
import type { HarnessApiClient } from "../lib/client.ts";
import { friendlyExecutorName } from "../lib/labels.ts";

interface NewTaskCanvasProps {
  client: HarnessApiClient;
  activeProject: Project | null;
  executors: ExecutorConfig[];
  onAddProjectFolder: () => Promise<void>;
  onCreatedTask: (taskId: string) => Promise<void>;
}

export function NewTaskCanvas({
  client,
  activeProject,
  executors,
  onAddProjectFolder,
  onCreatedTask,
}: NewTaskCanvasProps) {
  const [text, setText] = useState("");
  const [executorId, setExecutorId] = useState<string>(activeProject?.defaultExecutorId ?? "agy-acp");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setExecutorId(activeProject?.defaultExecutorId ?? "agy-acp");
  }, [activeProject?.id, activeProject?.defaultExecutorId]);

  const handleStart = async () => {
    const trimmed = text.trim();
    if (!trimmed || !activeProject || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const idempotencyKey = `new_task_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const res = await client.submitCommand({
        idempotencyKey,
        text: trimmed,
        projectId: activeProject.id,
        executorId,
      });
      if (res.action === "task_created") {
        setText("");
        await onCreatedTask(res.task.id);
      } else if (res.action === "direct_reply") {
        setError(res.reply);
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
          {!activeProject ? (
            <div className="onboarding-box">
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--ink-secondary)", fontSize: "13px" }}>
                <FolderGit2 size={16} aria-hidden="true" />
                <span>开始你的第一个项目工作空间</span>
              </div>
              <h1 className="doc-title">选择一个本地项目目录</h1>
              <p style={{ margin: 0, color: "var(--ink-secondary)", fontSize: "14px", lineHeight: 1.65 }}>
                所有任务都会在项目独立的隔离工作区中并行推进，不会打断你手头的本地代码，完成后由你审阅再决定是否合并。
              </p>
              <button
                type="button"
                className="btn btn-primary"
                style={{ marginBlockStart: 4 }}
                onClick={() => void onAddProjectFolder()}
              >
                <FolderPlus size={15} aria-hidden="true" />
                <span>选择本地目录…</span>
              </button>
            </div>
          ) : (
            <>
              <div>
                <h1 className="doc-title" style={{ marginBlockEnd: 8 }}>
                  想在 {activeProject.name} 推进什么工作？
                </h1>
                <div className="doc-meta-line">
                  <span>项目 {activeProject.name}</span>
                  {activeProject.defaultBranch && (
                    <>
                      <span className="meta-sep">·</span>
                      <span>基线分支 {activeProject.defaultBranch}</span>
                    </>
                  )}
                  <span className="meta-sep">·</span>
                  <span>独立空间隔离执行，完成后审阅再合并</span>
                </div>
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
                  placeholder={`例如：排查 ${activeProject.name} 中的关键瓶颈，给出修复方案并补齐单元测试…`}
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
            </>
          )}
        </div>
      </div>
    </>
  );
}
