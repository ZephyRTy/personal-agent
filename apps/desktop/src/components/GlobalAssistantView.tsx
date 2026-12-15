import { useEffect, useRef, useState } from "react";
import type { CommandRouteResult, ExecutorConfig, Project } from "@personal-agent/shared";
import { ArrowUp, ArrowUpRight, CornerDownRight, FolderGit2, FolderPlus, ShieldCheck, Trash2, X } from "lucide-react";
import { friendlyExecutorName, friendlyStatusLabel } from "../lib/labels.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";

export interface GlobalFeedEntry {
  id: string;
  inputText: string;
  scopeLabel: string;
  status: "pending" | "done" | "error";
  result?: CommandRouteResult;
  error?: string;
}

interface GlobalAssistantViewProps {
  activeProject: Project | null;
  projects: Project[];
  executors: ExecutorConfig[];
  feed: GlobalFeedEntry[];
  attachedTask: { id: string; title: string } | null;
  onDetachTask: () => void;
  onClearFeed: () => Promise<void>;
  onAddProjectFolder: () => Promise<void>;
  onSubmitAssistant: (payload: {
    text: string;
    projectId?: string;
    executorId?: string;
    taskId?: string;
    permLevel?: "read_only" | "worktree_write";
    forceNewTask?: boolean;
    scopeLabel: string;
  }) => Promise<void>;
  onOpenTask: (taskId: string) => void;
}

export function GlobalAssistantView({
  activeProject,
  projects,
  executors,
  feed,
  attachedTask,
  onDetachTask,
  onClearFeed,
  onAddProjectFolder,
  onSubmitAssistant,
  onOpenTask,
}: GlobalAssistantViewProps) {
  const [scope, setScope] = useState<"project" | "all">(activeProject ? "project" : "all");
  const [text, setText] = useState("");
  const [executorId, setExecutorId] = useState("");
  const [readOnlyMode, setReadOnlyMode] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!activeProject) {
      setScope("all");
    } else {
      setScope("project");
    }
  }, [activeProject?.id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [feed]);

  const effectiveScope = activeProject && scope === "project" ? "project" : "all";
  const scopeLabel = effectiveScope === "project" && activeProject ? activeProject.name : "全部项目";

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    // Clear input immediately so the message appears in the dialogue stream right away
    setText("");
    setSending(true);
    setError(null);
    try {
      await onSubmitAssistant({
        text: trimmed,
        projectId: effectiveScope === "project" && activeProject ? activeProject.id : undefined,
        taskId: attachedTask?.id,
        executorId: executorId || undefined,
        permLevel: readOnlyMode ? "read_only" : undefined,
        scopeLabel,
      });
    } catch (err: any) {
      setError(err?.message ?? String(err));
    } finally {
      setSending(false);
    }
  };

  const suggestionHints =
    effectiveScope === "project" && activeProject
      ? [
          `梳理 ${activeProject.name} 的目录结构并列出风险点`,
          "先暂停当前进行中的子代理",
          "@deepseek 帮我对比两个实现方案的取舍",
        ]
      : [
          "先暂停刚才那个任务",
          "@deepseek 帮我对比两个架构方案的取舍",
          projects[0] ? `@${projects[0].name} 梳理项目结构并列出风险点` : "帮我起草一份接口设计方案",
        ];

  if (!activeProject && projects.length === 0) {
    return (
      <>
        <div className="canvas-top-strip" />
        <div className="canvas-scroll" style={{ display: "flex", alignItems: "center" }}>
          <div className="reading-column" style={{ inlineSize: "100%", paddingBlockEnd: 64 }}>
            <div className="onboarding-box">
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--ink-secondary)", fontSize: "13px" }}>
                <FolderGit2 size={16} aria-hidden="true" />
                <span>开始你的第一个项目工作空间</span>
              </div>
              <h1 className="doc-title">选择一个本地项目目录</h1>
              <p style={{ margin: 0, color: "var(--ink-secondary)", fontSize: "14px", lineHeight: 1.65 }}>
                添加项目后，你可以直接在超级助理中对话与派发子代理；所有代码改动都会在独立工作区中推进，完成后由你审阅再合并。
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
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-scroll">
        <div className="reading-column">
          <header className="doc-header">
            <div className="doc-title-row">
              <h1 className="doc-title">超级助理</h1>
              {feed.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ fontSize: "12.5px" }}
                  onClick={() => void onClearFeed()}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>清空记录</span>
                </button>
              )}
            </div>
            <div className="doc-meta-line">
              <span>
                {effectiveScope === "project" && activeProject
                  ? `在「${activeProject.name}」内直接对话与派发子代理；派发后紧接着说话会自动补充给该子代理`
                  : "跨项目统一指挥、派发或控制子代理，或直接发起综合问答"}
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
                    {entry.status === "pending" && (
                      <div className="thinking-row" role="status" aria-live="polite">
                        <span className="thinking-dot" aria-hidden="true" />
                        <span>正在理解意图并思考回复…</span>
                      </div>
                    )}

                    {entry.status === "error" && (
                      <div className="delivery-bar rose" role="alert">
                        <span style={{ fontSize: "13px" }}>发送失败：{entry.error ?? "未知错误"}</span>
                      </div>
                    )}

                    {r?.action === "task_created" && (
                      <div className="delivery-bar neutral">
                        <div className="delivery-bar-text" style={{ flexWrap: "wrap" }}>
                          <span>已派发子代理「{r.task.title}」并开始推进</span>
                          {r.task.permLevel === "read_only" && <span className="pill amber">只读分析</span>}
                        </div>
                        <button type="button" className="btn" onClick={() => onOpenTask(r.task.id)}>
                          <span>进入子代理空间</span>
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </button>
                      </div>
                    )}

                    {r?.action === "task_appended" && (
                      <div className="delivery-bar neutral">
                        <div className="delivery-bar-text">
                          <span>{r.message}</span>
                          {r.queued && <span className="pill">已排队</span>}
                        </div>
                        <button type="button" className="btn" onClick={() => onOpenTask(r.taskId)}>
                          <span>查看子代理</span>
                          <ArrowUpRight size={14} aria-hidden="true" />
                        </button>
                      </div>
                    )}

                    {r?.action === "control_executed" && (
                      <div className="delivery-bar neutral">
                        <span>
                          已处理：子代理现在处于「{friendlyStatusLabel(r.status as any)}」
                        </span>
                        <button type="button" className="btn" onClick={() => onOpenTask(r.taskId)}>
                          <span>查看子代理</span>
                        </button>
                      </div>
                    )}

                    {r?.action === "disambiguation_required" && (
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
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() =>
                              void onSubmitAssistant({
                                text: entry.inputText,
                                projectId: effectiveScope === "project" && activeProject ? activeProject.id : undefined,
                                forceNewTask: true,
                                scopeLabel: entry.scopeLabel,
                              })
                            }
                          >
                            作为新子代理派发
                          </button>
                        </div>
                      </div>
                    )}

                    {r?.action === "direct_reply" && <MarkdownContent content={r.reply} />}
                  </div>
                </div>
              );
            })}
            <div ref={bottomRef} />
          </section>
        </div>
      </div>

      <footer className="composer-dock">
        <div className="composer-box">
          {attachedTask && (
            <div className="composer-context-bar">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minInlineSize: 0 }}>
                <CornerDownRight size={13} style={{ flexShrink: 0 }} aria-hidden="true" />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  继续补充至子代理「{attachedTask.title}」
                </span>
              </span>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ minBlockSize: 24, padding: "2px 7px", fontSize: "12px" }}
                onClick={onDetachTask}
              >
                <X size={12} aria-hidden="true" />
                <span>切回新对话</span>
              </button>
            </div>
          )}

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
              rows={2}
              placeholder={
                attachedTask
                  ? `补充要求或约束给「${attachedTask.title}」（点上方「切回新对话」可派发新子代理）…`
                  : effectiveScope === "project" && activeProject
                    ? `在「${activeProject.name}」内安排工作、分析需求或控制子代理…`
                    : "跨项目安排工作、控制子代理或直接提问…"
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
          </div>

          <div className="composer-subbar">
            <button
              type="button"
              className={`chip-toggle ${readOnlyMode ? "active" : ""}`}
              aria-pressed={readOnlyMode}
              onClick={() => setReadOnlyMode((v) => !v)}
            >
              <ShieldCheck size={13} aria-hidden="true" />
              <span>仅分析不改代码</span>
            </button>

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
