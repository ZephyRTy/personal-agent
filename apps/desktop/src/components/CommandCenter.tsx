import { useState } from "react";
import type {
  Approval,
  CommandRouteResult,
  ExecutorConfig,
  PermissionDecision,
  Project,
  Task,
} from "@personal-agent/shared";
import { ArrowUpRight, Send, ShieldAlert, Terminal } from "lucide-react";

export interface CommandFeedEntry {
  id: string;
  inputText: string;
  result: CommandRouteResult;
  createdAt: string;
}

interface CommandCenterProps {
  projects: Project[];
  executors: ExecutorConfig[];
  tasks: Task[];
  pendingApprovals: Approval[];
  feed: CommandFeedEntry[];
  onSubmitCommand: (payload: {
    text: string;
    projectId?: string;
    executorId?: string;
    taskId?: string;
  }) => Promise<void>;
  onResolveApproval: (approvalId: string, runId: string, decision: PermissionDecision) => Promise<void>;
  onOpenTask: (taskId: string, initialTab?: "timeline" | "diff" | "terminal") => void;
}

export function CommandCenter({
  projects,
  executors,
  tasks,
  pendingApprovals,
  feed,
  onSubmitCommand,
  onResolveApproval,
  onOpenTask,
}: CommandCenterProps) {
  const [text, setText] = useState("");
  const [projectId, setProjectId] = useState("");
  const [executorId, setExecutorId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const taskMap = new Map(tasks.map((t) => [t.id, t]));

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onSubmitCommand({
        text: trimmed,
        projectId: projectId || undefined,
        executorId: executorId || undefined,
      });
      setText("");
    } catch (err: any) {
      setErrorMsg(err?.message ?? String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="workspace-scroll">
        <div className="content-column">
          {/* High-signal pending approvals pinned at top */}
          {pendingApprovals.map((apr) => {
            const task = taskMap.get(apr.taskId);
            return (
              <section key={apr.id} className="panel panel-amber" aria-live="polite">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 7, fontWeight: 600 }}>
                    <ShieldAlert size={16} aria-hidden="true" />
                    <span>待确认审批 · {task?.title ?? apr.taskId}</span>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onOpenTask(apr.taskId, "terminal")}
                  >
                    <Terminal size={13} aria-hidden="true" />
                    <span>切到终端接管</span>
                  </button>
                </div>
                <p style={{ margin: "8px 0 6px", fontSize: "13px" }}>
                  <strong>{apr.toolName}</strong>：{apr.toolSummary}
                </p>
                <pre className="diff-pre" style={{ maxBlockSize: 120, marginBlockEnd: 10 }}>
                  {JSON.stringify(apr.toolArgs, null, 2)}
                </pre>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => onResolveApproval(apr.id, apr.runId, "allow_once")}
                  >
                    允许一次
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={() => onResolveApproval(apr.id, apr.runId, "reject_once")}
                  >
                    拒绝（Fail-closed）
                  </button>
                </div>
              </section>
            );
          })}

          {feed.length === 0 && pendingApprovals.length === 0 && (
            <div className="panel" style={{ padding: "24px 20px" }}>
              <h2 style={{ margin: "0 0 6px", fontSize: "15px" }}>个人研发总控台已就绪</h2>
              <p style={{ margin: "0 0 12px", color: "var(--text-secondary)", fontSize: "13px" }}>
                直接用自然语言派发并行任务、暂停或接续工作。系统会自动为同一 Git 仓库创建隔离 Worktree，主线只汇报卡点与验收结果。
              </p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                <span className="badge mono">@agy 查清并修复当前项目的问题</span>
                <span className="badge mono">@codex 补全核心模块单元测试</span>
                <span className="badge mono">@deepseek 对比两种状态机方案</span>
                <span className="badge mono">先暂停</span>
              </div>
            </div>
          )}

          {feed.map((entry) => {
            const r = entry.result;
            return (
              <article key={entry.id} className="panel" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ fontSize: "13px", fontWeight: 500, color: "var(--text-primary)" }}>
                  {entry.inputText}
                </div>

                {r.action === "task_created" && (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className="badge accent">{r.deduplicated ? "已去重复用任务" : "已派发新任务"}</span>
                      <span style={{ fontSize: "13px", color: "var(--text-secondary)" }}>{r.task.title}</span>
                    </div>
                    <button type="button" className="btn" onClick={() => onOpenTask(r.task.id, "timeline")}>
                      <span>查看进度</span>
                      <ArrowUpRight size={13} aria-hidden="true" />
                    </button>
                  </div>
                )}

                {r.action === "task_appended" && (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <span style={{ fontSize: "13px", color: "var(--text-secondary)" }}>{r.message}</span>
                    <button type="button" className="btn" onClick={() => onOpenTask(r.taskId, "timeline")}>
                      <span>查看任务</span>
                      <ArrowUpRight size={13} aria-hidden="true" />
                    </button>
                  </div>
                )}

                {r.action === "control_executed" && (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <span className="badge">
                      控制指令已执行：{r.control} → {r.status}
                    </span>
                    <button type="button" className="btn" onClick={() => onOpenTask(r.taskId, "timeline")}>
                      <span>打开任务</span>
                      <ArrowUpRight size={13} aria-hidden="true" />
                    </button>
                  </div>
                )}

                {r.action === "disambiguation_required" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ fontSize: "13px", color: "var(--amber)", fontWeight: 500 }}>{r.prompt}</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {r.candidates.map((c) => (
                        <button
                          key={c.taskId}
                          type="button"
                          className="btn"
                          onClick={() =>
                            onSubmitCommand({
                              text: entry.inputText,
                              taskId: c.taskId,
                            })
                          }
                        >
                          <span>{c.title}</span>
                          <span className="mono" style={{ color: "var(--text-muted)" }}>
                            ({c.status})
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {r.action === "direct_reply" && (
                  <div style={{ fontSize: "13px", color: "var(--text-secondary)", whiteSpace: "pre-wrap" }}>
                    <span className="badge" style={{ marginInlineEnd: 8 }}>
                      {r.executorId}
                    </span>
                    {r.reply}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </div>

      <footer className="composer-bar">
        <div className="composer-inner">
          {errorMsg && (
            <div className="panel panel-rose" role="alert" style={{ padding: "8px 12px", fontSize: "12.5px" }}>
              {errorMsg}
            </div>
          )}
          <div className="composer-controls">
            <label htmlFor="cmd-project" className="visually-hidden">
              目标项目
            </label>
            <select
              id="cmd-project"
              className="select-input"
              style={{ inlineSize: "auto", minInlineSize: 150 }}
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">自动识别 / 全局</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  项目: {p.name}
                </option>
              ))}
            </select>

            <label htmlFor="cmd-executor" className="visually-hidden">
              指定执行器
            </label>
            <select
              id="cmd-executor"
              className="select-input"
              style={{ inlineSize: "auto", minInlineSize: 180 }}
              value={executorId}
              onChange={(e) => setExecutorId(e.target.value)}
            >
              <option value="">默认执行器</option>
              {executors
                .filter((e) => e.enabled)
                .map((e) => (
                  <option key={e.executorId} value={e.executorId}>
                    {e.displayName}
                  </option>
                ))}
            </select>

            <div style={{ display: "flex", gap: 4, marginInlineStart: "auto" }}>
              {["@agy", "@codex", "@deepseek"].map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="btn mono"
                  style={{ minBlockSize: 26, padding: "2px 8px" }}
                  onClick={() => setText((prev) => (prev ? `${prev} ${tag} ` : `${tag} `))}
                >
                  {tag}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
            <label htmlFor="command-input" className="visually-hidden">
              输入研发任务或控制指令
            </label>
            <textarea
              id="command-input"
              className="composer-textarea"
              placeholder="输入任务目标、补充要求或控制指令（如：@agy 修复切币行情串用；⌘+Enter 发送）"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <button
              type="button"
              className="btn btn-primary"
              style={{ minBlockSize: 40, paddingInline: 16 }}
              disabled={submitting || !text.trim()}
              onClick={() => void handleSend()}
            >
              <Send size={14} aria-hidden="true" />
              <span>{submitting ? "派发中" : "发送"}</span>
            </button>
          </div>
        </div>
      </footer>
    </>
  );
}
