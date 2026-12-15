import { useMemo, useState } from "react";
import type { ExecutorConfig, PermissionDecision, Project } from "@personal-agent/shared";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileDiff,
  MoreHorizontal,
  Pause,
  Play,
  Terminal,
  Trash2,
} from "lucide-react";
import type { HarnessApiClient, TaskDetailPayload } from "../lib/client.ts";
import {
  friendlyEventSummary,
  friendlyExecutorName,
  friendlyMergeAdvice,
  friendlyStatusLabel,
  friendlyVerificationLabel,
  statusTone,
} from "../lib/labels.ts";

interface TaskWorkspaceProps {
  client: HarnessApiClient;
  detail: TaskDetailPayload;
  project: Project | null;
  executors: ExecutorConfig[];
  liveStreamLines: string[];
  rightPanelOpen: boolean;
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onToggleRightPanel: (open?: boolean) => void;
  onRefresh: () => Promise<void>;
  onResolveApproval: (approvalId: string, runId: string, decision: PermissionDecision) => Promise<void>;
}

interface ThreadItem {
  id: string;
  role: "user" | "assistant";
  actor?: string;
  text: string;
  error?: string | null;
  createdAt: string;
}

export function TaskWorkspace({
  client,
  detail,
  project,
  executors,
  liveStreamLines,
  rightPanelOpen,
  defaultIde,
  onToggleRightPanel,
  onRefresh,
  onResolveApproval,
}: TaskWorkspaceProps) {
  const { task, runs, approvals, snapshots, events } = detail;

  const [inputText, setInputText] = useState("");
  const [selectedExecutor, setSelectedExecutor] = useState<string>("");
  const [sending, setSending] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showProcess, setShowProcess] = useState(false);
  const [showMiniTerminal, setShowMiniTerminal] = useState(false);
  const [termCmd, setTermCmd] = useState("");
  const [termLines, setTermLines] = useState<string[]>([]);
  const [notice, setNotice] = useState<{ tone: "sage" | "amber" | "rose"; text: string } | null>(null);
  const [merging, setMerging] = useState(false);

  const latestSnapshot = snapshots[0] ?? null;
  const pendingApprovals = approvals.filter((a) => a.status === "pending");
  const isRunning = task.status === "running" || task.status === "needs_input";

  const collaborators = useMemo(() => {
    const names = Array.from(new Set(runs.map((r) => friendlyExecutorName(r.executorId))));
    return names.length > 0 ? names.join(" & ") : friendlyExecutorName(project?.defaultExecutorId);
  }, [runs, project?.defaultExecutorId]);

  const activeExecutorId = selectedExecutor || runs[0]?.executorId || project?.defaultExecutorId || "agy-acp";

  // Build natural chronological dialogue turns from task goal + follow-up events + runs
  const threadItems = useMemo<ThreadItem[]>(() => {
    const items: ThreadItem[] = [
      {
        id: `goal_${task.id}`,
        role: "user",
        text: task.goal,
        createdAt: task.createdAt,
      },
    ];

    for (const ev of events) {
      if (ev.eventType === "route_decision" && ev.payload?.action === "task_appended") {
        const msg = String(ev.payload.text ?? "");
        if (msg) {
          items.push({
            id: `ev_${ev.seq}`,
            role: "user",
            text: msg,
            createdAt: ev.createdAt,
          });
        }
      }
    }

    for (const r of runs.slice().reverse()) {
      const text = r.resultSummary || (r.endedAt ? "" : "正在处理你的请求…");
      if (text || r.errorMessage) {
        items.push({
          id: r.id,
          role: "assistant",
          actor: friendlyExecutorName(r.executorId),
          text: text || "执行未完成",
          error: r.errorMessage,
          createdAt: r.startedAt,
        });
      }
    }

    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return items;
  }, [task, events, runs]);

  const processSummaries = useMemo(() => {
    return events
      .map((ev) => ({
        seq: ev.seq,
        time: ev.createdAt.slice(11, 19),
        label: friendlyEventSummary(ev.eventType, ev.payload),
      }))
      .filter((x): x is { seq: number; time: string; label: string } => Boolean(x.label));
  }, [events]);

  const handleSendFollowUp = async () => {
    const trimmed = inputText.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setNotice(null);
    try {
      const idempotencyKey = `ui_msg_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      await client.submitCommand({
        idempotencyKey,
        taskId: task.id,
        text: trimmed,
        executorId: activeExecutorId,
      });
      setInputText("");
      await onRefresh();
    } catch (err: any) {
      setNotice({ tone: "rose", text: err?.message ?? String(err) });
    } finally {
      setSending(false);
    }
  };

  const handleQuickMerge = async () => {
    setMerging(true);
    setNotice(null);
    try {
      let snap = latestSnapshot;
      if (!snap) {
        const captured = await client.captureSnapshot(task.id);
        snap = captured.snapshot;
      }
      await client.mergeSnapshot(task.id, snap.id);
      setNotice({ tone: "sage", text: `已将改动合并回 ${task.targetBranch ?? "目标分支"}，任务已完成。` });
      onToggleRightPanel(false);
      await onRefresh();
    } catch (err: any) {
      const reason = err?.payload?.mergeResult?.reason as string | undefined;
      if (reason === "candidate_changed_since_review") {
        await client.captureSnapshot(task.id).catch(() => undefined);
        onToggleRightPanel(true);
      }
      setNotice({
        tone: "amber",
        text: friendlyMergeAdvice(reason, err?.payload?.mergeResult?.detail ?? err?.message),
      });
      await onRefresh();
    } finally {
      setMerging(false);
    }
  };

  const handleOpenIde = async () => {
    try {
      await client.openInIde(task.id, defaultIde);
    } catch (err: any) {
      setNotice({ tone: "rose", text: err?.message ?? String(err) });
    }
  };

  const handleRunTerm = async () => {
    const cmd = termCmd.trim();
    if (!cmd) return;
    setTermCmd("");
    setTermLines((prev) => [...prev, `$ ${cmd}`]);
    try {
      const res = await client.execInWorktree(task.id, cmd);
      const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      setTermLines((prev) => [...prev, out || `(完成，退出码 ${res.exitCode})`]);
    } catch (err: any) {
      setTermLines((prev) => [...prev, `出错：${err?.message ?? String(err)}`]);
    }
  };

  const hasChanges = Boolean(task.worktreePath) || (latestSnapshot?.changedFiles.length ?? 0) > 0;
  const changedCount = latestSnapshot?.changedFiles.length ?? 0;

  return (
    <>
      <div className="canvas-top-strip">
        <div className="canvas-top-actions">
          {hasChanges && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => onToggleRightPanel(!rightPanelOpen)}
            >
              <FileDiff size={14} aria-hidden="true" />
              <span>{rightPanelOpen ? "收起改动" : changedCount > 0 ? `查看改动 (${changedCount})` : "查看改动"}</span>
            </button>
          )}
          <div className="menu-wrap">
            <button
              type="button"
              className="icon-btn"
              aria-label="更多任务操作"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((o) => !o)}
            >
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>
            {menuOpen && (
              <div className="menu-popover" role="menu">
                {isRunning ? (
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={async () => {
                      setMenuOpen(false);
                      await client.pauseTask(task.id);
                      await onRefresh();
                    }}
                  >
                    <Pause size={14} aria-hidden="true" />
                    <span>暂停任务</span>
                  </button>
                ) : (
                  task.status !== "archived" && (
                    <button
                      type="button"
                      className="menu-item"
                      role="menuitem"
                      onClick={async () => {
                        setMenuOpen(false);
                        await client.resumeTask(task.id);
                        await onRefresh();
                      }}
                    >
                      <Play size={14} aria-hidden="true" />
                      <span>继续任务</span>
                    </button>
                  )
                )}

                {task.worktreePath && (
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      void handleOpenIde();
                    }}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    <span>在编辑器中打开</span>
                  </button>
                )}

                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    setShowProcess(true);
                    setShowMiniTerminal(true);
                  }}
                >
                  <Terminal size={14} aria-hidden="true" />
                  <span>打开工作区终端</span>
                </button>

                {task.worktreePath && !isRunning && (
                  <button
                    type="button"
                    className="menu-item danger"
                    role="menuitem"
                    onClick={async () => {
                      setMenuOpen(false);
                      await client.discardTask(task.id);
                      onToggleRightPanel(false);
                      await onRefresh();
                    }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>放弃本次改动</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="canvas-scroll">
        <div className="reading-column">
          {/* Notion-style clean Document Header */}
          <header className="doc-header">
            <div className="doc-title-row">
              <h1 className="doc-title">{task.title}</h1>
            </div>
            <div className="doc-meta-line">
              <span>项目 {project?.name ?? "全局"}</span>
              {task.targetBranch && (
                <>
                  <span className="meta-sep">·</span>
                  <span>分支 {task.targetBranch}</span>
                </>
              )}
              <span className="meta-sep">·</span>
              <span>协作助理 {collaborators}</span>
              <span className="meta-sep">·</span>
              <span className={`pill ${statusTone(task.status)}`}>{friendlyStatusLabel(task.status)}</span>
            </div>
          </header>

          {/* Calm Delivery Summary Bar when ready to review */}
          {task.status === "ready_for_review" && hasChanges && (
            <section className="delivery-bar" aria-label="交付验收摘要">
              <div className="delivery-bar-text">
                <Check size={16} style={{ color: "var(--sage)", flexShrink: 0 }} aria-hidden="true" />
                <span>
                  {changedCount > 0 ? `改动了 ${changedCount} 个文件` : "已完成修改"}
                  {" · "}
                  {friendlyVerificationLabel(latestSnapshot?.verificationStatus ?? "unverified")}
                </span>
              </div>
              <div className="delivery-bar-actions">
                {task.worktreePath && (
                  <button type="button" className="btn btn-ghost" onClick={() => void handleOpenIde()}>
                    在 IDE 打开
                  </button>
                )}
                <button type="button" className="btn" onClick={() => onToggleRightPanel(true)}>
                  查看改动
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={merging}
                  onClick={() => void handleQuickMerge()}
                >
                  {merging ? "合并中…" : "合并改动"}
                </button>
              </div>
            </section>
          )}

          {notice && (
            <div className={`delivery-bar ${notice.tone === "sage" ? "" : notice.tone}`} role="status">
              <span style={{ fontSize: "13.5px" }}>{notice.text}</span>
              {notice.tone !== "sage" && task.worktreePath && (
                <button type="button" className="btn" onClick={() => void handleOpenIde()}>
                  在 IDE 打开
                </button>
              )}
            </div>
          )}

          {/* Natural Conversational Thread */}
          <section className="dialogue-stream" aria-label="任务对话流">
            {threadItems.map((item) =>
              item.role === "user" ? (
                <div key={item.id} className="msg-user-wrap">
                  <div className="msg-user-bubble">{item.text}</div>
                </div>
              ) : (
                <div key={item.id} className="msg-assistant-block">
                  {item.actor && (
                    <div className="msg-assistant-actor">
                      <span className="pill">{item.actor}</span>
                    </div>
                  )}
                  <div className="msg-assistant-prose">{item.text}</div>
                  {item.error && (
                    <div className="delivery-bar rose" style={{ padding: "10px 14px", fontSize: "13px" }}>
                      {item.error}
                    </div>
                  )}
                </div>
              )
            )}

            {/* Inline Calm Approval Card when assistant needs user confirmation */}
            {pendingApprovals.map((apr) => (
              <section key={apr.id} className="approval-box" aria-live="polite">
                <div className="approval-title">
                  <span>需要你的确认：{apr.toolSummary}</span>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ fontSize: "12.5px" }}
                    onClick={() => {
                      setShowProcess(true);
                      setShowMiniTerminal(true);
                    }}
                  >
                    在终端查看
                  </button>
                </div>
                {Object.keys(apr.toolArgs).length > 0 && (
                  <pre className="approval-code">{JSON.stringify(apr.toolArgs, null, 2)}</pre>
                )}
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void onResolveApproval(apr.id, apr.runId, "allow_once")}
                  >
                    允许这次
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void onResolveApproval(apr.id, apr.runId, "reject_once")}
                  >
                    暂不执行
                  </button>
                </div>
              </section>
            ))}

            {/* Quiet Progressive Disclosure for Execution Process & Optional Terminal */}
            <div>
              <button
                type="button"
                className="process-disclosure-btn"
                aria-expanded={showProcess}
                onClick={() => setShowProcess((s) => !s)}
              >
                <span>
                  {isRunning
                    ? "正在后台推进 · 查看执行记录"
                    : `查看执行记录 (${processSummaries.length})`}
                </span>
                {showProcess ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
              </button>

              {showProcess && (
                <div className="process-drawer-box" style={{ marginBlockStart: 8 }}>
                  {processSummaries.length > 0 && (
                    <ul className="sidebar-task-list" role="list" style={{ gap: 4 }}>
                      {processSummaries.map((p) => (
                        <li
                          key={p.seq}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            fontSize: "12.5px",
                            color: "var(--ink-secondary)",
                          }}
                        >
                          <span>{p.label}</span>
                          <span className="mono" style={{ color: "var(--ink-muted)" }}>
                            {p.time}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {liveStreamLines.length > 0 && (
                    <pre className="terminal-mini">{liveStreamLines.slice(-40).join("\n")}</pre>
                  )}

                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ paddingInline: 6, fontSize: "12.5px" }}
                      onClick={() => setShowMiniTerminal((v) => !v)}
                    >
                      <Terminal size={13} aria-hidden="true" />
                      <span>{showMiniTerminal ? "收起工作区终端" : "打开工作区终端"}</span>
                    </button>
                  </div>

                  {showMiniTerminal && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {termLines.length > 0 && <pre className="terminal-mini">{termLines.join("\n")}</pre>}
                      <div style={{ display: "flex", gap: 6 }}>
                        <input
                          aria-label="在当前任务目录运行命令"
                          className="field-input mono"
                          placeholder="在任务隔离目录运行命令，如 git status 或 npm test"
                          value={termCmd}
                          onChange={(e) => setTermCmd(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleRunTerm();
                            }
                          }}
                        />
                        <button type="button" className="btn" onClick={() => void handleRunTerm()}>
                          运行
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>

      {/* Direction B Floating Rounded Composer */}
      <footer className="composer-dock">
        <div className="composer-box">
          <div className="composer-row">
            <label htmlFor="task-composer-input" className="visually-hidden">
              继续对这个任务提要求
            </label>
            <textarea
              id="task-composer-input"
              className="composer-input"
              rows={1}
              placeholder="继续对这个任务提要求…"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendFollowUp();
                }
              }}
            />
            <div className="composer-tools">
              <select
                aria-label="选择本次响应的助理"
                className="agent-select"
                value={activeExecutorId}
                onChange={(e) => setSelectedExecutor(e.target.value)}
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
                aria-label="发送"
                disabled={sending || !inputText.trim()}
                onClick={() => void handleSendFollowUp()}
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
