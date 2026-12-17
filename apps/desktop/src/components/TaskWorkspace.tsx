import {BasePicker} from "./BasePicker.tsx";
import {FileStrip,useFiles} from "./Attachments.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  approvalForDelivery,
  detectExecutorDirective,
  pickHandoffCandidates,
  type ApprovalPolicy,
  type ExecutorConfig,
  type HandoffPreview,
  type PermissionDecision,
  type Project,
} from "@personal-agent/shared";
import {
  AlertTriangle,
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
  Terminal,
  Trash2,
  X,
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
  onOpenTask:(id:string)=>void;
  onFollow:(text:string,note:string)=>Promise<void>;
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
  onFollow,onOpenTask,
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
  const {
    task,
    runs,
    approvals,
    snapshots,
    events,
    queuedSupplements = [],
    recoveryInfo,
    taskAllowPatterns = [],
    snapshotStale = false,
  } = detail;

  const [selectedExecutor, setSelectedExecutor] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [selectedEffort, setSelectedEffort] = useState<string>(task.reasoningEffort ?? "");
  const [reviewing,setReviewing]=useState(false);
  const [appendMode, setAppendMode] = useState<"interrupt" | "queue">("queue");
  const [sending, setSending] = useState(false);
  const [handingOff, setHandingOff] = useState(false);
  const [recheckingStop, setRecheckingStop] = useState(false);
  const [omitSummary,setOmitSummary]=useState(false);
  const [handoffPreviewOpen, setHandoffPreviewOpen] = useState(false);
  const [handoffPreview, setHandoffPreview] = useState<HandoffPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [pendingFullAutoConfirm, setPendingFullAutoConfirm] = useState(false);
  const [pendingPolicyPauseConfirm, setPendingPolicyPauseConfirm] = useState<ApprovalPolicy | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const handoffKeyRef = useRef<{ sig: string; key: string } | null>(null);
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
  const [stopping, setStopping] = useState(false);
  const [merging, setMerging] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyLog, setVerifyLog] = useState<string | null>(null);

  const latestSnapshot = snapshots[0] ?? null;
  const [answeringIdle, setAnsweringIdle] = useState(false);
  async function answerIdle(decision: "continue" | "pause") {
    if (!detail.idlePrompt || answeringIdle) return;
    setAnsweringIdle(true);
    try {
      const { accepted } = await client.resolveIdlePrompt(task.id, detail.idlePrompt, decision);
      if (!accepted) setNotice({ tone: "amber", text: "任务状态已更新，这次选择未生效。" });
      await onRefresh();
    } catch (error) {
      setNotice({ tone: "rose", text: String(error) });
    } finally {
      setAnsweringIdle(false);
    }
  }

  const displayPolicy = approvalForDelivery(task.approvalPolicy, !!task.directRoot);
  const approvalReasons = new Map(events.filter(e => e.eventType === "approval_requested" && e.payload.reason)
    .map(e => [String(e.payload.approvalId), String(e.payload.reason)]));
  const pendingApprovals = approvals.filter((a) => a.status === "pending");
  const isStopUnconfirmed = recoveryInfo?.kind === "stop_unconfirmed";
  const isWaitingApproval = (task.status === "needs_input" && !detail.idlePrompt) || pendingApprovals.length > 0;
  const isRunning = task.progress?.verification==="验证中" || task.status === "running" || task.status === "needs_input";
  const isActivelyRunning = task.status === "running" && pendingApprovals.length === 0;
  const isClosed = task.status === "archived" || task.status === "cancelled";
  const dispatchBlocked = isClosed || isStopUnconfirmed;

  const initialRoute = (detail.initialRouteDecision ?? events.find(event =>
    event.eventType === "route_decision" && event.payload.action === "task_created"
  ))?.payload;
  const initialExecutor = typeof initialRoute?.executorId === "string" ? initialRoute.executorId : undefined;
  const collaborators = useMemo(() => {
    const ordered: string[] = [];
    for (const r of runs.slice().reverse()) {
      const name = friendlyExecutorName(r.executorId);
      if (ordered[ordered.length - 1] !== name) ordered.push(name);
    }
    return ordered.length > 0 ? ordered.join(" → ") : friendlyExecutorName(initialExecutor ?? project?.defaultExecutorId);
  }, [runs, initialExecutor, project?.defaultExecutorId]);

  const latestRun = runs[0] ?? null;
  const draftVersion = detail.directChanges?.draftVersion;
  const canClearDrafts = draftVersion && !isRunning && !isStopUnconfirmed && !task.activeRunId &&
    ["paused", "failed", "cancelled", "rate_limited"].includes(task.status);
  const lastBlocked = runs.find(r => r.delivery?.status === "blocked" && r.usage?.totalTokens != null);
  const [report, setReport] = useState<{id:string; text:string} | null>(null);
  const activeExecutorId =
    selectedExecutor || detectExecutorDirective(draft) || latestRun?.executorId || project?.defaultExecutorId || "agy-acp";

  // M2-P02 + WP-06 (E3): Always read the latest `rate_limited` event's actual blocked executorId first
  // so a preflight cooldown on a newly requested executor (e.g. Codex) is never misattributed to an older run (e.g. AGY).
  const latestRateLimitEvent = useMemo(
    () =>
      [...events]
        .reverse()
        .find((e) => e.eventType === "task_state_changed" && e.payload?.to === "rate_limited") ?? null,
    [events]
  );

  const rateLimitExecutorId = useMemo(() => {
    if (typeof latestRateLimitEvent?.payload?.executorId === "string") {
      return latestRateLimitEvent.payload.executorId;
    }
    return latestRun?.executorId ?? project?.defaultExecutorId ?? null;
  }, [latestRateLimitEvent, latestRun?.executorId, project?.defaultExecutorId]);

  const rateLimitBlockedBeforeStart = useMemo(() => {
    if (runs.length === 0) return true;
    if (!latestRun) return true;
    if (rateLimitExecutorId && rateLimitExecutorId !== latestRun.executorId) return true;
    if (latestRateLimitEvent && Date.parse(latestRateLimitEvent.createdAt) > Date.parse(latestRun.endedAt ?? latestRun.startedAt)) {
      return true;
    }
    return false;
  }, [runs.length, latestRun, rateLimitExecutorId, latestRateLimitEvent]);

  const handoffAlternatives = useMemo(
    () =>
      pickHandoffCandidates({
        currentExecutorId: task.status === "rate_limited" ? rateLimitExecutorId : (latestRun?.executorId ?? null),
        permLevel: task.permLevel,
        executors,
        nowMs,
      }),
    [task.status, rateLimitExecutorId, latestRun?.executorId, task.permLevel, executors, nowMs]
  );

  const rateLimitExecutorCfg = useMemo(
    () => executors.find((e) => e.executorId === rateLimitExecutorId) ?? null,
    [executors, rateLimitExecutorId]
  );

  const cooldownRemainingSec = useMemo(() => {
    if (!rateLimitExecutorCfg?.cooldownUntil) return 0;
    const diff = Date.parse(rateLimitExecutorCfg.cooldownUntil) - nowMs;
    return diff > 0 ? Math.ceil(diff / 1000) : 0;
  }, [rateLimitExecutorCfg?.cooldownUntil, nowMs]);

  useEffect(() => {
    if (task.status !== "rate_limited" && cooldownRemainingSec <= 0) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [task.status, cooldownRemainingSec]);

  const unavailableExecutorReasons = useMemo(() => {
    return executors
      .filter((ex) => ex.executorId !== rateLimitExecutorId)
      .filter((ex) => !handoffAlternatives.some((alt) => alt.executorId === ex.executorId))
      .map((ex) => {
        if (!ex.enabled) return `${friendlyExecutorName(ex.executorId)}（已禁用）`;
        if (ex.capabilities.verifiedLevel === "unverified") {
          return `${friendlyExecutorName(ex.executorId)}（v0.1 未纳入自动接管）`;
        }
        if (task.permLevel === "worktree_write" && !ex.capabilities.worktreeWrite) {
          return `${friendlyExecutorName(ex.executorId)}（仅支持只读）`;
        }
        if (ex.cooldownUntil && Date.parse(ex.cooldownUntil) > nowMs) {
          const sec = Math.ceil((Date.parse(ex.cooldownUntil) - nowMs) / 1000);
          return `${friendlyExecutorName(ex.executorId)}（限流冷却剩 ${sec}s）`;
        }
        if (ex.executorId === "direct-llm") {
          return `${friendlyExecutorName(ex.executorId)}（未配置 API Key）`;
        }
        return `${friendlyExecutorName(ex.executorId)}（暂不可用）`;
      });
  }, [executors, rateLimitExecutorId, handoffAlternatives, task.permLevel, nowMs]);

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
      const activeText = task.directRoot
        ? detail.directChanges?.draftCount
          ? `已保存 ${detail.directChanges.draftCount} 个草稿片段，等待完整交付…`
          : "正在准备交付，等待完整结果…"
        : liveAssistantText || "正在处理你的请求…";
      const text = r.resultSummary || (isActiveRun ? activeText : "");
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
  }, [task, events, runs, liveAssistantText, detail.directChanges?.draftCount]);

  const processSummaries = useMemo(() => {
    return events
      .map((ev) => ({
        seq: ev.seq,
        time: ev.createdAt.slice(11, 19),
        label: friendlyEventSummary(ev.eventType, ev.payload),
      }))
      .filter((x): x is { seq: number; time: string; label: string } => Boolean(x.label));
  }, [events]);

  const uploads=useFiles(task.id,sending);
  const retry=useRef<{body:string;id:string}|null>(null);
  const handleSendSupplement = async () => {
    const trimmed = draft.trim() || (uploads.files.length ? "请分析所附文件并描述主要内容。" : "");
    if (!trimmed || uploads.loading || sending || dispatchBlocked) return;
    const effectiveMode = task.status==="paused"?"queue":isRunning ? appendMode : "interrupt";
    // Optimistically clear draft and append bubble into the thread immediately
    onChangeDraft("");
    setOptimisticMsg({
      text: trimmed,
      badge: effectiveMode === "queue" ? "排队补充" : "追加补充",
    });
    setSending(true);
    setNotice(null);
    try {
      const body = {
        addAsConstraint: false,
        attachments:uploads.files.length?uploads.files:undefined,
        text: trimmed,
        mode: effectiveMode,
        executorId: selectedExecutor || undefined,
        modelId: selectedModel || undefined,
        reasoningEffort: selectedEffort || undefined,
      };
      const fingerprint=JSON.stringify([task.id,body]);
      if(retry.current?.body!==fingerprint) retry.current={body:fingerprint,id:crypto.randomUUID()};
      const out=await client.appendTask(task.id,{...body,supplementId:retry.current.id});
      retry.current=null;
      uploads.reset();
      if (out.progressReply) {
        setNotice({ tone: "sage", text: out.progressReply });
      } else if (out.queued) {
        setNotice({ tone: "sage", text: out.task.status==="paused"?"已排队，恢复任务后执行。":"已排入下一轮，当前步骤完成后会自动按你的补充继续推进。" });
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
          text: task.progress?.verification.includes("失败") ? "存在失败的检查" :
                    task.progress?.verification==="验证中" ? "验证中" : friendlyVerificationLabel(res.verificationStatus, res.snapshot?.verificationEvidence),
        });
      }
      await onRefresh();
    } catch (err: any) {
      setNotice({ tone: "amber", text: err?.message ?? String(err) });
    } finally {
      setVerifying(false);
    }
  };

  const [follow,setFollow]=useState<{note:string;goal:string;round?:string}>();
  function referenceFor(runId?:string) {
    const round=detail.acceptances?.find(a=>a.runId===runId);
    const run=runs.find(r=>r.id===runId)??latestRun;
    return [task.title,run?.id,round?.verification??"历史验收结果未知",round?.files?.join("、"),task.goal,...task.constraints,run?.resultSummary].filter(Boolean).join("\n").slice(0,6000);
  }
  const [busy,setBusy]=useState(false);
  const perform=async(operation:()=>Promise<unknown>)=>{
    if(busy)return;
    setBusy(true);
    try{await operation();await onRefresh();setNotice({tone:"sage",text:"任务状态已更新。"});}
    catch(err){setNotice({tone:"rose",text:String(err)});}
    finally{setBusy(false);}
  };
  const accept=()=>latestRun && perform(()=>client.changeTask(task.id,"accept-round",{runId:latestRun.id}));
  const handleComplete = async () => {
    if(!window.confirm("归档将关闭补充入口。历史记录和原目录中的文件会保留，空闲且无改动的隔离目录可能被清理。"))return;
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
      if (latestSnapshot?.verificationStatus === "failed" &&
          !window.confirm("最近一次校验失败。仍要应用到本地工作区吗？")) return;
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
      if (latestSnapshot?.verificationStatus === "failed" &&
          !window.confirm("最近一次校验失败。仍要合并到目标分支吗？")) return;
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
    if (handingOff || isStopUnconfirmed) return;
    setHandingOff(true);
    setNotice(null);
    // M2-03: Reuse the same idempotencyKey across retries for the same handoff intent; clear on success
    const preview=handoffPreviewOpen?handoffPreview:null;
    const sig = JSON.stringify([task.id,targetExecutorId,forceFreshSession,preview?.previewRunId,omitSummary]);
    if (!handoffKeyRef.current || handoffKeyRef.current.sig !== sig) {
      handoffKeyRef.current = { sig, key: `handoff_${task.id}_${targetExecutorId}_${Date.now()}` };
    }
    const idempotencyKey = handoffKeyRef.current.key;
    try {
      await client.handoffTask(task.id, {
        previewRunId:preview?.previewRunId,
        omitPreviousSummary:!!preview && omitSummary,
        idempotencyKey,
        executorId: targetExecutorId,
        forceFreshSession,
      });
      handoffKeyRef.current = null;
      setHandoffPreviewOpen(false);
      setHandoffPreview(null);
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

  const handleToggleHandoffPreview = async (targetExecutorId?: string) => {
    if (handoffPreviewOpen) {
      setHandoffPreviewOpen(false);
      return;
    }
    setHandoffPreviewOpen(true);
    setLoadingPreview(true);
    try {
      const res = await client.getHandoffPreview(task.id, targetExecutorId);
      setOmitSummary(false);
      setHandoffPreview(res.preview);
    } catch (err: any) {
      setNotice({ tone: "rose", text: `加载交接摘要失败：${err?.message ?? String(err)}` });
      setHandoffPreviewOpen(false);
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleRecheckStop = async (forceManualConfirm = false) => {
    setRecheckingStop(true);
    setNotice(null);
    try {
      const res = await client.recheckTaskStop(task.id, forceManualConfirm ? { forceManualConfirm: true } : undefined);
      if (res.confirmed) {
        setNotice({
          tone: "sage",
          text: forceManualConfirm
            ? "已按你的人工确认释放写锁，现在可以继续执行。"
            : "已确认上轮进程退出，工作区写锁已释放，现在可以安全继续执行。",
        });
      } else if (res.reason === "pid_unknown") {
        setNotice({
          tone: "amber",
          text: "上轮中断时未记录子进程 PID，无法自动探活确认；请核对本机无残留进程后点击「手动确认解锁」。",
        });
      } else {
        setNotice({
          tone: "amber",
          text: `上轮进程（PID ${res.pid ?? "未知"}）仍在运行，暂不能重复派发；请稍后再点「重新检查」。`,
        });
      }
      await onRefresh();
    } catch (err: any) {
      setNotice({ tone: "rose", text: err?.message ?? String(err) });
    } finally {
      setRecheckingStop(false);
    }
  };

  const applyApprovalPolicy = async (
    nextPolicy: ApprovalPolicy,
    applyMode: "auto" | "pause_and_apply" = "auto"
  ) => {
    setNotice(null);
    try {
      const res = await client.updateTaskPolicy(task.id, nextPolicy, applyMode);
      const label = friendlyApprovalPolicyLabel(res.task.approvalPolicy);
      const text = res.pausedForPolicyChange
        ? `已暂停当前轮次并确认进程停止，本任务审批方式已切换为「${label}」，点击继续后按新策略启动。`
        : res.effectiveImmediately
          ? `已将本任务权限审批方式切换为「${label}」，对后续工具调用生效。`
          : `已将本任务权限审批方式切换为「${label}」，将在下一轮运行时生效。`;
      setNotice({
        tone: nextPolicy === "full_auto" ? "amber" : "sage",
        text,
      });
      await onRefresh();
    } catch (err: any) {
      if (err?.status === 409 && err?.payload?.code === "POLICY_REQUIRES_PAUSE") {
        setPendingPolicyPauseConfirm(nextPolicy);
        return;
      }
      setNotice({ tone: "rose", text: err?.message ?? String(err) });
    }
  };

  const handleChangeApprovalPolicy = async (nextPolicy: ApprovalPolicy) => {
    // M2-P04: Require explicit confirmation before escalating to full_auto
    if (nextPolicy === "full_auto" && task.approvalPolicy !== "full_auto") {
      setPendingFullAutoConfirm(true);
      return;
    }
    await applyApprovalPolicy(nextPolicy);
  };

  const handleRevokeAllowPattern = async (pattern?: string) => {
    try {
      await client.revokeTaskAllowPatterns(task.id, pattern);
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
        {latestRun?.delivery?.artifactId && (
          <button
            className="btn btn-ghost"
            onClick={async () => {
              const id = latestRun.delivery!.artifactId!;
              try {
                setReport({ id, text: (await client.getArtifactContent(id)).content });
              } catch {
                setReport({ id, text: "报告不可用，请查看任务回答。" });
              }
            }}
          >
            查看原始报告
          </button>
        )}
        {report && report.id === latestRun?.delivery?.artifactId && (
          <dialog open style={{ zIndex: 10, maxWidth: "80%", maxHeight: "70vh", overflow: "auto" }}>
            <button className="btn" onClick={() => setReport(null)}>
              关闭报告
            </button>
            <pre style={{ whiteSpace: "pre-wrap" }}>{report.text}</pre>
          </dialog>
        )}
        <div className="canvas-top-actions">
          {(isRunning || ["paused", "queued", "rate_limited"].includes(task.status)) && (
            <button type="button" className="btn" disabled={stopping || isStopUnconfirmed}
              onClick={async () => {
                if (!window.confirm("终止当前任务？待审批请求将失效，排队的补充将取消。保留已有文件和记录。")) return;
                setStopping(true);
                try {
                  const result = await client.cancelTask(task.id);
                  setNotice(result.task.activeRunId
                    ? { tone: "amber", text: "尚未确认进程退出，请重新检查停止状态。" }
                    : { tone: "sage", text: "任务已终止，文件和记录已保留。" });
                } catch (err) {
                  setNotice({ tone: "rose", text: String(err) });
                } finally {
                  setStopping(false);
                  await onRefresh();
                }
              }}>{stopping ? "终止中…" : "终止任务"}</button>
          )}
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
                    <span>{task.progress?.verification === "验证中" ? "暂停校验" : "暂停子代理"}</span>
                  </button>
                ) : (
                  !dispatchBlocked && (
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

                {(task.worktreePath || task.directRoot) && (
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

                {!isRunning && !dispatchBlocked && (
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
                    <span>归档并关闭补充入口</span>
                  </button>
                )}

                {!isRunning && !isStopUnconfirmed && (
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

                {task.worktreePath && !isRunning && !isStopUnconfirmed && (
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

                {task.worktreePath && !isRunning && !isStopUnconfirmed && (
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

                {!isRunning && !isStopUnconfirmed && (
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
            <FileStrip files={detail.attachments}/>
            <div className="doc-title-row">
              <h1 className="doc-title">{task.title}</h1>
              {task.progress && (
                <div className="task-progress">
                  {task.status === "paused" &&
                    !task.activeRunId &&
                    detail.unknownReceipts?.map((item) => (
                      <div key={item.id}>
                        请核对「{item.text}」是否已送达
                        {[false, true].map((requeue) => (
                          <button
                            className="btn"
                            key={String(requeue)}
                            onClick={async () => {
                              try {
                                await client.reconcile(task.id, item.id, requeue);
                                await onRefresh();
                              } catch (err) {
                                setNotice({ tone: "rose", text: String(err) });
                              }
                            }}
                          >
                            {requeue ? "未送达，重新排队" : "已送达，不重发"}
                          </button>
                        ))}
                      </div>
                    ))}
                  <div>
                    需求 v{task.progress.requirements} · {task.progress.summary}
                  </div>
                  {!(["archived", "cancelled"].includes(task.status)) && (
                    <div>
                      <button
                        className="btn btn-ghost"
                        type="button"
                        aria-pressed={!!task.progress.shadow}
                        onClick={async () => {
                          try {
                            await client.switchShadow(task.id, !task.progress?.shadow);
                            await onRefresh();
                          } catch (err) {
                            setNotice({ tone: "rose", text: String(err) });
                          }
                        }}
                      >
                        {task.progress.shadow ? "关闭影子监督" : "开启影子监督"}
                      </button>
                      <span>将任务要求和异常进度摘要交给主脑，仅记录建议。每轮最多 3 次，每任务最多 6 次。</span>
                      {task.progress.shadow && (
                        <div>已调用 {task.progress.shadow.calls} 次 · {task.progress.shadow.summary ?? "暂无有效建议"}</div>
                      )}
                    </div>
                  )}
                  {["paused", "ready_for_review", "failed"].includes(task.status) && !task.activeRunId && (
                    <button
                      className="btn btn-ghost"
                      type="button"
                      onClick={async () => {
                        try {
                          await client.switchKernel(task.id, !task.progress?.kernel);
                          await onRefresh();
                        } catch (err) {
                          setNotice({ tone: "rose", text: String(err) });
                        }
                      }}
                    >
                      {task.progress.kernel ? "切回默认调度" : "试用 TaskKernel 调度"}
                    </button>
                  )}
                  {task.status === "ready_for_review" && (task.directRoot || task.worktreePath) && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={reviewing}
                      title="将需求、文本附件、AGENTS.md、变更清单和检查摘要交给已配置的主脑。仅供参考，不改变验收结果。"
                      onClick={async () => {
                        setReviewing(true);
                        try {
                          const { checklist, review } = await client.reviewDelivery(task.id);
                          const lines = review.findings.map((f) => {
                            const i = checklist.items[f.item - 1];
                            return (
                              i.source +
                              " · " +
                              i.assertion +
                              " · " +
                              (i.manual ? "人工判断" : f.result) +
                              " · " +
                              f.reason
                            );
                          });
                          setNotice({
                            tone: "amber",
                            text: [
                              "旁路复核意见（仅供参考）",
                              ...lines,
                              ...review.suggestions.map((s) => "建议 · " + s),
                            ].join("\n"),
                          });
                        } catch (err) {
                          setNotice({ tone: "rose", text: String(err) });
                        } finally {
                          setReviewing(false);
                        }
                      }}
                    >
                      {reviewing ? "复核中…" : "请主脑独立复核"}
                    </button>
                  )}
                  <details>
                    <summary>查看进度与校验依据</summary>
                    {events
                      .filter((e) =>
                        (e.eventType === "upstream_diagnostic" && e.payload.kind === "shadow_result") ||
                        [
                          "verification",
                          "run_progress",
                          "approval_requested",
                          "run_started",
                          "run_finished",
                          "task_supplemented",
                        ].includes(e.eventType),
                      )
                      .slice(-30)
                      .reverse()
                      .map((e) => (
                        <div key={e.seq}>
                          #{e.seq} · {e.createdAt} ·{" "}
                          {e.payload.kind === "shadow_result"
                            ? `历史监督 · ${e.payload.triggers} · 依据 #${e.payload.sources} · ${e.payload.durationMs}ms · ${e.payload.summary}`
                            : e.eventType === "verification"
                            ? [e.payload.command, e.payload.status, e.payload.reason, e.payload.artifactId]
                                .filter(Boolean)
                                .join(" · ")
                            : friendlyEventSummary(e.eventType, e.payload)}
                        </div>
                      ))}
                  </details>
                </div>
              )}
            </div>
            <div className="doc-meta-line">
              {detail.cost?.notices?.map(msg=><span role="alert" key={msg}>{msg}</span>)}
              {detail.cost && <details className="context-receipt">
                <summary>已知 {detail.cost.total.toLocaleString()} Token · 覆盖 {detail.cost.known}/{detail.cost.rows.length}
                  {detail.cost.budget>0 && (detail.cost.total>=detail.cost.budget?" · 已达预算":" · 预算 "+detail.cost.budget)}
                </summary>
                <p>统计执行轮次和主脑调用，未上报的用量不计入。重复查询或读取 {detail.cost.duplicates} 次。工具级 Token 未单独上报，无法拆分。</p>
                {(task.progress?.shadow || detail.cost.rows.some(r => r.role === "监督")) && (
                  <p>监督用量占执行用量 {detail.cost.supervisionRatio == null
                    ? "未知（用量缺失或执行用量为零）"
                    : (detail.cost.supervisionRatio * 100).toFixed(1) + "%"}</p>
                )}
                {detail.cost.rows.map(r=><div key={r.id}>{r.role} · {r.model} · 输入 {r.usage?.inputTokens??"未知"} · 缓存读 {r.usage?.cachedReadTokens??"未知"} · 缓存写 {r.usage?.cachedWriteTokens??"未知"} · 输出 {r.usage?.outputTokens??"未知"} · 其中推理 {r.usage?.thoughtTokens??"未知"} · 合计 {r.usage?.totalTokens??"未知"}</div>)}
                {[detail.cost, detail.cost.project].map((scope,i)=>scope && <form key={task.id+"/"+i+"/"+scope.budget} onSubmit={event=>{
                  event.preventDefault();
                  const limit=Number(new FormData(event.currentTarget).get("limit"));
                  if(Number.isSafeInteger(limit)&&limit>=0)void perform(()=>client.changeTask(task.id,"budget",{limit,project:i===1}));
                }}>
                  <label>{i?"项目":"任务"}已用 {scope.total.toLocaleString()} Token {scope.budget>0 && scope.total>=scope.budget?" · 已达预算":""} · 提醒阈值
                    <input type="number" name="limit" required min="0" step="1" defaultValue={scope.budget}/>
                  </label>
                  <button type="submit" disabled={busy} className="btn">保存提醒</button>
                </form>)}
                <small>设为 0 可关闭提醒。超出阈值不会中止执行或更换模型。</small>
              </details>}
              {detail.parent && <button className="btn" onClick={()=>onOpenTask(detail.parent!)}>来源任务</button>}
              {detail.children?.map((id,i)=><button key={id} className="btn" onClick={()=>onOpenTask(id)}>后续任务 {i+1}</button>)}
              {detail.acceptances?.map((a,i)=><details key={a.runId} className="context-receipt"><summary>第 {i+1} 轮已验收 · {a.verification}</summary>{a.at} · {a.files?.join("、")} · {runs.find(r=>r.id===a.runId)?.resultSummary}</details>)}
              <span>项目 {project?.name ?? "全局"}</span>
              {task.targetBranch && (
                <>
                  <span className="meta-sep">·</span>
                  <span>分支 {task.targetBranch}</span>
                </>
              )}
              <span className="meta-sep">·</span>
              <span>协作助理 {collaborators}</span>
              {initialExecutor && typeof initialRoute?.reason === "string" && (
                <details className="context-receipt">
                  <summary>首次派发 · {friendlyExecutorName(initialExecutor)}{typeof initialRoute.modelId === "string" ? ` · ${initialRoute.modelId}` : ""}</summary>
                  <div>分流说明：{initialRoute.reason}</div>
                </details>
              )}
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
              <span className={`pill ${statusTone(task.status)}`}>{friendlyStatusLabel(task.status, latestRun?.delivery)}</span>
                <select
                  aria-label="本任务审批方式"
                  className="agent-select"
                  style={{
                    fontSize: "11.5px",
                    padding: "2px 6px",
                    color:
                      approvalPolicyTone(displayPolicy) === "rose"
                        ? "var(--rose)"
                        : approvalPolicyTone(displayPolicy) === "amber"
                          ? "var(--amber)"
                          : undefined,
                  }}
                  disabled={isClosed}
                  value={displayPolicy}
                  onChange={(e) => void handleChangeApprovalPolicy(e.target.value as ApprovalPolicy)}
                >
                  {APPROVAL_POLICY_OPTIONS.map((opt) => {
                    const isolatedOnly = !!task.directRoot && opt.value === "full_auto";
                    const disabled = isolatedOnly || (opt.requiresGitIsolation && !project?.isGitRepo);
                    return (
                      <option key={opt.value} value={opt.value} disabled={disabled}>
                        审批：{opt.shortLabel}
                        {isolatedOnly ? "（仅隔离开发）" : disabled ? "（仅 Git）" : ""}
                      </option>
                    );
                  })}
                </select>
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

            {/* M2-P04: Visible & revocable task-scoped allow_for_task patterns */}
            {taskAllowPatterns.length > 0 && (
              <div className="constraints-strip" style={{ marginBlockStart: 4 }}>
                <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>本任务已放行同类：</span>
                {taskAllowPatterns.map((pat) => (
                  <button
                    key={pat}
                    type="button"
                    className="chip-toggle active"
                    style={{ fontSize: "11.5px", padding: "1px 7px" }}
                    title="点击撤销此条同类放行规则"
                    onClick={() => void handleRevokeAllowPattern(pat)}
                  >
                    <span>{pat}</span>
                    <X size={11} aria-hidden="true" />
                  </button>
                ))}
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ minBlockSize: 22, padding: "1px 6px", fontSize: "11.5px" }}
                  onClick={() => void handleRevokeAllowPattern()}
                >
                  全部撤销
                </button>
              </div>
            )}
          </header>

          {/* M2-P01: Three-state Interrupted / Paused Recovery Bar */}
          {!isRunning && !isClosed && recoveryInfo && recoveryInfo.kind !== "none" && (
            <section
              className={`delivery-bar ${
                recoveryInfo.kind === "stop_unconfirmed"
                  ? "rose"
                  : recoveryInfo.kind === "interrupted_resumable"
                    ? "amber"
                    : "neutral"
              }`}
              aria-label="任务恢复状态"
              style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                <div className="delivery-bar-text" style={{ flexDirection: "column", alignItems: "flex-start", gap: 3 }}>
                  <span style={{ fontWeight: 600 }}>
                    {recoveryInfo.kind === "stop_unconfirmed"
                      ? recoveryInfo.stopUnconfirmedReason === "pid_unknown"
                        ? `上次运行在记录进程号前中断，无法自动确认 ${friendlyExecutorName(recoveryInfo.lastExecutorId)} 是否已退出（写锁保持中）`
                        : `上次运行中断，正在确认 ${friendlyExecutorName(recoveryInfo.lastExecutorId)} 是否已停止`
                      : recoveryInfo.kind === "interrupted_resumable"
                        ? "上次后台服务重启导致任务中断，已安全保留现场且未自动重派"
                        : "任务已主动暂停，不会消耗模型配额"}
                  </span>
                  <span style={{ fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                    {[
                      recoveryInfo.interruptedAt && recoveryInfo.kind !== "user_paused"
                        ? `中断时间 ${recoveryInfo.interruptedAt.slice(0, 19).replace("T", " ")}`
                        : null,
                      hasFileChanges ? `已修改 ${changedCount} 个文件` : "暂无文件改动",
                      recoveryInfo.lastCompletedStep ? `最后步骤：${recoveryInfo.lastCompletedStep}` : null,
                      recoveryInfo.expiredApprovalCount > 0
                        ? `${recoveryInfo.expiredApprovalCount} 条旧审批已失效`
                        : null,
                      recoveryInfo.pendingSupplementCount > 0
                        ? `${recoveryInfo.pendingSupplementCount} 条补充要求待处理`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                <div className="delivery-bar-actions" style={{ flexWrap: "wrap" }}>
                  {hasWorkspacePanel && (
                    <button type="button" className="btn" onClick={() => onToggleRightPanel(true)}>
                      查看改动
                    </button>
                  )}
                  {recoveryInfo.kind === "stop_unconfirmed" ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={recheckingStop}
                        onClick={() => void handleRecheckStop(false)}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        <span>{recheckingStop ? "检查中…" : "重新检查"}</span>
                      </button>
                      {recoveryInfo.stopUnconfirmedReason === "pid_unknown" && (
                        <button
                          type="button"
                          className="btn"
                          disabled={recheckingStop}
                          title="仅在你确认本机已无残留子进程后使用"
                          onClick={() => void handleRecheckStop(true)}
                        >
                          <span>手动确认解锁</span>
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={handingOff}
                      onClick={async () => {
                        setHandingOff(true);
                        try {
                          await client.resumeTask(task.id);
                          await onRefresh();
                        } catch (err: any) {
                          setNotice({ tone: "rose", text: err?.message ?? String(err) });
                        } finally {
                          setHandingOff(false);
                        }
                      }}
                    >
                      <Play size={13} aria-hidden="true" />
                      <span>{handingOff ? "恢复中…" : "继续执行"}</span>
                    </button>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* M2-P02 + M2-P03: Rate-Limit / Failure Recovery & Expandable Handoff Brief Preview */}
          {!isRunning && !isStopUnconfirmed && (task.status === "rate_limited" || task.status === "failed") && (
            <section
              className={`delivery-bar ${task.status === "rate_limited" ? "amber" : "rose"}`}
              aria-label="异常接管与跨执行器交接"
              style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                <div className="delivery-bar-text" style={{ flexDirection: "column", alignItems: "flex-start", gap: 3 }}>
                  <span style={{ fontWeight: 600 }}>
                    {task.status === "rate_limited"
                      ? rateLimitBlockedBeforeStart
                        ? `${friendlyExecutorName(rateLimitExecutorId)} 处于限流冷却期，本轮尚未启动`
                        : `${friendlyExecutorName(rateLimitExecutorId)} 在执行途中触发限流，已安全停止${hasFileChanges ? `并保留 ${changedCount} 个改动文件` : ""}`
                      : `${friendlyExecutorName(latestRun?.executorId)} 上一轮执行失败${hasFileChanges ? `，已保留 ${changedCount} 个改动文件` : ""}`}
                  </span>
                  {task.status === "rate_limited" && (
                    <span style={{ fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                      {cooldownRemainingSec > 0
                        ? `预计约 ${cooldownRemainingSec} 秒后可重新使用 ${friendlyExecutorName(rateLimitExecutorId)}（冷却结束不会自动续跑，需由你点击继续）`
                        : `${friendlyExecutorName(rateLimitExecutorId)} 冷却时间已到，可以点击重试或切换其他助理`}
                    </span>
                  )}
                  {latestRun?.errorMessage && (
                    <span style={{ fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                      原因：{latestRun.errorMessage.slice(0, 180)}
                    </span>
                  )}
                  {handoffAlternatives.length === 0 && unavailableExecutorReasons.length > 0 && (
                    <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                      暂无可接管助理：{unavailableExecutorReasons.join("；")}
                    </span>
                  )}
                </div>
                <div className="delivery-bar-actions" style={{ flexWrap: "wrap" }}>
                  {handoffAlternatives.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => void handleToggleHandoffPreview(handoffAlternatives[0]?.executorId)}
                    >
                      <span>{handoffPreviewOpen ? "收起交接摘要" : "查看交接摘要"}</span>
                    </button>
                  )}
                  {handoffAlternatives.slice(0, 2).map((alt, idx) => (
                    <button
                      key={alt.executorId}
                      type="button"
                      className={`btn ${idx === 0 ? "btn-primary" : ""}`}
                      disabled={handingOff}
                      onClick={() => void handleHandoffToExecutor(alt.executorId, true)}
                    >
                      <ArrowLeftRight size={13} aria-hidden="true" />
                      <span>{handingOff ? "交接中…" : `切换至 ${friendlyExecutorName(alt.executorId)} 继续`}</span>
                    </button>
                  ))}
                  {rateLimitExecutorId && (
                    <button
                      type="button"
                      className="btn"
                      disabled={handingOff || (task.status === "rate_limited" && cooldownRemainingSec > 0)}
                      title={
                        task.status === "rate_limited" && cooldownRemainingSec > 0
                          ? `${friendlyExecutorName(rateLimitExecutorId)} 仍在冷却中（剩余 ${cooldownRemainingSec} 秒）`
                          : undefined
                      }
                      onClick={() => void handleHandoffToExecutor(rateLimitExecutorId, false)}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>
                        {task.status === "rate_limited" && cooldownRemainingSec > 0
                          ? `原助理冷却中 (${cooldownRemainingSec}s)`
                          : "原助理重试"}
                      </span>
                    </button>
                  )}
                </div>
              </div>

              {handoffPreviewOpen && (
                <div className="process-drawer-box" style={{ background: "var(--bg-canvas)" }}>
                  {loadingPreview ? (
                    <span style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>正在整理交接摘要…</span>
                  ) : handoffPreview ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: "12.5px" }}>
                      <div style={{ fontWeight: 600 }}>
                        即将交接给 {friendlyExecutorName(handoffPreview.targetExecutorId)}
                        {handoffPreview.targetModelId ? ` (${handoffPreview.targetModelId})` : ""} · 权限：
                        可写（{friendlyApprovalPolicyLabel(handoffPreview.approvalPolicy)}）
                      </div>
                      {handoffPreview.previousSummary && <label>
                        <input type="checkbox" checked={!omitSummary} onChange={e=>setOmitSummary(!e.target.checked)}/>
                        携带上轮自述（最多 800 字，取消后保留目标、约束与磁盘证据）
                        <pre style={{whiteSpace:"pre-wrap"}}>{handoffPreview.previousSummary}</pre>
                      </label>}
                      <div>目标：{handoffPreview.goal}</div>
                      {handoffPreview.constraints.length > 0 && (
                        <div>保留约束：{handoffPreview.constraints.join("；")}</div>
                      )}
                      <div>
                        已改文件：
                        {handoffPreview.changedFiles.length > 0
                          ? `${handoffPreview.changedFiles.length} 个（${handoffPreview.changedFiles.slice(0, 6).join("、")}）`
                          : "暂无"}
                      </div>
                      <div>校验状态：{handoffPreview.verificationSummary}</div>
                      {handoffPreview.rejectedOperations.length > 0 && (
                        <div style={{ color: "var(--rose)" }}>
                          已拒绝操作（接手方严禁擅自重复）：{handoffPreview.rejectedOperations.join("；")}
                        </div>
                      )}
                      {handoffPreview.queuedSupplements.length > 0 && (
                        <div>待处理补充：{handoffPreview.queuedSupplements.join("；")}</div>
                      )}
                    </div>
                  ) : null}
                </div>
              )}
            </section>
          )}

          {/* Calm Delivery Summary Bar when actual file changes exist */}
          {["ready_for_review","accepted"].includes(task.status) && hasFileChanges && (
            <section className="delivery-bar" aria-label="交付验收摘要">
              <div className="delivery-bar-text" style={{ flexWrap: "wrap" }}>
                <Check size={16} style={{ color: "var(--sage)", flexShrink: 0 }} aria-hidden="true" />
                <span>改动了 {changedCount} 个文件</span>
                <span
                  className={`pill ${
                    snapshotStale
                      ? "amber"
                      : task.progress?.verification.includes("失败")
                        ? "rose"
                        : latestSnapshot?.verificationStatus === "verified_pass"
                          ? "sage"
                          : latestSnapshot?.verificationStatus === "failed"
                            ? "rose"
                            : ""
                  }`}
                >
                  {snapshotStale
                    ? "历史验证（改动已变化，需复验）"
                    : task.progress?.verification.includes("失败")
                      ? "存在失败的检查"
                      : task.progress?.verification === "验证中"
                        ? "验证中"
                        : friendlyVerificationLabel(
                            latestSnapshot?.verificationStatus ?? "unverified",
                            latestSnapshot?.verificationEvidence,
                            latestSnapshot?.executorSelfReport,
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
                  disabled={merging || verifying}
                  title="将改动直接应用到本地工作区，不自动生成 Git Commit"
                  onClick={() => void handleQuickApply()}
                >
                  {merging ? "应用中…" : "应用改动（不提交）"}
                </button>
              </div>
            </section>
          )}

          {!isRunning && !isStopUnconfirmed && !task.activeRunId && <div className="delivery-bar-actions" style={{flexWrap:"wrap"}}>
            {task.status==="ready_for_review" && (task.directRoot||hasFileChanges) && <button className="btn btn-primary" disabled={busy} onClick={()=>void accept()}>验收通过，保留会话</button>}
            {task.status==="accepted" && <button className="btn" onClick={()=>void handleComplete()}>归档任务</button>}
            {task.status==="archived" && <button className="btn" disabled={busy} onClick={()=>void perform(()=>client.changeTask(task.id,"restore"))}>恢复归档</button>}
            {["accepted","archived"].includes(task.status) && project &&
              <button className="btn" onClick={()=>setFollow({goal:"",round:detail.acceptances?.at(-1)?.runId,note:referenceFor(detail.acceptances?.at(-1)?.runId)})}>创建后续任务</button>}
            {!task.directRoot && project?.isGitRepo && !isClosed && task.status!=="queued" &&
              <BasePicker projectId={project.id} client={client} update onSelect={v=>v&&perform(()=>client.changeTask(task.id,"baseline",v))}/>}
            {detail.hasPreviousBase && !isClosed && <button className="btn" onClick={()=>void perform(()=>client.changeTask(task.id,"baseline","rollback"))}>切回上一工作区</button>}
          </div>}
          {follow && <section style={{padding:12}}>
            <p>来源任务 · {task.title} · {project?.name}</p>
            {!!detail.acceptances?.length && <label>引用轮次<select value={follow.round} onChange={e=>setFollow({...follow,round:e.target.value,note:referenceFor(e.target.value)})}>
              {detail.acceptances.map((a,i)=><option key={a.runId} value={a.runId}>第 {i+1} 轮 · {a.at}</option>)}
            </select></label>}
            <label>引用材料 · 可删减<textarea className="composer-input" rows={4} value={follow.note} maxLength={6000} onChange={e=>setFollow({...follow,note:e.target.value})}/></label>
            <label>新任务要求<textarea className="composer-input" rows={2} value={follow.goal} onChange={e=>setFollow({...follow,goal:e.target.value})}/></label>
            <button className="btn" onClick={()=>setFollow(undefined)}>取消</button>
            <button className="btn btn-primary" disabled={busy||!follow.goal.trim()} onClick={async()=>{setBusy(true);try{await onFollow(follow.goal,follow.note)}finally{setBusy(false)}}}>通过主脑派发 · {task.directRoot?"直接开发":"隔离开发"}</button>
          </section>}
          {task.directRoot && (
            <section aria-label="直接开发交付" style={{ padding: 12, maxHeight: "35vh", overflow: "auto" }}>
              <div>
                直接开发 · {task.directRoot} · {task.targetBranch}
              </div>
              {detail.directChanges?.interrupted && <strong>写入中断，请人工核对文件和恢复记录</strong>}
              {!detail.directChanges?.interrupted && (
                <div>
                  {detail.directChanges?.edits.length ? `本轮已写入 ${detail.directChanges.edits.length} 个文件` : task.status==="accepted"?"本轮已验收，文件保留在项目中":"本轮暂无未验收的改动"}
                  {task.status === "paused" && !detail.directChanges?.draftCount && " · 暂无可恢复的草稿"}
                  {!!detail.directChanges?.draftCount && (
                    <details>
                      <summary>{detail.directChanges.draftCount} 个未写入片段 · {detail.directChanges.draftPaths?.length} 个文件</summary>
                      {!isClosed && <div>继续时将提供全部片段索引，子代理可按需读取并复用。</div>}
                      {lastBlocked && (
                        <div className="delivery-bar amber">
                          最近一次受阻的交付消耗了 {lastBlocked.usage?.totalTokens?.toLocaleString()} Token（含缓存读取），重试会产生额外用量。
                        </div>
                      )}
                      {detail.directChanges.draftPaths?.map(path => <div key={path}>{path}</div>)}
                      {canClearDrafts && (
                        <button className="btn" onClick={async () => {
                          if (!window.confirm("清除当前任务全部未写入的草稿？此操作无法撤销，已写入的文件和任务历史将保留。")) return;
                          try {
                            await client.discardDirectDrafts(task.id, draftVersion);
                            await onRefresh();
                            setNotice({ tone: "sage", text: "未写入的草稿已清除。" });
                          } catch (err) {
                            setNotice({ tone: "amber", text: String(err) });
                          }
                        }}>清除草稿</button>
                      )}
                    </details>
                  )}
                </div>
              )}
              {detail.directChanges?.edits.map((e) => (
                <details key={e.path}>
                  <summary>{e.path} · 查看本次差异</summary>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                    <pre style={{ overflow: "auto" }}>
                      修改前{"\n"}
                      {e.before ?? "（新文件）"}
                    </pre>
                    <pre style={{ overflow: "auto" }}>
                      修改后{"\n"}
                      {e.after}
                    </pre>
                  </div>
                </details>
              ))}
              <div className="delivery-bar-actions">
                <span>
                  {detail.directChanges?.verification === "stale"
                    ? "校验已失效"
                    : detail.directChanges?.verification === "verified_pass"
                      ? "校验通过"
                      : detail.directChanges?.verification === "failed"
                        ? "校验失败"
                        : "未校验"}
                </span>
                {!isRunning && !isStopUnconfirmed && task.status !== "archived" && (
                  <>
                    <button className="btn" disabled={verifying} onClick={() => void handleVerify()}>
                      运行校验
                    </button>
                    <button
                      className="btn"
                      disabled={verifying || !detail.directChanges?.edits.length}
                      onClick={async () => {
                        if (!window.confirm("撤销本轮未验收的改动？已验收的成果会保留。如有外部修改将停止。")) return;
                        try {
                          await client.undoDirect(task.id);
                          await onRefresh();
                        } catch (err) {
                          setNotice({ tone: "amber", text: String(err) });
                        }
                      }}
                    >
                      撤销本次改动
                    </button>
                  </>
                )}
              </div>
            </section>
          )}
          {/* Zero-file-diff completion bar (read-only tasks OR writable tasks that produced no code edits) */}
          {(task.status === "ready_for_review" || task.status === "answered") &&
            !task.directRoot &&
            !hasFileChanges && (
              <section className="delivery-bar neutral" aria-label="无代码改动收尾">
                <div className="delivery-bar-text">
                  <CheckCircle2 size={16} style={{ color: "var(--sage)", flexShrink: 0 }} aria-hidden="true" />
                  <span>
                    {task.status === "answered"
                      ? "分析完成，可继续补充修改要求。"
                      : "本轮未产生代码文件改动，确认结果无误后可验收，或继续补充指令"}
                  </span>
                </div>
                <div className="delivery-bar-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={merging}
                    onClick={() => void accept()}
                  >
                    验收通过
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
              <span style={{ fontSize: "13.5px", whiteSpace: "pre-wrap" }}>{notice.text}</span>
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

            {detail.idlePrompt && (
              <section className="approval-box" role="alert">
                <div className="approval-title">子任务已连续 3 分钟没有新进展，是否继续等待？</div>
                <p>暂不选择，任务会继续运行。有新进展时，提示会自动收起。</p>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="btn btn-primary" disabled={answeringIdle}
                    onClick={() => void answerIdle("continue")}>继续等待</button>
                  <button type="button" className="btn" disabled={answeringIdle}
                    onClick={() => void answerIdle("pause")}>暂停任务</button>
                </div>
              </section>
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
                {approvalReasons.has(apr.id) && <p>{approvalReasons.get(apr.id)}</p>}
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
                  {latestRun && !latestRun.logFilePath && <p>本轮无独立日志文件，以下为已保存的执行事件。</p>}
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
        <div className="composer-box" {...uploads.handlers}>
          {uploads.strip}
          {/(只分析|不改代码|只读|不要修改)/.test(draft) && (
            <div className="composer-context-bar">执行器仍有写权限，请核对文件改动。</div>
          )}
          {isRunning && appendMode === "interrupt" && queuedSupplements.length > 0 && (
            <div className="composer-context-bar" style={{ background: "var(--amber-bg)", borderColor: "var(--amber-border)", color: "var(--amber)" }}>
              <span>
                注意：当前有 {queuedSupplements.length}{" "}
                条已排队补充，使用「立即插话」将暂停当前步骤并替换旧排队项；改选「排入下一轮」可保留队列。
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
              disabled={dispatchBlocked}
              placeholder={
                isStopUnconfirmed
                  ? "正在确认上轮进程是否已停止，请先在上方点击「重新检查」释放写锁后再继续…"
                  : isClosed
                    ? "该任务已归档或已取消；如需基于最新代码继续演进，请在「超级助理」中发起新任务"
                    : task.status === "paused"
                      ? "已暂停，补充将排队，恢复后执行…"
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
            </div>

            <div className="composer-tools">
              {uploads.button}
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
                disabled={dispatchBlocked || sending || uploads.loading || (!draft.trim() && !uploads.files.length)}
                onClick={() => void handleSendSupplement()}
              >
                <ArrowUp size={16} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </footer>

      {/* M2-07: Explicit pause-and-apply confirmation when active run locks native approval policy */}
      {pendingPolicyPauseConfirm && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPendingPolicyPauseConfirm(null);
          }}
        >
          <div className="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="policy-pause-title">
            <div className="modal-header">
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <AlertTriangle size={17} style={{ color: "var(--amber)", flexShrink: 0 }} aria-hidden="true" />
                <h2 id="policy-pause-title" className="modal-title">
                  需先暂停当前轮次才能切换审批方式
                </h2>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭"
                onClick={() => setPendingPolicyPauseConfirm(null)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="modal-body" style={{ fontSize: "13.5px", color: "var(--ink-secondary)", lineHeight: 1.65 }}>
              <p style={{ margin: 0 }}>
                当前运行中的轮次在启动时已锁定底层执行器的原生审批级别，无法在中途热切换至
                <strong>「{friendlyApprovalPolicyLabel(pendingPolicyPauseConfirm)}」</strong>。
              </p>
              <p style={{ margin: 0 }}>
                点击确认后，系统将立即暂停当前轮次、确认进程安全退出，旧审批将失效。切换后需手动点击继续，系统不会自动重试。
              </p>
            </div>
            <div className="modal-footer" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn"
                autoFocus
                onClick={() => setPendingPolicyPauseConfirm(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  const target = pendingPolicyPauseConfirm;
                  setPendingPolicyPauseConfirm(null);
                  void applyApprovalPolicy(target, "pause_and_apply");
                }}
              >
                暂停并应用新策略
              </button>
            </div>
          </div>
        </div>
      )}

      {/* M2-P04: Explicit secondary confirmation before enabling full_auto */}
      {pendingFullAutoConfirm && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPendingFullAutoConfirm(false);
          }}
        >
          <div className="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="full-auto-title">
            <div className="modal-header">
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <AlertTriangle size={17} style={{ color: "var(--rose)", flexShrink: 0 }} aria-hidden="true" />
                <h2 id="full-auto-title" className="modal-title">
                  确认切换为「完全跳过审批」？
                </h2>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭"
                onClick={() => setPendingFullAutoConfirm(false)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="modal-body" style={{ fontSize: "13.5px", color: "var(--ink-secondary)", lineHeight: 1.65 }}>
              <p style={{ margin: 0 }}>
                开启后，后续运行将直接透传 CLI 在 <strong>Git 独立分支沙箱</strong>{" "}
                内跳过工具审批，不再逐条弹窗确认。
              </p>
              <p style={{ margin: 0 }}>
                仅影响后续新发起的运行与审批，待处理审批仍需手动处理。日常开发建议优先使用「工作区自动审批」。
              </p>
            </div>
            <div className="modal-footer" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn"
                autoFocus
                onClick={() => setPendingFullAutoConfirm(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => {
                  setPendingFullAutoConfirm(false);
                  void applyApprovalPolicy("full_auto");
                }}
              >
                确认切换为跳过审批
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
