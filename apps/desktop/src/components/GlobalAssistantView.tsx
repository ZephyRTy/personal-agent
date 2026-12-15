import { useEffect, useState } from "react";
import type { CommandRouteResult, ExecutorConfig, Project } from "@personal-agent/shared";
import { ArrowUp, ArrowUpRight } from "lucide-react";
import { friendlyExecutorName, friendlyStatusLabel } from "../lib/labels.ts";

export interface GlobalFeedEntry {
  id: string;
  inputText: string;
  scopeLabel: string;
  result: CommandRouteResult;
}

interface GlobalAssistantViewProps {
  activeProject: Project | null;
  projects: Project[];
  executors: ExecutorConfig[];
  feed: GlobalFeedEntry[];
  onSubmitAssistant: (payload: {
    text: string;
    projectId?: string;
    executorId?: string;
    taskId?: string;
    scopeLabel: string;
  }) => Promise<void>;
  onOpenTask: (taskId: string) => void;
}

export function GlobalAssistantView({
  activeProject,
  projects,
  executors,
  feed,
  onSubmitAssistant,
  onOpenTask,
}: GlobalAssistantViewProps) {
  const [scope, setScope] = useState<"project" | "all">(activeProject ? "project" : "all");
  const [text, setText] = useState("");
  const [executorId, setExecutorId] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!activeProject) {
      setScope("all");
    }
  }, [activeProject]);

  const effectiveScope = activeProject && scope === "project" ? "project" : "all";
  const scopeLabel = effectiveScope === "project" && activeProject ? activeProject.name : "全部项目";

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setError(null);
    try {
      await onSubmitAssistant({
        text: trimmed,
        projectId: effectiveScope === "project" && activeProject ? activeProject.id : undefined,
        executorId: executorId || undefined,
        scopeLabel,
      });
      setText("");
    } catch (err: any) {
      setError(err?.message ?? String(err));
    } finally {
      setSending(false);
    }
  };

  const suggestionHints =
    effectiveScope === "project" && activeProject
      ? [
          "先暂停当前进行中的任务",
          `梳理 ${activeProject.name} 的目录结构并列出风险点`,
          "@deepseek 帮我对比两个实现方案的取舍",
        ]
      : [
          "先暂停刚才那个任务",
          "@deepseek 帮我对比两个架构方案的取舍",
          projects[0] ? `@${projects[0].name} 梳理项目结构并列出风险点` : "帮我起草一份接口设计方案",
        ];

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-scroll">
        <div className="reading-column">
          <header className="doc-header">
            <h1 className="doc-title">超级助理</h1>
            <div className="doc-meta-line">
              <span>
                {effectiveScope === "project" && activeProject
                  ? `默认作用于当前项目「${activeProject.name}」，可随时切换到全部项目做跨项目调度或问答`
                  : "跨项目统一指挥、插话控制进行中的任务，或直接发起综合问答"}
              </span>
            </div>
            {activeProject && (
              <div className="scope-segment" role="tablist" aria-label="超级助理作用范围" style={{ marginBlockStart: 6 }}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveScope === "project"}
                  className={`scope-segment-btn ${effectiveScope === "project" ? "active" : ""}`}
                  onClick={() => setScope("project")}
                >
                  当前项目 · {activeProject.name}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveScope === "all"}
                  className={`scope-segment-btn ${effectiveScope === "all" ? "active" : ""}`}
                  onClick={() => setScope("all")}
                >
                  全部项目
                </button>
              </div>
            )}
          </header>

          {feed.length === 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, paddingBlock: 8 }}>
              {suggestionHints.map((hint) => (
                <button
                  key={hint}
                  type="button"
                  className="btn"
                  style={{ fontSize: "13px", color: "var(--ink-secondary)" }}
                  onClick={() => setText(hint)}
                >
                  {hint}
                </button>
              ))}
            </div>
          )}

          <section className="dialogue-stream" aria-label="超级助理对话">
            {feed.map((entry) => {
              const r = entry.result;
              return (
                <div key={entry.id} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <div className="msg-user-wrap">
                    <div className="msg-user-bubble">
                      <div style={{ fontSize: "11px", color: "var(--ink-muted)", marginBlockEnd: 3 }}>
                        {entry.scopeLabel}
                      </div>
                      {entry.inputText}
                    </div>
                  </div>

                  <div className="msg-assistant-block">
                    {r.action === "task_created" && (
                      <div className="delivery-bar neutral">
                        <div className="delivery-bar-text">
                          <span>已为你建好任务「{r.task.title}」并开始在后台推进</span>
                        </div>
                        <button type="button" className="btn" onClick={() => onOpenTask(r.task.id)}>
                          <span>进入任务空间</span>
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </button>
                      </div>
                    )}

                    {r.action === "task_appended" && (
                      <div className="delivery-bar neutral">
                        <span>{r.message}</span>
                        <button type="button" className="btn" onClick={() => onOpenTask(r.taskId)}>
                          <span>查看任务</span>
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </button>
                      </div>
                    )}

                    {r.action === "control_executed" && (
                      <div className="delivery-bar neutral">
                        <span>
                          已处理：任务现在处于「{friendlyStatusLabel(r.status as any)}」
                        </span>
                        <button type="button" className="btn" onClick={() => onOpenTask(r.taskId)}>
                          <span>查看任务</span>
                        </button>
                      </div>
                    )}

                    {r.action === "disambiguation_required" && (
                      <div className="approval-box">
                        <div className="approval-title">{r.prompt}</div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          {r.candidates.map((c) => (
                            <button
                              key={c.taskId}
                              type="button"
                              className="btn"
                              onClick={() =>
                                void onSubmitAssistant({
                                  text: entry.inputText,
                                  taskId: c.taskId,
                                  scopeLabel: entry.scopeLabel,
                                })
                              }
                            >
                              {c.title}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {r.action === "direct_reply" && (
                      <div className="msg-assistant-prose">{r.reply}</div>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        </div>
      </div>

      <footer className="composer-dock">
        <div className="composer-box">
          {error && (
            <div style={{ fontSize: "12.5px", color: "var(--rose)", paddingBlockEnd: 4 }}>{error}</div>
          )}
          <div className="composer-row">
            <label htmlFor="global-composer-input" className="visually-hidden">
              向超级助理发消息
            </label>
            <textarea
              id="global-composer-input"
              className="composer-input"
              rows={1}
              placeholder={
                effectiveScope === "project" && activeProject
                  ? `在「${activeProject.name}」内安排新工作、插话控制进度或直接提问…`
                  : "跨项目安排工作、插话控制任务或直接提问…"
              }
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="composer-tools">
              <select
                aria-label="指定助理"
                className="agent-select"
                value={executorId}
                onChange={(e) => setExecutorId(e.target.value)}
              >
                <option value="">自动选择</option>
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
                aria-label="发送"
                disabled={sending || !text.trim()}
                onClick={() => void handleSend()}
              >
                <ArrowUp size={16} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </footer>
    </>
  );
}
