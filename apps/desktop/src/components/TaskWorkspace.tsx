import { useEffect, useMemo, useRef, useState } from "react";
import {
  detectExecutorDirective,
  pickHandoffCandidates,
  type ApprovalPolicy,
  type ExecutorConfig,
  type PermissionDecision,
  type Project,
} from "@personal-agent/shared";
import {
  ArrowLeftRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileDiff,
  FlaskConical,
  MoreHorizontal,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  Zap,
} from "lucide-react";
import type { HarnessApiClient, TaskDetailPayload } from "../lib/client.ts";
import {
  APPROVAL_POLICY_OPTIONS,
  approvalPolicyTone,
  friendlyApprovalPolicyLabel,
  friendlyEffortLabel,
  friendlyEventSummary,
  friendlyExecutorName,
  friendlyMergeAdvice,
  friendlyStatusLabel,
  friendlyVerificationLabel,
  statusTone,
} from "../lib/labels.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { ModelPickerPopover } from "./ModelPickerPopover.tsx";

interface TaskWorkspaceProps {
  client: HarnessApiClient;
  detail: TaskDetailPayload;
  project: Project | null;
  executors: ExecutorConfig[];
  draft: string;
  onChangeDraft: (value: string) => void;
  liveStreamLines: string[];
  liveAssistantText: string;
  rightPanelOpen: boolean;
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onToggleRightPanel: (open?: boolean) => void;
  onRefresh: () => Promise<void>;
  onRequestDiscard: () => void;
  onRequestDelete: () => void;
  onResolveApproval: (approvalId: string, runId: string, decision: PermissionDecision, reason?: string) => Promise<void>;
  onRefreshModels: (executorId: string) => Promise<void>;
}

interface ThreadItem {
  id: string;
  role: "user" | "assistant";
  actor?: string;
  text: string;
  badge?: string;
  error?: string | null;
  createdAt: string;
}

export function TaskWorkspace({
  client,
  detail,
  project,
  executors,
  draft,
  onChangeDraft,
  liveStreamLines,
  liveAssistantText,
  rightPanelOpen,
  defaultIde,
  onToggleRightPanel,
  onRefresh,
  onRequestDiscard,
  onRequestDelete,
  onResolveApproval,
  onRefreshModels,
}: TaskWorkspaceProps) {
  const { task, runs, approvals, snapshots, events, queuedSupplements = [] } = detail;

  const [selectedExecutor, setSelectedExecutor] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [selectedEffort, setSelectedEffort] = useState<string>(task.reasoningEffort ?? "");
  const [appendMode, setAppendMode] = useState<"interrupt" | "queue">("queue");
  const [readOnlyFollowUp, setReadOnlyFollowUp] = useState(false);
  const [sending, setSending] = useState(false);
  const [handingOff, setHandingOff] = useState(false);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [rejectReasonByApproval, setRejectReasonByApproval] = useState<Record<string, string>>({});
  const [optimisticMsg, setOptimisticMsg] = useState<{ text: string; badge: string } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [optimisticMsg, runs.length, events.length]);
  const [showProcess, setShowProcess] = useState(false);
  const [showMiniTerminal, setShowMiniTerminal] = useState(false);
  const [termCmd, setTermCmd] = useState("");
  const [termLines, setTermLines] = useState<string[]>([]);
  const [notice, setNotice] = useState<{ tone: "sage" | "amber" | "rose"; text: string } | null>(null);
  const [merging, setMerging] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyLog, setVerifyLog] = useState<string | null>(null);

  const latestSnapshot = snapshots[0] ?? null;
  const pendingApprovals = approvals.filter((a) => a.status === "pending");
  const isWaitingApproval = task.status === "needs_input" || pendingApprovals.length > 0;
  const isRunning = task.status === "running" || task.status === "needs_input";
  const isActivelyRunning = task.status === "running" && pendingApprovals.length === 0;
  const isClosed = task.status === "archived" || task.status === "cancelled";

  const collaborators = useMemo(() => {
    const ordered: string[] = [];
    for (const r of runs.slice().reverse()) {
      const name = friendlyExecutorName(r.executorId);
      if (ordered[ordered.length - 1] !== name) ordered.push(name);
    }
    return ordered.length > 0 ? ordered.join(" → ") : friendlyExecutorName(project?.defaultExecutorId);
  }, [runs, project?.defaultExecutorId]);

  const latestRun = runs[0] ?? null;
  const activeExecutorId =
    selectedExecutor || detectExecutorDirective(draft) || latestRun?.executorId || project?.defaultExecutorId || "agy-acp";

  const handoffAlternatives = useMemo(
    () =>
      pickHandoffCandidates({
        currentExecutorId: latestRun?.executorId ?? null,
        permLevel: task.permLevel,
        executors,
      }),
    [latestRun?.executorId, task.permLevel, executors]
  );

  // Build natural chronological dialogue turns from task goal + supplemented instructions + runs
  const threadItems = useMemo<ThreadItem[]>(() => {
    const items: ThreadItem[] = [
      {
        id: `goal_${task.id}`,
        role: "user",
        text: task.goal,
        createdAt: task.createdAt,
      },
    ];

    const seenSupplementTexts = new Set<string>();
    for (const ev of events) {
      if (ev.eventType === "task_supplemented") {
        const msg = String(ev.payload.text ?? "");
        if (msg) {
          seenSupplementTexts.add(`${ev.createdAt.slice(0, 18)}_${msg}`);
          items.push({
            id: `ev_${ev.seq}`,
            role: "user",
            text: msg,
            badge: ev.payload.queued ? "排队补充" : "追加补充",
            createdAt: ev.createdAt,
          });
        }
      } else if (ev.eventType === "route_decision" && ev.payload?.action === "task_appended") {
        // Legacy fallback: skip if already recorded by task_supplemented in the same second
        const msg = String(ev.payload.text ?? "");
        const dedupeKey = `${ev.createdAt.slice(0, 18)}_${msg}`;
        if (msg && !seenSupplementTexts.has(dedupeKey)) {
          items.push({
            id: `ev_${ev.seq}`,
            role: "user",
            text: msg,
            badge: "追加补充",
            createdAt: ev.createdAt,
          });
        }
      }
    }

    for (const r of runs.slice().reverse()) {
      const isActiveRun = !r.endedAt && r.id === task.activeRunId;
      const text = r.resultSummary || (isActiveRun ? liveAssistantText || "正在处理你的请求…" : "");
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
  }, [task, events, runs, liveAssistantText]);

  const processSummaries = useMemo(() => {
    return events
      .map((ev) => ({
        seq: ev.seq,
        time: ev.createdAt.slice(11, 19),
        label: friendlyEventSummary(ev.eventType, ev.payload),
      }))
      .filter((x): x is { seq: number; time: string; label: string } => Boolean(x.label));
  }, [events]);

  const handleSendSupplement = async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || isClosed) return;
    const effectiveMode = isRunning ? appendMode : "interrupt";
    // Optimistically clear draft and append bubble into the thread immediately
    onChangeDraft("");
    setOptimisticMsg({
      text: trimmed,
      badge: effectiveMode === "queue" ? "排队补充" : "追加补充",
    });
    setSending(true);
    setNotice(null);
    try {
      const out = await client.appendTask(task.id, {
        text: trimmed,
        mode: effectiveMode,
        executorId: selectedExecutor || undefined,
        modelId: selectedModel || undefined,
        reasoningEffort: selectedEffort || undefined,
        permLevelOverride: readOnlyFollowUp ? "read_only" : undefined,
        addAsConstraint: readOnlyFollowUp,
      });
      if (out.queued) {
        setNotice({ tone: "sage", text: "已排入下一轮，当前步骤完成后会自动按你的补充继续推进。" });
      } else if ((out.supersededQueuedCount ?? 0) > 0) {
        setNotice({
          tone: "amber",
          text: `已立即插话补充，并替换了之前排队的 ${out.supersededQueuedCount} 条待执行项。`,
        });
      }
      await onRefresh();
    } catch (err: any) {
      onChangeDraft(trimmed);
      setNotice({ tone: "rose", text: err?.message ?? String(err) });
    } finally {
      setOptimisticMsg(null);
      setSending(false);
    }
  };

  const handleVerify = async () => {
    setVerifying(true);
    setNotice(null);
    try {
      const res = await client.verifyTask(task.id);
      const truncNote = res.truncated ? "\n（完整输出已保存在校验日志产物中）" : "";
      setVerifyLog(`$ ${res.command}\n${res.output || `(退出码 ${res.exitCode})`}${truncNote}`);
      if (res.changedDuringVerify) {
        setNotice({
          tone: "amber",
          text: `校验执行期间工作区文件发生变化（${res.command}），结果已标记为未验证，请重新校验。`,
        });
      } else {
        setNotice({
          tone: res.verificationStatus === "verified_pass" ? "sage" : "rose",
          text: friendlyVerificationLabel(res.verificationStatus, res.snapshot?.verificationEvidence),
        });
      }
      await onRefresh();
    } catch (err: any) {
      setNotice({ tone: "amber", text: err?.message ?? String(err) });
    } finally {
      setVerifying(false);
    }
  };

  const handleComplete = async () => {
    setMerging(true);
    setNotice(null);
    try {
      await client.completeTask(task.id);
      setNotice({ tone: "sage", text: "已将该任务标记为已完成并归档。" });
      onToggleRightPanel(false);
      await onRefresh();
    } catch (err: any) {
      setNotice({ tone: "rose", text: err?.message ?? String(err) });
    } finally {
      setMerging(false);
    }
  };

  const handleQuickApply = async () => {
    setMerging(true);
    setNotice(null);
    try {
      let snap = latestSnapshot;
      if (!snap) {
        const captured = await client.captureSnapshot(task.id);
        snap = captured.snapshot;
      }
      await client.applySnapshot(task.id, snap.id);
      setNotice({ tone: "sage", text: "已将改动应用到本地工作区（未自动 commit），你可以在 IDE 中继续微调或提交。" });
      onToggleRightPanel(false);
      await onRefresh();
    } catch (err: any) {
      const reason = err?.payload?.applyResult?.reason as string | undefined;
      if (reason === "candidate_changed_since_review") {
        await client.captureSnapshot(task.id).catch(() => undefined);
        onToggleRightPanel(true);
      }
      setNotice({
        tone: "amber",
        text: friendlyMergeAdvice(reason, err?.payload?.applyResult?.detail ?? err?.message),
      });
      await onRefresh();
    } finally {
      setMerging(false);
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

  const handleHandoffToExecutor = async (targetExecutorId: string, forceFreshSession: boolean) => {
    setHandingOff(true);
    setNotice(null);
    try {
      await client.handoffTask(task.id, {
        executorId: targetExecutorId,
        forceFreshSession,
      });
      setNotice({
        tone: "sage",
        text: `已基于独立任务档案与实时改动交接给 ${friendlyExecutorName(targetExecutorId)} 继续推进。`,
      });
      await onRefresh();
    } catch (err: any) {
      setNotice({ tone: "rose", text: err?.message ?? String(err) });
    } finally {
      setHandingOff(false);
    }
  };

  const handleChangeApprovalPolicy = async (nextPolicy: ApprovalPolicy) => {
    setNotice(null);
    try {
      await client.updateTaskPolicy(task.id, nextPolicy);
      setNotice({
        tone: nextPolicy === "full_auto" ? "amber" : "sage",
        text: `已将本任务权限审批方式切换为「${friendlyApprovalPolicyLabel(nextPolicy)}」，对后续工具调用立即生效。`,
      });
      await onRefresh();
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

  const changedCount = latestSnapshot?.changedFiles.length ?? 0;
  const hasFileChanges = changedCount > 0;
  const hasWorkspacePanel = Boolean(task.worktreePath) || hasFileChanges;

  return (
    <>
      <div className="canvas-top-strip">
        <div className="canvas-top-actions">
          {hasWorkspacePanel && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => onToggleRightPanel(!rightPanelOpen)}
            >
              <FileDiff size={14} aria-hidden="true" />
              <span>{rightPanelOpen ? "收起改动" : hasFileChanges ? `查看改动 (${changedCount})` : "查看改动"}</span>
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
                    <span>暂停子代理</span>
                  </button>
                ) : (
                  !isClosed && (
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
                      <span>继续执行</span>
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

                {!isRunning && !isClosed && (
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    disabled={merging}
                    onClick={() => {
                      setMenuOpen(false);
                      void handleComplete();
                    }}
                  >
                    <CheckCircle2 size={14} aria-hidden="true" />
                    <span>标为已完成</span>
                  </button>
                )}

                {!isRunning && (
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    disabled={verifying}
                    onClick={() => {
                      setMenuOpen(false);
                      void handleVerify();
                    }}
                  >
                    <FlaskConical size={14} aria-hidden="true" />
                    <span>{verifying ? "校验中…" : "运行项目校验"}</span>
                  </button>
                )}

                {task.worktreePath && !isRunning && (
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    disabled={merging}
                    onClick={() => {
                      setMenuOpen(false);
                      void handleQuickMerge();
                    }}
                  >
                    <Check size={14} aria-hidden="true" />
                    <span>合并提交到 {task.targetBranch ?? "目标分支"}</span>
                  </button>
                )}

                {task.worktreePath && !isRunning && (
                  <button
                    type="button"
                    className="menu-item danger"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onRequestDiscard();
                    }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>放弃本次改动</span>
                  </button>
                )}

                {!isRunning && (
                  <button
                    type="button"
                    className="menu-item danger"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onRequestDelete();
                    }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>删除此任务</span>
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
              {latestRun?.modelId && (
                <>
                  <span className="meta-sep">·</span>
                  <span>
                    {latestRun.modelId}
                    {latestRun.reasoningEffort ? ` (${friendlyEffortLabel(latestRun.reasoningEffort).split(" ")[0]})` : ""}
                  </span>
                </>
              )}
              <span className="meta-sep">·</span>
              <span className={`pill ${statusTone(task.status)}`}>{friendlyStatusLabel(task.status)}</span>
              {task.permLevel === "read_only" ? (
                <span className="pill amber">只读分析</span>
              ) : (
                <select
                  aria-label="本任务审批方式"
                  className="agent-select"
                  style={{
                    fontSize: "11.5px",
                    padding: "2px 6px",
                    color:
                      approvalPolicyTone(task.approvalPolicy) === "rose"
                        ? "var(--rose)"
                        : approvalPolicyTone(task.approvalPolicy) === "amber"
                          ? "var(--amber)"
                          : undefined,
                  }}
                  disabled={isClosed}
                  value={task.approvalPolicy}
                  onChange={(e) => void handleChangeApprovalPolicy(e.target.value as ApprovalPolicy)}
                >
                  {APPROVAL_POLICY_OPTIONS.map((opt) => {
                    const disabled = opt.requiresGitIsolation && !project?.isGitRepo;
                    return (
                      <option key={opt.value} value={opt.value} disabled={disabled}>
                        审批：{opt.shortLabel}
                        {disabled ? "（仅 Git）" : ""}
                      </option>
                    );
                  })}
                </select>
              )}
            </div>

            {task.constraints.length > 0 && (
              <div className="constraints-strip" style={{ marginBlockStart: 4 }}>
                {task.constraints.map((c, idx) => (
                  <span key={`${idx}_${c}`} className="pill amber">
                    约束：{c}
                  </span>
                ))}
              </div>
            )}
          </header>

          {/* M2 T05: One-Click Handoff / Recovery Bar on Rate Limit or Failure */}
          {!isRunning && (task.status === "rate_limited" || task.status === "failed") && (
            <section
              className={`delivery-bar ${task.status === "rate_limited" ? "amber" : "rose"}`}
              aria-label="异常接管与跨执行器交接"
            >
              <div className="delivery-bar-text" style={{ flexDirection: "column", alignItems: "flex-start", gap: 3 }}>
                <span style={{ fontWeight: 600 }}>
                  {task.status === "rate_limited"
                    ? `${friendlyExecutorName(latestRun?.executorId)} 触发限流冷却，已安全停止并保留全部改动`
                    : `${friendlyExecutorName(latestRun?.executorId)} 上一轮执行失败，已保留现场与工作区`}
                </span>
                {latestRun?.errorMessage && (
                  <span style={{ fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                    原因：{latestRun.errorMessage.slice(0, 180)}
                  </span>
                )}
              </div>
              <div className="delivery-bar-actions" style={{ flexWrap: "wrap" }}>
                {handoffAlternatives.slice(0, 2).map((alt, idx) => (
                  <button
                    key={alt.executorId}
                    type="button"
                    className={`btn ${idx === 0 ? "btn-primary" : ""}`}
                    disabled={handingOff}
                    onClick={() => void handleHandoffToExecutor(alt.executorId, true)}
                  >
                    <ArrowLeftRight size={13} aria-hidden="true" />
                    <span>{handingOff ? "交接中…" : `一键切到 ${friendlyExecutorName(alt.executorId)} 继续`}</span>
                  </button>
                ))}
                {latestRun?.executorId && (
                  <button
                    type="button"
                    className="btn"
                    disabled={handingOff}
                    onClick={() => void handleHandoffToExecutor(latestRun.executorId, false)}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>原助理重试</span>
                  </button>
                )}
              </div>
            </section>
          )}

          {/* Calm Delivery Summary Bar when actual file changes exist */}
          {task.status === "ready_for_review" && hasFileChanges && (
            <section className="delivery-bar" aria-label="交付验收摘要">
              <div className="delivery-bar-text" style={{ flexWrap: "wrap" }}>
                <Check size={16} style={{ color: "var(--sage)", flexShrink: 0 }} aria-hidden="true" />
                <span>改动了 {changedCount} 个文件</span>
                <span
                  className={`pill ${
                    latestSnapshot?.verificationStatus === "verified_pass"
                      ? "sage"
                      : latestSnapshot?.verificationStatus === "failed"
                        ? "rose"
                        : ""
                  }`}
                >
                  {friendlyVerificationLabel(
                    latestSnapshot?.verificationStatus ?? "unverified",
                    latestSnapshot?.verificationEvidence,
                    latestSnapshot?.executorSelfReport
                  )}
                </span>
              </div>
              <div className="delivery-bar-actions" style={{ flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={verifying}
                  onClick={() => void handleVerify()}
                >
                  <FlaskConical size={13} aria-hidden="true" />
                  <span>{verifying ? "校验中…" : "运行校验"}</span>
                </button>
                <button type="button" className="btn" onClick={() => onToggleRightPanel(true)}>
                  查看改动
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={merging}
                  title="将改动直接应用到本地工作区，不自动生成 Git Commit"
                  onClick={() => void handleQuickApply()}
                >
                  {merging ? "应用中…" : "应用改动（不提交）"}
                </button>
              </div>
            </section>
          )}

          {/* Zero-file-diff completion bar (read-only tasks OR writable tasks that produced no code edits) */}
          {task.status === "ready_for_review" && !hasFileChanges && (
            <section className="delivery-bar neutral" aria-label="无代码改动收尾">
              <div className="delivery-bar-text">
                <CheckCircle2 size={16} style={{ color: "var(--sage)", flexShrink: 0 }} aria-hidden="true" />
                <span>本轮未产生代码文件改动，确认结果无误后可直接归档，或继续补充指令</span>
              </div>
              <div className="delivery-bar-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={merging}
                  onClick={() => void handleComplete()}
                >
                  标为已完成
                </button>
              </div>
            </section>
          )}

          {verifyLog && (
            <details open={latestSnapshot?.verificationStatus === "failed"} className="process-drawer-box">
              <summary style={{ cursor: "pointer", fontSize: "12.5px", color: "var(--ink-secondary)", fontWeight: 500 }}>
                校验执行输出
              </summary>
              <pre className="terminal-mini">{verifyLog}</pre>
            </details>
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

          {/* Natural Conversational Thread with Markdown Rendering */}
          <section className="dialogue-stream" aria-label="子代理对话流">
            {threadItems.map((item) =>
              item.role === "user" ? (
                <div key={item.id} className="msg-user-wrap">
                  <div className="msg-user-bubble">
                    {item.badge && (
                      <div style={{ fontSize: "11px", color: "var(--ink-muted)", marginBlockEnd: 3 }}>
                        {item.badge}
                      </div>
                    )}
                    {item.text}
                  </div>
                </div>
              ) : (
                <div key={item.id} className="msg-assistant-block">
                  {item.actor && (
                    <div className="msg-assistant-actor">
                      <span className="pill">{item.actor}</span>
                    </div>
                  )}
                  <MarkdownContent content={item.text} />
                  {item.error && (
                    <div className="delivery-bar rose" style={{ padding: "10px 14px", fontSize: "13px" }}>
                      {item.error}
                    </div>
                  )}
                </div>
              )
            )}

            {/* Optimistic bubble right after send while backend hands off / queues */}
            {optimisticMsg && (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div className="msg-user-wrap">
                  <div className="msg-user-bubble">
                    <div style={{ fontSize: "11px", color: "var(--ink-muted)", marginBlockEnd: 3 }}>
                      {optimisticMsg.badge}
                    </div>
                    {optimisticMsg.text}
                  </div>
                </div>
                <div className="thinking-row" role="status" aria-live="polite">
                  <span className="thinking-dot" aria-hidden="true" />
                  <span>正在传达给子代理…</span>
                </div>
              </div>
            )}

            {/* Queued Supplements waiting for current run to finish */}
            {queuedSupplements.length > 0 && (
              <div className="delivery-bar neutral" style={{ flexDirection: "column", alignItems: "flex-start", gap: 6 }}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                  <Clock size={13} aria-hidden="true" />
                  <span>待执行补充（本轮完成后将自动继续）</span>
                </div>
                {queuedSupplements.map((q) => (
                  <div key={q.id} style={{ fontSize: "13.5px", color: "var(--ink-primary)" }}>
                    · {q.text}
                  </div>
                ))}
              </div>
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
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <input
                    type="text"
                    className="field-input"
                    style={{ fontSize: "12.5px" }}
                    placeholder="可选：拒绝时填写修正意见（例如：别跑全量测试，只跑单元测试）"
                    value={rejectReasonByApproval[apr.id] ?? ""}
                    onChange={(e) =>
                      setRejectReasonByApproval((prev) => ({ ...prev, [apr.id]: e.target.value }))
                    }
                  />
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={resolvingApprovalId === apr.id}
                      onClick={async () => {
                        setResolvingApprovalId(apr.id);
                        try {
                          await onResolveApproval(apr.id, apr.runId, "allow_once");
                        } finally {
                          setResolvingApprovalId(null);
                        }
                      }}
                    >
                      允许这次
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={resolvingApprovalId === apr.id}
                      title="仅在当前任务内自动放行同类安全操作，换任务或重启后自动失效"
                      onClick={async () => {
                        setResolvingApprovalId(apr.id);
                        try {
                          await onResolveApproval(apr.id, apr.runId, "allow_for_task");
                        } finally {
                          setResolvingApprovalId(null);
                        }
                      }}
                    >
                      本任务放行同类
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={resolvingApprovalId === apr.id}
                      onClick={async () => {
                        setResolvingApprovalId(apr.id);
                        try {
                          const reason = rejectReasonByApproval[apr.id]?.trim() || undefined;
                          await onResolveApproval(apr.id, apr.runId, "reject_once", reason);
                        } finally {
                          setResolvingApprovalId(null);
                        }
                      }}
                    >
                      拒绝这次
                    </button>
                  </div>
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
                  {isWaitingApproval
                    ? "当前步骤在等你确认 · 查看执行记录"
                    : isActivelyRunning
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
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
            <div ref={bottomRef} />
          </section>
        </div>
      </div>

      {/* Subagent-Level Append / Supplement Composer */}
      <footer className="composer-dock">
        <div className="composer-box">
          {isRunning && appendMode === "interrupt" && queuedSupplements.length > 0 && (
            <div className="composer-context-bar" style={{ background: "var(--amber-bg)", borderColor: "var(--amber-border)", color: "var(--amber)" }}>
              <span>
                注意：当前有 {queuedSupplements.length} 条已排队补充，使用「立即插话」将暂停当前步骤并替换旧排队项；改选「排入下一轮」可保留队列。
              </span>
            </div>
          )}
          <div className="composer-row">
            <label htmlFor="task-composer-input" className="visually-hidden">
              向当前子代理追加或补充说明
            </label>
            <textarea
              id="task-composer-input"
              className="composer-input"
              rows={1}
              disabled={isClosed}
              placeholder={
                isClosed
                  ? "该任务已归档或已取消；如需基于最新代码继续演进，请在「超级助理」中发起新任务"
                  : isRunning
                    ? appendMode === "queue"
                      ? "排入下一轮补充说明（本轮完成后自动执行，不打断当前进度）…"
                      : "立即插话补充约束或纠偏（会暂停当前步并替换旧排队项）…"
                    : "向当前子代理追加新要求、补充约束或切换助理继续…"
              }
              value={draft}
              onChange={(e) => onChangeDraft(e.target.value)}
              onKeyDown={(e) => {
                // U07: Never submit while IME composition is active
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendSupplement();
                }
              }}
            />
          </div>

          <div className="composer-subbar">
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              {isRunning && (
                <div className="scope-segment" role="tablist" aria-label="补充生效方式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={appendMode === "queue"}
                    className={`scope-segment-btn ${appendMode === "queue" ? "active" : ""}`}
                    style={{ padding: "2px 9px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: 4 }}
                    onClick={() => setAppendMode("queue")}
                  >
                    <Clock size={11} aria-hidden="true" />
                    <span>排入下一轮</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={appendMode === "interrupt"}
                    className={`scope-segment-btn ${appendMode === "interrupt" ? "active" : ""}`}
                    style={{ padding: "2px 9px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: 4 }}
                    onClick={() => setAppendMode("interrupt")}
                  >
                    <Zap size={11} aria-hidden="true" />
                    <span>立即插话</span>
                  </button>
                </div>
              )}

              <button
                type="button"
                className={`chip-toggle ${readOnlyFollowUp ? "active" : ""}`}
                aria-pressed={readOnlyFollowUp}
                onClick={() => setReadOnlyFollowUp((v) => !v)}
              >
                <ShieldCheck size={12} aria-hidden="true" />
                <span>仅分析不改代码</span>
              </button>
            </div>

            <div className="composer-tools">
              <ModelPickerPopover
                executors={executors}
                executorId={activeExecutorId}
                modelId={selectedModel || latestRun?.modelId || ""}
                reasoningEffort={selectedEffort}
                onChange={({ executorId: ex, modelId: m, reasoningEffort: ef }) => {
                  setSelectedExecutor(ex);
                  setSelectedModel(m);
                  setSelectedEffort(ef);
                }}
                onRefreshModels={onRefreshModels}
              />
              <button
                type="button"
                className="send-circle-btn"
                aria-label="发送补充"
                disabled={isClosed || sending || !draft.trim()}
                onClick={() => void handleSendSupplement()}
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
