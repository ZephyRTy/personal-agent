import { useEffect, useState } from "react";
import type { ExecutorConfig, PermissionDecision } from "@personal-agent/shared";
import {
  ExternalLink,
  GitBranch,
  GitMerge,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import type { HarnessApiClient, TaskDetailPayload } from "../lib/client.ts";

export type TaskDetailTab = "timeline" | "diff" | "terminal";

interface TaskDetailViewProps {
  client: HarnessApiClient;
  detail: TaskDetailPayload;
  executors: ExecutorConfig[];
  activeTab: TaskDetailTab;
  liveStreamLines: string[];
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onChangeTab: (tab: TaskDetailTab) => void;
  onRefresh: () => Promise<void>;
  onResolveApproval: (approvalId: string, runId: string, decision: PermissionDecision) => Promise<void>;
}

function renderDiffLines(diffText: string) {
  if (!diffText.trim()) {
    return <div style={{ color: "var(--text-muted)", fontSize: "12.5px" }}>当前隔离工作区相对基线暂无文件差异。</div>;
  }
  return (
    <pre className="diff-pre">
      {diffText.split("\n").map((line, i) => {
        if (line.startsWith("+") && !line.startsWith("+++")) {
          return (
            <span key={i} className="diff-line-add">
              {line}
            </span>
          );
        }
        if (line.startsWith("-") && !line.startsWith("---")) {
          return (
            <span key={i} className="diff-line-del">
              {line}
            </span>
          );
        }
        if (line.startsWith("@@") || line.startsWith("diff --git")) {
          return (
            <span key={i} className="diff-line-hunk">
              {line}
            </span>
          );
        }
        return <span key={i}>{`${line}\n`}</span>;
      })}
    </pre>
  );
}

export function TaskDetailView({
  client,
  detail,
  executors,
  activeTab,
  liveStreamLines,
  defaultIde,
  onChangeTab,
  onRefresh,
  onResolveApproval,
}: TaskDetailViewProps) {
  const { task, runs, approvals, snapshots, events } = detail;
  const [diffText, setDiffText] = useState<string>("");
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [handoffExec, setHandoffExec] = useState<string>(executors[0]?.executorId ?? "agy-acp");
  const [handoffReadOnly, setHandoffReadOnly] = useState(false);
  const [handoffFreshSession, setHandoffFreshSession] = useState(false);
  const [termCmd, setTermCmd] = useState("");
  const [termOutput, setTermOutput] = useState<string[]>([]);

  const latestSnapshot = snapshots[0] ?? null;
  const pendingApprovals = approvals.filter((a) => a.status === "pending");

  useEffect(() => {
    if (activeTab === "diff" && latestSnapshot?.diffArtifactId) {
      client
        .getArtifactContent(latestSnapshot.diffArtifactId)
        .then((res) => setDiffText(res.content))
        .catch(() => setDiffText(""));
    }
  }, [activeTab, latestSnapshot?.diffArtifactId, client]);

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setFeedback(null);
    try {
      await fn();
      await onRefresh();
    } catch (err: any) {
      setFeedback({ tone: "error", text: err?.payload?.mergeResult?.detail ?? err?.message ?? String(err) });
    } finally {
      setBusy(null);
    }
  };

  const handleCaptureSnapshot = () =>
    runAction("snapshot", async () => {
      const res = await client.captureSnapshot(task.id);
      setDiffText(res.fullDiff);
      setFeedback({
        tone: "ok",
        text: `已刷新候选快照 ${res.snapshot.candidateTreeHash.slice(0, 10)}（${res.snapshot.changedFiles.length} 个变更文件）`,
      });
    });

  const handleMerge = () => {
    if (!latestSnapshot) return;
    void runAction("merge", async () => {
      const res = await client.mergeSnapshot(task.id, latestSnapshot.id);
      setFeedback({
        tone: "ok",
        text: `已安全合并回 ${task.targetBranch}（commit ${res.mergeResult.mergedCommit?.slice(0, 8)}）并清理隔离工作区。`,
      });
    });
  };

  const handleExecTerminal = async () => {
    const cmd = termCmd.trim();
    if (!cmd) return;
    setTermCmd("");
    setTermOutput((prev) => [...prev, `$ ${cmd}`]);
    try {
      const res = await client.execInWorktree(task.id, cmd);
      const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      setTermOutput((prev) => [...prev, out || `(exit ${res.exitCode})`]);
    } catch (err: any) {
      setTermOutput((prev) => [...prev, `Error: ${err?.message ?? String(err)}`]);
    }
  };

  const isRunning = task.status === "running" || task.status === "needs_input";

  return (
    <>
      <div className="tab-bar" role="tablist" aria-label="任务详情视图">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "timeline"}
          className="tab-btn"
          onClick={() => onChangeTab("timeline")}
        >
          执行时间线 ({events.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "diff"}
          className="tab-btn"
          onClick={() => onChangeTab("diff")}
        >
          改动 Diff 与一键合并 {latestSnapshot ? `(${latestSnapshot.changedFiles.length})` : ""}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "terminal"}
          className="tab-btn"
          onClick={() => onChangeTab("terminal")}
        >
          工作区终端与原始流
        </button>

        <div style={{ marginInlineStart: "auto", display: "flex", alignItems: "center", gap: 6, paddingBlock: 5 }}>
          {isRunning ? (
            <>
              <button
                type="button"
                className="btn"
                disabled={busy !== null}
                onClick={() => void runAction("pause", async () => void (await client.pauseTask(task.id)))}
              >
                <Pause size={13} aria-hidden="true" />
                <span>暂停</span>
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy !== null}
                onClick={() => void runAction("cancel", async () => void (await client.cancelTask(task.id)))}
              >
                <Square size={13} aria-hidden="true" />
                <span>取消</span>
              </button>
            </>
          ) : (
            task.status !== "archived" && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy !== null}
                onClick={() => void runAction("resume", async () => void (await client.resumeTask(task.id)))}
              >
                <Play size={13} aria-hidden="true" />
                <span>继续执行</span>
              </button>
            )
          )}

          {task.worktreePath && (
            <button
              type="button"
              className="btn"
              onClick={() =>
                void runAction("ide", async () => {
                  await client.openInIde(task.id, defaultIde);
                  setFeedback({ tone: "ok", text: `已在 ${defaultIde} 中打开隔离目录` });
                })
              }
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>IDE 打开</span>
            </button>
          )}
        </div>
      </div>

      <div className="workspace-scroll">
        <div className="content-wide">
          {feedback && (
            <div
              className={`panel ${feedback.tone === "error" ? "panel-rose" : ""}`}
              role="status"
              style={{ padding: "10px 14px", fontSize: "13px" }}
            >
              {feedback.text}
            </div>
          )}

          {pendingApprovals.map((apr) => (
            <section key={apr.id} className="panel panel-amber">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                  <ShieldAlert size={15} aria-hidden="true" />
                  <span>执行器请求授权：{apr.toolName}</span>
                </div>
                <button type="button" className="btn" onClick={() => onChangeTab("terminal")}>
                  <Terminal size={13} aria-hidden="true" />
                  <span>切到终端接管</span>
                </button>
              </div>
              <p style={{ margin: "6px 0", fontSize: "13px" }}>{apr.toolSummary}</p>
              <pre className="diff-pre" style={{ maxBlockSize: 110, marginBlockEnd: 10 }}>
                {JSON.stringify(apr.toolArgs, null, 2)}
              </pre>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void onResolveApproval(apr.id, apr.runId, "allow_once")}
                >
                  允许一次
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => void onResolveApproval(apr.id, apr.runId, "reject_once")}
                >
                  拒绝
                </button>
              </div>
            </section>
          ))}

          {activeTab === "timeline" && (
            <>
              <section className="panel">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBlockEnd: 10 }}>
                  <h2 style={{ margin: 0, fontSize: "14px" }}>跨执行器交接 / 换订阅续跑</h2>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: "12px", color: "var(--text-secondary)" }}>
                      <input
                        type="checkbox"
                        checked={handoffReadOnly}
                        onChange={(e) => setHandoffReadOnly(e.target.checked)}
                      />
                      收窄为只读
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: "12px", color: "var(--text-secondary)" }}>
                      <input
                        type="checkbox"
                        checked={handoffFreshSession}
                        onChange={(e) => setHandoffFreshSession(e.target.checked)}
                      />
                      独立新会话
                    </label>
                    <select
                      aria-label="选择交接执行器"
                      className="select-input"
                      style={{ inlineSize: "auto" }}
                      value={handoffExec}
                      onChange={(e) => setHandoffExec(e.target.value)}
                    >
                      {executors
                        .filter((e) => e.enabled)
                        .map((e) => (
                          <option key={e.executorId} value={e.executorId}>
                            {e.displayName} ({e.capabilities.verifiedLevel})
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy !== null || task.status === "archived"}
                      onClick={() =>
                        void runAction("handoff", async () => {
                          await client.handoffTask(task.id, {
                            executorId: handoffExec,
                            permLevelOverride: handoffReadOnly ? "read_only" : undefined,
                            forceFreshSession: handoffFreshSession || undefined,
                          });
                          setFeedback({ tone: "ok", text: `已将任务安全交接至 ${handoffExec}` });
                        })
                      }
                    >
                      切换执行器继续
                    </button>
                  </div>
                </div>
                <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-secondary)" }}>
                  切换前系统会自动确认旧执行器进程组完全退出（stop_confirmed），并基于独立任务档案与当前 Worktree 实时差异交接。
                </p>
              </section>

              <section className="panel">
                <h2 className="section-label">执行记录 (Runs · 共 {runs.length} 轮)</h2>
                {runs.length === 0 ? (
                  <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "12.5px" }}>尚无执行记录。</p>
                ) : (
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">执行器 / 模型</th>
                        <th scope="col">租约</th>
                        <th scope="col">停止状态</th>
                        <th scope="col">摘要 / 错误</th>
                      </tr>
                    </thead>
                    <tbody>
                      {runs.map((r) => (
                        <tr key={r.id}>
                          <td className="mono">
                            {r.executorId}
                            {r.modelId ? ` / ${r.modelId}` : ""}
                          </td>
                          <td className="mono">v{r.leaseVersion}</td>
                          <td>
                            <span className={`badge ${r.stopState === "stop_confirmed" ? "emerald" : "accent"}`}>
                              {r.stopState}
                            </span>
                          </td>
                          <td style={{ color: r.errorMessage ? "var(--rose)" : "var(--text-secondary)" }}>
                            {r.errorMessage || r.resultSummary || "运行中…"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="panel">
                <h2 className="section-label">同事务事件时间线 ({events.length})</h2>
                <ul className="task-list" role="list">
                  {events
                    .slice()
                    .reverse()
                    .map((ev) => (
                      <li
                        key={ev.seq}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          gap: 10,
                          padding: "6px 2px",
                          borderBlockEnd: "1px solid var(--border)",
                          fontSize: "12.5px",
                        }}
                      >
                        <div>
                          <span className="mono" style={{ color: "var(--accent)", marginInlineEnd: 8 }}>
                            #{ev.seq} {ev.eventType}
                          </span>
                          <span className="mono" style={{ color: "var(--text-secondary)" }}>
                            {JSON.stringify(ev.payload)}
                          </span>
                        </div>
                        <span className="mono" style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                          {ev.createdAt.slice(11, 19)}
                        </span>
                      </li>
                    ))}
                </ul>
              </section>
            </>
          )}

          {activeTab === "diff" && (
            <section className="panel" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <GitBranch size={15} aria-hidden="true" />
                  <span className="mono">
                    {task.worktreeBranch ?? "(无隔离分支)"} → {task.targetBranch ?? "—"}
                  </span>
                  {latestSnapshot && (
                    <span className="badge mono">tree {latestSnapshot.candidateTreeHash.slice(0, 10)}</span>
                  )}
                  {latestSnapshot && (
                    <span
                      className={`badge ${
                        latestSnapshot.verificationStatus === "verified_pass"
                          ? "emerald"
                          : latestSnapshot.verificationStatus === "failed"
                            ? "rose"
                            : "amber"
                      }`}
                    >
                      验证状态：
                      {latestSnapshot.verificationStatus === "verified_pass"
                        ? "有证据通过"
                        : latestSnapshot.verificationStatus === "failed"
                          ? "失败"
                          : "未验证"}
                    </span>
                  )}
                </div>

                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy !== null || !task.worktreePath}
                    onClick={handleCaptureSnapshot}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>刷新候选快照</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy !== null || !latestSnapshot || isRunning || task.status === "archived"}
                    onClick={handleMerge}
                  >
                    <GitMerge size={13} aria-hidden="true" />
                    <span>一键合并回 {task.targetBranch ?? "目标分支"}</span>
                  </button>
                  {task.worktreePath && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={busy !== null || isRunning}
                      onClick={() =>
                        void runAction("discard", async () => {
                          await client.discardTask(task.id);
                          setFeedback({ tone: "ok", text: "已放弃任务改动并清理隔离目录。" });
                        })
                      }
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      <span>丢弃改动</span>
                    </button>
                  )}
                </div>
              </div>

              {latestSnapshot?.executorSelfReport && (
                <div style={{ fontSize: "12.5px", color: "var(--text-secondary)" }}>
                  <strong>执行器自述（供参考，不等同实测证据）：</strong>
                  {latestSnapshot.executorSelfReport}
                </div>
              )}

              {renderDiffLines(diffText)}
            </section>
          )}

          {activeTab === "terminal" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <section className="panel">
                <h2 className="section-label">执行器实时输出流</h2>
                <pre className="terminal-log">
                  {liveStreamLines.length > 0 ? liveStreamLines.join("\n") : "（等待执行器流式输出…）"}
                </pre>
              </section>

              <section className="panel" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <h2 className="section-label" style={{ margin: 0 }}>
                    隔离工作区交互命令台
                  </h2>
                  <span className="mono" style={{ color: "var(--text-muted)" }}>
                    cwd: {task.worktreePath ?? "(项目根目录)"}
                  </span>
                </div>
                <pre className="terminal-log" style={{ minBlockSize: 160 }}>
                  {termOutput.length > 0 ? termOutput.join("\n") : "在此可直接运行 git status / npm test 等命令手动排查或验证。"}
                </pre>
                <div style={{ display: "flex", gap: 8 }}>
                  <label htmlFor="wt-cmd-input" className="visually-hidden">
                    在工作区执行命令
                  </label>
                  <input
                    id="wt-cmd-input"
                    className="text-input mono"
                    placeholder="输入命令并回车（如 git status 或 npm test）"
                    value={termCmd}
                    onChange={(e) => setTermCmd(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleExecTerminal();
                      }
                    }}
                  />
                  <button type="button" className="btn btn-primary" onClick={() => void handleExecTerminal()}>
                    执行
                  </button>
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
