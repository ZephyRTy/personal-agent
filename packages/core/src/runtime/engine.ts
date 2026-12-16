import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildApprovalPatternKey,
  classifyVerifyCommand,
  detectExecutorDirective,
  evaluateApprovalByPolicy,
  narrowPermissionLevel,
  resolveEffectiveApprovalPolicy,
  resolveWireModelAndEffort,
  selectPermissionOption,
  type AppendTaskInput,
  type Approval,
  type ApprovalPolicy,
  type CreateProjectInput,
  type ExecutorConfig,
  type ExecutorModelCatalog,
  type HandoffPreview,
  type ModelCatalogEntry,
  type PermissionDecision,
  type PermissionLevel,
  type PermissionOutcome,
  type Project,
  type ReviewSnapshot,
  type Run,
  type StopEvidence,
  type Task,
  type TaskRecoveryInfo,
  type TaskStatus,
  type UndeliveredSummary,
  type UpdateProjectInput,
  type VerificationStatus,
  type VerifyKind,
} from "@personal-agent/shared";
import { HarnessStore } from "../db/store.ts";
import type { ExecutorRegistry, ExecutorRunHandle, StreamEvent } from "../executors/types.ts";
import { writeArtifactAtomic } from "../utils/id.ts";
import { isProcessGroupAlive } from "../utils/process.ts";
import {
  inspectGitRepo,
  WorktreeManager,
  type SafeApplyResult,
  type SafeMergeResult,
  type WorktreeRef,
} from "../worktree/manager.ts";

export interface StreamDeltaMessage {
  taskId: string;
  runId: string;
  channel: StreamEvent["channel"];
  data: Record<string, unknown>;
  timestamp: string;
}

export type StreamDeltaListener = (msg: StreamDeltaMessage) => void;

interface ActiveRunContext {
  taskId: string;
  runId: string;
  executorId: string;
  projectId: string | null;
  permLevel: PermissionLevel;
  phase: "starting" | "running";
  handle: ExecutorRunHandle | null;
  observedPid?: number;
  stopRequested: boolean;
  stopNextStatus?: "paused" | "cancelled";
  stopReason?: string;
  stopPromise?: Promise<StopEvidence>;
  startFinished: Promise<void>;
  resolveStartFinished: () => void;
  pendingApprovalResolvers: Map<string, (outcome: PermissionOutcome) => void>;
}

export interface TaskRuntimeOptions {
  dataDir: string;
  store: HarnessStore;
  registry: ExecutorRegistry;
  worktreesRoot?: string;
}

export interface QueuedSupplement {
  id: string;
  text: string;
  executorId?: string;
  modelId?: string;
  reasoningEffort?: string;
  permLevelOverride?: PermissionLevel;
  createdAt: string;
}

export { classifyVerifyCommand, type VerifyKind } from "@personal-agent/shared";

export function detectReadOnlyConstraint(text: string): boolean {
  const t = text.trim().toLowerCase();
  return /(不要改代码|先别改代码|别改代码|不改代码|别动代码|不要修改|别修改|不修改文件|先出方案|只出方案|支出方案|先给方案|只给方案|只分析|只看代码|只做分析|只读|don't modify|do not modify|no code changes|read[\s-]?only)/.test(
    t
  );
}

export class TaskRuntimeEngine {
  public readonly store: HarnessStore;
  public readonly registry: ExecutorRegistry;
  public readonly worktrees: WorktreeManager;
  public readonly artifactsDir: string;
  public readonly logsDir: string;
  public readonly scratchReadOnlyDir: string;

  private activeRuns = new Map<string, ActiveRunContext>(); // keyed by taskId (covers both starting & running)
  private taskAllowPatterns = new Map<string, Set<string>>(); // task-scoped "allow_for_task" patterns (never leak across tasks or restarts)
  private streamListeners = new Set<StreamDeltaListener>();

  constructor(opts: TaskRuntimeOptions) {
    this.store = opts.store;
    this.registry = opts.registry;
    this.artifactsDir = join(opts.dataDir, "artifacts");
    this.logsDir = join(opts.dataDir, "logs");
    this.scratchReadOnlyDir = join(opts.dataDir, "scratch_readonly");
    mkdirSync(this.artifactsDir, { recursive: true });
    mkdirSync(this.logsDir, { recursive: true });
    mkdirSync(this.scratchReadOnlyDir, { recursive: true });
    this.worktrees = new WorktreeManager(opts.worktreesRoot ?? join(opts.dataDir, "worktrees"));

    // Seed executor configs & capabilities into SQLite
    for (const adapter of this.registry.list()) {
      const existing = this.store.getExecutorConfig(adapter.id);
      this.store.upsertExecutorConfig({
        executorId: adapter.id,
        displayName: adapter.displayName,
        enabled: existing ? existing.enabled : true,
        maxConcurrency: existing ? existing.maxConcurrency : 2,
        defaultModel: existing?.defaultModel ?? adapter.defaultModel,
        config: existing?.config ?? {},
        capabilities: adapter.capabilities,
      });
    }
  }

  onStreamDelta(listener: StreamDeltaListener): () => void {
    this.streamListeners.add(listener);
    return () => this.streamListeners.delete(listener);
  }

  private emitStream(msg: StreamDeltaMessage): void {
    for (const fn of this.streamListeners) {
      try {
        fn(msg);
      } catch {
        // isolate listener errors
      }
    }
  }

  /** T04 + CR-02: Recover any interrupted/unconfirmed runs on Daemon boot without silently re-running. */
  recoverOnBoot(isGroupAliveFn: (pid: number) => boolean = isProcessGroupAlive): Task[] {
    return this.store.recoverInterruptedRunsOnBoot(isGroupAliveFn);
  }

  /**
   * M2-P01: Computes truthful recovery classification for paused/interrupted tasks so UI distinguishes
   * active user pause vs daemon-restart resumable vs unconfirmed still-alive process lock.
   */
  getTaskRecoveryInfo(taskId: string): TaskRecoveryInfo {
    const task = this.store.getTask(taskId);
    const empty: TaskRecoveryInfo = {
      kind: "none",
      interruptedAt: null,
      lastRunId: null,
      lastExecutorId: null,
      lastCompletedStep: null,
      expiredApprovalCount: 0,
      pendingSupplementCount: 0,
      unconfirmedPid: null,
    };
    if (!task) return empty;

    const runs = this.store.listRunsByTask(taskId);
    const latestRun = runs[0] ?? null;
    const events = this.store.listEventsByTask(taskId);
    const approvals = this.store.listApprovals(taskId);
    const pendingSupplements = this.store.listPendingSupplements(taskId);

    const expiredApprovalCount = approvals.filter((a) => a.status === "expired").length;
    const lastRecoveryEv = [...events]
      .reverse()
      .find((e) => e.eventType === "task_state_changed" && e.payload?.reason === "daemon_restart_recovery");

    const meaningfulEvents = events.filter(
      (e) =>
        e.eventType === "snapshot_captured" ||
        e.eventType === "approval_resolved" ||
        e.eventType === "run_finished" ||
        e.eventType === "handoff_started"
    );
    const lastStepEv = meaningfulEvents[meaningfulEvents.length - 1];
    const lastCompletedStep = lastStepEv
      ? lastStepEv.eventType === "snapshot_captured"
        ? `已生成改动快照（${Number(lastStepEv.payload.changedFileCount ?? 0)} 个文件）`
        : lastStepEv.eventType === "approval_resolved"
          ? `完成审批：${String(lastStepEv.payload.toolSummary ?? lastStepEv.payload.status ?? "")}`
          : lastStepEv.eventType === "handoff_started"
            ? `交接给 ${String(lastStepEv.payload.toExecutor ?? "")}`
            : `上轮执行结束（${String(lastStepEv.payload.to ?? "")}）`
      : latestRun?.resultSummary
        ? latestRun.resultSummary.slice(0, 80)
        : null;

    // Case 1: Persisted activeRunId still not stop_confirmed (not actively managed in memory)
    if (task.activeRunId && !this.activeRuns.has(taskId)) {
      const persisted = this.store.getRun(task.activeRunId);
      if (persisted && persisted.stopState !== "stop_confirmed") {
        return {
          kind: "stop_unconfirmed",
          interruptedAt: lastRecoveryEv?.createdAt ?? persisted.startedAt,
          lastRunId: persisted.id,
          lastExecutorId: persisted.executorId,
          lastCompletedStep,
          expiredApprovalCount,
          pendingSupplementCount: pendingSupplements.length,
          unconfirmedPid: persisted.pid ?? null,
        };
      }
    }

    // Case 2: Task is paused
    if (task.status === "paused") {
      const isRestartInterrupted = Boolean(
        lastRecoveryEv &&
          (!latestRun || lastRecoveryEv.runId === latestRun.id || Date.parse(lastRecoveryEv.createdAt) >= Date.parse(latestRun.startedAt))
      );
      return {
        kind: isRestartInterrupted ? "interrupted_resumable" : "user_paused",
        interruptedAt: lastRecoveryEv?.createdAt ?? latestRun?.endedAt ?? task.updatedAt,
        lastRunId: latestRun?.id ?? null,
        lastExecutorId: latestRun?.executorId ?? null,
        lastCompletedStep,
        expiredApprovalCount,
        pendingSupplementCount: pendingSupplements.length,
        unconfirmedPid: null,
      };
    }

    return empty;
  }

  /**
   * M2-P01: Re-probes an unconfirmed persisted run process group.
   * Releases the write lock ONLY if the process group is confirmed exited (`!isGroupAliveFn(pid)`).
   */
  recheckUnconfirmedStop(
    taskId: string,
    isGroupAliveFn: (pid: number) => boolean = isProcessGroupAlive
  ): { confirmed: boolean; alive: boolean; pid: number | null; task: Task } {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (this.activeRuns.has(taskId)) {
      return { confirmed: false, alive: true, pid: this.activeRuns.get(taskId)?.observedPid ?? null, task };
    }
    if (!task.activeRunId) {
      return { confirmed: true, alive: false, pid: null, task };
    }
    const persisted = this.store.getRun(task.activeRunId);
    if (!persisted || persisted.stopState === "stop_confirmed") {
      return { confirmed: true, alive: false, pid: persisted?.pid ?? null, task };
    }

    const alive = persisted.pid ? isGroupAliveFn(persisted.pid) : false;
    if (alive) {
      return { confirmed: false, alive: true, pid: persisted.pid ?? null, task };
    }

    const stopEvidence: StopEvidence = {
      confirmed: true,
      pid: persisted.pid ?? undefined,
      cancelSent: false,
      method: "already_exited",
      exitCode: null,
      exitSignal: null,
      confirmedAt: new Date().toISOString(),
    };
    const res = this.store.confirmRunStopped(persisted.id, {
      stopEvidence,
      nextTaskStatus: "paused",
      errorMessage: persisted.errorMessage ?? "Previous process confirmed exited after restart recheck",
    });
    return { confirmed: true, alive: false, pid: persisted.pid ?? null, task: res.task };
  }

  /** M2-P04: List active task-scoped "allow_for_task" patterns */
  getTaskAllowPatterns(taskId: string): string[] {
    return Array.from(this.taskAllowPatterns.get(taskId) ?? []);
  }

  /** M2-P04: Revoke one or all task-scoped "allow_for_task" patterns immediately */
  revokeTaskAllowPatterns(taskId: string, patternKey?: string): string[] {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const existing = this.taskAllowPatterns.get(taskId);
    if (existing) {
      if (patternKey) {
        existing.delete(patternKey);
        if (existing.size === 0) this.taskAllowPatterns.delete(taskId);
      } else {
        this.taskAllowPatterns.delete(taskId);
      }
      this.store.appendEvent({
        taskId,
        runId: task.activeRunId,
        eventType: "task_state_changed",
        payload: {
          reason: "allow_patterns_revoked",
          revokedPattern: patternKey ?? "__all__",
        },
      });
    }
    return this.getTaskAllowPatterns(taskId);
  }

  /**
   * P1-3: Checks whether the live worktree has mutated since the latest verified/failed snapshot.
   */
  isLatestSnapshotStale(taskId: string): boolean {
    const task = this.store.getTask(taskId);
    if (!task || !task.worktreePath || !task.worktreeBranch || !task.targetBranch || !task.baseCommit) {
      return false;
    }
    const snapshots = this.store.listReviewSnapshots(taskId);
    const latest = snapshots[0];
    if (!latest || latest.verificationStatus === "unverified") return false;
    try {
      const live = this.worktrees.captureCandidateSnapshot(this.getWorktreeRef(task));
      return live.candidateTreeHash !== latest.candidateTreeHash ||
        live.indexTreeHash !== latest.indexTreeHash || live.worktreeHead !== latest.worktreeHead;
    } catch {
      return true;
    }
  }

  /**
   * M2-P03: Read-only preview of the exact handoff brief & metadata before user confirms cross-executor handoff.
   */
  previewHandoffBrief(
    taskId: string,
    opts: { targetExecutorId?: string; modelId?: string | null; permLevelOverride?: PermissionLevel } = {}
  ): HandoffPreview {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const runs = this.store.listRunsByTask(taskId);
    const prevRun = runs[0] ?? null;
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    const targetExecutorId = opts.targetExecutorId ?? prevRun?.executorId ?? project?.defaultExecutorId ?? "agy-acp";
    const execCfg = this.store.getExecutorConfig(targetExecutorId);
    const effectivePermLevel = narrowPermissionLevel(task.permLevel, opts.permLevelOverride);
    const pending = this.store.listPendingSupplements(taskId);
    const additionalInstruction = pending.length > 0 ? pending.map((p) => p.text).join("\n") : undefined;
    const briefText = this.buildHandoffBrief(task, additionalInstruction, prevRun);

    let changedFiles: string[] = [];
    if (task.worktreePath && task.targetBranch && task.baseCommit && task.worktreeBranch) {
      try {
        changedFiles = this.worktrees.captureCandidateSnapshot(this.getWorktreeRef(task)).changedFiles;
      } catch {
        changedFiles = [];
      }
    }

    const snapshots = this.store.listReviewSnapshots(taskId);
    const latestSnap = snapshots[0];
    const stale = this.isLatestSnapshotStale(taskId);
    const verificationSummary = !latestSnap
      ? "尚未进行独立校验"
      : latestSnap.verificationStatus === "verified_pass"
        ? stale
          ? "存在历史通过记录（当前代码已变化，交接后需复验）"
          : "最近快照已独立校验通过"
        : latestSnap.verificationStatus === "failed"
          ? "最近校验未通过，待修复后复验"
          : "尚未独立验证";

    const rejectedOperations = this.store
      .listApprovals(taskId)
      .filter((a) => a.status === "rejected" || a.status === "cancelled_fail_closed" || a.status === "expired")
      .slice(0, 5)
      .map((a) => `${a.toolSummary}${a.rejectReason ? `（${a.rejectReason}）` : ""}`);

    return {
      briefText,
      targetExecutorId,
      targetModelId: opts.modelId ?? execCfg?.defaultModel ?? null,
      effectivePermLevel,
      approvalPolicy: task.approvalPolicy,
      goal: task.goal,
      constraints: task.constraints,
      changedFiles,
      verificationSummary,
      rejectedOperations,
      queuedSupplements: pending.map((p) => p.text),
      lastError: prevRun?.errorMessage ?? null,
    };
  }

  // ---------- Unified Write Ownership Guard (CR-02) ----------

  /**
   * Checks BOTH in-memory starting/running contexts AND persisted SQLite `activeRunId` stopState.
   * Refuses any workspace mutation, cleanup, apply, merge, or re-dispatch while stop is unconfirmed.
   */
  private assertNoUnconfirmedRun(taskId: string, operation: string): void {
    if (this.activeRuns.has(taskId)) {
      throw new Error(`Cannot ${operation} task ${taskId} while an executor run is starting or active`);
    }
    const task = this.store.getTask(taskId);
    if (task?.activeRunId) {
      const persistedRun = this.store.getRun(task.activeRunId);
      if (persistedRun && persistedRun.stopState !== "stop_confirmed") {
        throw new Error(
          `Cannot ${operation} task ${taskId}: persisted run ${persistedRun.id} is in stop_state='${persistedRun.stopState}' (must be stop_confirmed)`
        );
      }
    }
  }

  // ---------- Projects ----------

  registerProject(input: CreateProjectInput): Project {
    const gitInfo = inspectGitRepo(input.rootPath);
    // U03: Non-Git directories cannot use worktree isolation, so default to read_only unless explicitly opted in
    const resolvedDefaultPerm: PermissionLevel =
      input.defaultPermLevel ?? (gitInfo.isGitRepo ? "worktree_write" : "read_only");
    const resolvedApprovalPolicy = resolveEffectiveApprovalPolicy({
      requested: input.defaultApprovalPolicy ?? (gitInfo.isGitRepo ? "on_request" : "strict"),
      isGitRepo: gitInfo.isGitRepo,
    });
    return this.store.createProject({
      ...input,
      defaultPermLevel: resolvedDefaultPerm,
      defaultApprovalPolicy: resolvedApprovalPolicy,
      isGitRepo: gitInfo.isGitRepo,
      defaultBranch: gitInfo.defaultBranch,
    });
  }

  updateProject(projectId: string, patch: UpdateProjectInput): Project | null {
    const current = this.store.getProject(projectId);
    if (!current) return null;
    if (patch.defaultApprovalPolicy && !current.isGitRepo) {
      if (patch.defaultApprovalPolicy === "auto_workspace" || patch.defaultApprovalPolicy === "full_auto") {
        throw new Error(
          `普通目录「${current.name}」（非 Git 仓库）没有独立分支隔离，禁止启用「隔离区自动」或「完全跳过审批」。`
        );
      }
    }
    return this.store.updateProject(projectId, patch);
  }

  updateTaskApprovalPolicy(taskId: string, policy: ApprovalPolicy): Task {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    const isGitRepo = Boolean(project?.isGitRepo);
    if (!isGitRepo && (policy === "auto_workspace" || policy === "full_auto")) {
      throw new Error("非 Git 普通目录无独立工作区隔离，最高仅支持「高风险确认」或「每步确认」。");
    }
    const updated = this.store.updateTaskBrief(taskId, { approvalPolicy: policy });
    this.store.appendEvent({
      taskId,
      runId: task.activeRunId,
      eventType: "task_state_changed",
      payload: {
        reason: "approval_policy_changed",
        fromPolicy: task.approvalPolicy,
        toPolicy: policy,
      },
    });
    return updated;
  }

  async refreshExecutorModels(executorId: string): Promise<{
    executor: ExecutorConfig;
    catalog: ExecutorModelCatalog;
  }> {
    const adapter = this.registry.get(executorId);
    if (!adapter) throw new Error(`Unknown executor: ${executorId}`);
    const current = this.store.getExecutorConfig(executorId);
    if (!current) throw new Error(`Executor config not found: ${executorId}`);

    const fetched = adapter.fetchModels
      ? await adapter.fetchModels()
      : { source: "fallback" as const, models: [] as ModelCatalogEntry[] };

    const catalog: ExecutorModelCatalog = {
      executorId,
      source: fetched.source,
      fetchedAt: new Date().toISOString(),
      models: fetched.models,
    };

    const updated = this.store.upsertExecutorConfig({
      executorId: current.executorId,
      displayName: current.displayName,
      enabled: current.enabled,
      maxConcurrency: current.maxConcurrency,
      defaultModel: current.defaultModel,
      config: {
        ...current.config,
        modelCatalog: catalog,
      },
      capabilities: adapter.capabilities,
    });
    return { executor: updated, catalog };
  }

  // ---------- Task Creation & Dispatch ----------

  async createAndStartTask(input: {
    idempotencyKey?: string;
    projectId?: string | null;
    title: string;
    goal: string;
    constraints?: string[];
    executorId?: string;
    modelId?: string | null;
    reasoningEffort?: string | null;
    permLevel?: PermissionLevel;
    approvalPolicy?: ApprovalPolicy;
    autoStart?: boolean;
  }): Promise<{ deduplicated: boolean; task: Task; run: Run | null }> {
    const project = input.projectId ? this.store.getProject(input.projectId) : null;
    const permLevel =
      input.permLevel ?? project?.defaultPermLevel ?? (project?.isGitRepo ? "worktree_write" : "read_only");
    const executorId = input.executorId ?? project?.defaultExecutorId ?? "agy-acp";
    const approvalPolicy = resolveEffectiveApprovalPolicy({
      requested: input.approvalPolicy,
      projectPolicy: project?.defaultApprovalPolicy ?? null,
      isGitRepo: Boolean(project?.isGitRepo),
    });

    const created = this.store.createTaskWithEvent({
      idempotencyKey: input.idempotencyKey,
      projectId: project?.id ?? null,
      title: input.title,
      goal: input.goal,
      constraints: input.constraints,
      permLevel,
      approvalPolicy,
      reasoningEffort: input.reasoningEffort ?? project?.defaultEffort ?? null,
    });

    if (created.deduplicated) {
      const existingRun = created.task.activeRunId ? this.store.getRun(created.task.activeRunId) : null;
      return { deduplicated: true, task: created.task, run: existingRun };
    }

    let task = created.task;

    // F03: Provision isolated Git Worktree when writing to a Git repo
    if (project && project.isGitRepo && permLevel === "worktree_write") {
      const wt = this.worktrees.createWorktree(project.rootPath, project.id, task.id);
      task = this.store.assignWorktree(task.id, wt);
    }

    if (input.autoStart === false) {
      return { deduplicated: false, task, run: null };
    }

    const run = await this.dispatchRun(task.id, {
      executorId,
      modelId: input.modelId ?? project?.defaultModel ?? undefined,
      reasoningEffort: input.reasoningEffort ?? project?.defaultEffort ?? undefined,
      approvalPolicy,
      prompt: this.buildInitialPrompt(task),
    });

    return { deduplicated: false, task: this.store.getTask(task.id)!, run };
  }

  getActiveRunCount(): number {
    return this.activeRuns.size;
  }

  private countActiveRunsForExecutor(executorId: string): number {
    let count = 0;
    for (const ctx of this.activeRuns.values()) {
      if (ctx.executorId === executorId) count++;
    }
    return count;
  }

  async dispatchRun(
    taskId: string,
    opts: {
      executorId: string;
      modelId?: string | null;
      reasoningEffort?: string | null;
      prompt: string;
      resumeSessionId?: string | null;
      permLevelOverride?: PermissionLevel;
      approvalPolicy?: ApprovalPolicy;
    }
  ): Promise<Run> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const adapter = this.registry.get(opts.executorId);
    if (!adapter) throw new Error(`Unknown executor: ${opts.executorId}`);

    // CR-02: Never dispatch while an active or unconfirmed-stop run exists
    this.assertNoUnconfirmedRun(taskId, "dispatch");

    // B03: Task permission acts as strict ceiling; individual runs can narrow (e.g. read_only review step)
    const effectivePermLevel = narrowPermissionLevel(task.permLevel, opts.permLevelOverride);

    if (effectivePermLevel === "worktree_write" && !adapter.capabilities.worktreeWrite) {
      throw new Error(
        `Executor '${adapter.id}' does not declare worktreeWrite capability (cannot run writable step on task ${taskId})`
      );
    }

    const project = task.projectId ? this.store.getProject(task.projectId) : null;

    // CR-01: Hard Fail-Closed Isolation Guard — Git writable tasks MUST hold a valid isolated worktree,
    // and NEVER fall back to mutating the user's main project root directory!
    if (project?.isGitRepo && effectivePermLevel === "worktree_write") {
      if (!task.worktreePath || !existsSync(task.worktreePath)) {
        throw new Error(
          `Refusing writable dispatch on task ${taskId}: Git project task has no valid isolated worktree (archived or cleaned tasks cannot write directly to main repo root)`
        );
      }
    }

    // U03 / U09: Never allow writable execution without a bound project (never fall back to process.cwd()!)
    if (!project && !task.worktreePath && effectivePermLevel === "worktree_write") {
      throw new Error(
        `未绑定本地项目目录，拒绝执行可写任务（task ${taskId}）。请先选择具体项目后再派发代码改动任务。`
      );
    }

    // U03 / PRD F3.2: Directory-level write mutual exclusion for non-Git directories
    if (project && !project.isGitRepo && effectivePermLevel === "worktree_write") {
      for (const activeCtx of this.activeRuns.values()) {
        if (activeCtx.taskId !== taskId && activeCtx.projectId === project.id && activeCtx.permLevel === "worktree_write") {
          throw new Error(
            `普通目录「${project.name}」（非 Git 仓库）不支持多任务并发写入：任务 ${activeCtx.taskId} 正在直接写入该目录，请等待完成或切换为只读分析。`
          );
        }
      }
    }

    const execCfg = this.store.getExecutorConfig(adapter.id);
    if (execCfg && !execCfg.enabled) {
      throw new Error(`Executor '${adapter.id}' is disabled`);
    }
    if (execCfg?.cooldownUntil && Date.parse(execCfg.cooldownUntil) > Date.now()) {
      this.store.transitionTaskStatus(taskId, "rate_limited", {
        executorId: adapter.id,
        cooldownUntil: execCfg.cooldownUntil,
      });
      throw new Error(`Executor '${adapter.id}' is in rate-limit cooldown until ${execCfg.cooldownUntil}`);
    }

    // CR-05: Concurrency check counts BOTH starting and running contexts
    if (execCfg && this.countActiveRunsForExecutor(adapter.id) >= execCfg.maxConcurrency) {
      throw new Error(
        `Executor '${adapter.id}' reached max concurrency (${execCfg.maxConcurrency})`
      );
    }

    const cwd = task.worktreePath ?? project?.rootPath ?? this.scratchReadOnlyDir;
    const logFilePath = join(this.logsDir, `${taskId}-${Date.now()}.log`);

    const savedCatalog = (execCfg?.config?.modelCatalog as ExecutorModelCatalog | undefined)?.models ?? [];
    const configuredDefaultEffort =
      typeof execCfg?.config?.defaultEffort === "string" ? execCfg.config.defaultEffort : null;
    const requestedEffort = opts.reasoningEffort ?? task.reasoningEffort ?? configuredDefaultEffort;
    const resolvedWire = resolveWireModelAndEffort({
      catalog: savedCatalog,
      modelId: opts.modelId ?? null,
      reasoningEffort: requestedEffort,
      fallbackModelId: execCfg?.defaultModel ?? adapter.defaultModel,
    });
    const effectiveApprovalPolicy = resolveEffectiveApprovalPolicy({
      requested: opts.approvalPolicy,
      taskPolicy: task.approvalPolicy,
      projectPolicy: project?.defaultApprovalPolicy ?? null,
      isGitRepo: Boolean(project?.isGitRepo),
    });

    const started = this.store.startRun(taskId, {
      executorId: adapter.id,
      modelId: resolvedWire.wireModelId,
      reasoningEffort: resolvedWire.wireEffort ?? requestedEffort,
      logFilePath,
    });
    const run = started.run;

    const pendingApprovalResolvers = new Map<string, (outcome: PermissionOutcome) => void>();
    let resolveStartFinished!: () => void;
    const startFinished = new Promise<void>((r) => {
      resolveStartFinished = r;
    });

    // CR-03 + CR-05: Register synchronous `starting` placeholder BEFORE awaiting adapter.startRun()
    const ctx: ActiveRunContext = {
      taskId,
      runId: run.id,
      executorId: adapter.id,
      projectId: project?.id ?? null,
      permLevel: effectivePermLevel,
      phase: "starting",
      handle: null,
      stopRequested: false,
      startFinished,
      resolveStartFinished,
      pendingApprovalResolvers,
    };
    this.activeRuns.set(taskId, ctx);

    let handle: ExecutorRunHandle;
    try {
      handle = await adapter.startRun({
        taskId,
        runId: run.id,
        cwd,
        prompt: opts.prompt,
        modelId: resolvedWire.wireModelId,
        reasoningEffort: resolvedWire.wireEffort ?? requestedEffort,
        permLevel: effectivePermLevel,
        approvalPolicy: effectiveApprovalPolicy,
        resumeSessionId: opts.resumeSessionId,
        logFilePath,
        onRuntimeInfo: (info) => {
          if (typeof info.pid === "number") ctx.observedPid = info.pid;
          this.store.updateRunRuntimeInfo(run.id, info);
        },
        onStream: (ev) => {
          this.emitStream({
            taskId,
            runId: run.id,
            channel: ev.channel,
            data: ev.data,
            timestamp: new Date().toISOString(),
          });
        },
        onDiagnostic: (diag) => {
          this.store.appendEvent({
            taskId,
            runId: run.id,
            eventType: "upstream_diagnostic",
            payload: { ...diag },
          });
          if (diag.kind === "rate_limited" || diag.kind === "quota_exhausted") {
            const until = new Date(Date.now() + 60_000).toISOString();
            this.store.setExecutorCooldown(adapter.id, until);
          }
        },
        onPermissionRequest: async (payload) => {
          if (ctx.stopRequested) {
            return { outcome: "cancelled", reason: `task_${ctx.stopNextStatus ?? "cancelled"}` };
          }
          // Read live task approvalPolicy so mid-task policy toggles take effect immediately
          const liveTask = this.store.getTask(taskId);
          const livePolicy = resolveEffectiveApprovalPolicy({
            requested: liveTask?.approvalPolicy ?? effectiveApprovalPolicy,
            isGitRepo: Boolean(project?.isGitRepo),
          });
          const evalRes = evaluateApprovalByPolicy({
            policy: livePolicy,
            permLevel: effectivePermLevel,
            isGitRepo: Boolean(project?.isGitRepo),
            worktreePath: liveTask?.worktreePath ?? project?.rootPath ?? null,
            toolName: payload.toolName,
            toolSummary: payload.toolSummary,
            toolArgs: payload.toolArgs,
            taskAllowPatterns: this.taskAllowPatterns.get(taskId),
          });

          if (evalRes.decision === "auto_allow") {
            const wireOutcome = selectPermissionOption(payload.options, "allow_once");
            this.store.recordAutoResolvedApproval({
              taskId,
              runId: run.id,
              externalRequestId: payload.externalRequestId,
              toolName: payload.toolName,
              toolSummary: payload.toolSummary,
              toolArgs: payload.toolArgs,
              options: payload.options,
              status: wireOutcome.outcome === "selected" ? "auto_approved_by_policy" : "cancelled_fail_closed",
              selectedOptionId: wireOutcome.outcome === "selected" ? wireOutcome.optionId : null,
              reason: wireOutcome.outcome === "selected" ? evalRes.reason : wireOutcome.reason,
              matchedRule: evalRes.matchedRule,
            });
            return wireOutcome;
          }

          if (evalRes.decision === "auto_deny") {
            const wireOutcome = selectPermissionOption(payload.options, "reject_once");
            this.store.recordAutoResolvedApproval({
              taskId,
              runId: run.id,
              externalRequestId: payload.externalRequestId,
              toolName: payload.toolName,
              toolSummary: payload.toolSummary,
              toolArgs: payload.toolArgs,
              options: payload.options,
              status: wireOutcome.outcome === "selected" ? "rejected" : "cancelled_fail_closed",
              selectedOptionId: wireOutcome.outcome === "selected" ? wireOutcome.optionId : null,
              reason: evalRes.reason,
              matchedRule: evalRes.matchedRule,
            });
            return wireOutcome;
          }

          const { approval } = this.store.createApproval({
            taskId,
            runId: run.id,
            externalRequestId: payload.externalRequestId,
            toolName: payload.toolName,
            toolSummary: payload.toolSummary,
            toolArgs: payload.toolArgs,
            options: payload.options,
          });
          return new Promise<PermissionOutcome>((resolve) => {
            pendingApprovalResolvers.set(approval.id, resolve);
          });
        },
      });
    } catch (err: any) {
      // CR-03: Distinguish definitely-not-started vs unknown-alive process on startup throw
      const pidAlive = typeof ctx.observedPid === "number" && isProcessGroupAlive(ctx.observedPid);
      if (this.activeRuns.get(taskId)?.runId === run.id) {
        this.activeRuns.delete(taskId);
      }
      if (pidAlive) {
        this.store.markRunStopRequested(run.id, `startup_error_pid_alive: ${err?.message ?? String(err)}`);
      } else {
        const stopEv: StopEvidence = {
          confirmed: true,
          pid: ctx.observedPid,
          cancelSent: ctx.stopRequested,
          method: "already_exited",
          exitCode: null,
          exitSignal: null,
          confirmedAt: new Date().toISOString(),
        };
        this.store.confirmRunStopped(run.id, {
          stopEvidence: stopEv,
          nextTaskStatus: ctx.stopRequested ? (ctx.stopNextStatus ?? "cancelled") : "failed",
          errorMessage: err?.message ?? String(err),
        });
      }
      ctx.resolveStartFinished();
      throw err;
    }

    ctx.handle = handle;
    ctx.phase = "running";
    if (typeof handle.pid === "number") ctx.observedPid = handle.pid;

    // CR-03: If cancel/pause arrived while adapter.startRun() was still awaiting, immediately cancel!
    if (ctx.stopRequested) {
      handle.requestCancel();
      ctx.resolveStartFinished();
      // stopActiveRun is awaiting startFinished and will call confirmStop + confirmRunStopped
      return this.store.getRun(run.id)!;
    }
    ctx.resolveStartFinished();

    // Monitor completion asynchronously and enforce confirmed process-group exit
    handle.done
      .then(async (result) => {
        // If stopActiveRun is already coordinating the stop, let stopActiveRun own final state transition
        if (ctx.stopRequested) return;

        const stopEvidence = await handle.confirmStop();
        for (const resolver of pendingApprovalResolvers.values()) {
          resolver({ outcome: "cancelled", reason: "run_ended" });
        }
        pendingApprovalResolvers.clear();
        if (this.activeRuns.get(taskId)?.runId === run.id) {
          this.activeRuns.delete(taskId);
        }
        if (ctx.stopRequested) return;

        const currentTask = this.store.getTask(taskId);
        let nextStatus: TaskStatus;
        if (currentTask?.status === "paused" || currentTask?.status === "cancelled") {
          nextStatus = currentTask.status;
        } else if (result.stopReason === "cancelled") {
          nextStatus = "cancelled";
        } else if (result.stopReason === "rate_limited") {
          nextStatus = "rate_limited";
        } else if (result.stopReason === "failed") {
          nextStatus = "failed";
        } else {
          nextStatus = "ready_for_review";
        }

        this.store.confirmRunStopped(run.id, {
          stopEvidence,
          nextTaskStatus: nextStatus,
          usage: result.usage ?? null,
          resultSummary: result.summary || null,
          errorMessage: result.errorMessage ?? null,
        });

        // Automatically capture initial review snapshot when task finishes cleanly with a worktree
        if (nextStatus === "ready_for_review") {
          // CR-07: Clear any consumed transient nextStep once a run finishes cleanly
          if (currentTask?.nextStep) {
            this.store.updateTaskBrief(taskId, { nextStep: null });
          }
          const freshTask = this.store.getTask(taskId);
          if (freshTask?.worktreePath && freshTask.targetBranch && freshTask.baseCommit) {
            try {
              this.captureTaskSnapshot(taskId, {
                runId: run.id,
                executorSelfReport: result.summary || null,
              });
            } catch {
              // snapshot capture can be retried explicitly via API
            }
          }

          // CR-07: Auto-drain persisted pending supplements once current run finishes cleanly
          // (handoffOrResumeTask peeks & only marks consumed AFTER dispatchRun succeeds)
          const pending = this.store.listPendingSupplements(taskId);
          if (pending.length > 0) {
            void this.handoffOrResumeTask(taskId, {}).catch((err) => {
              this.store.appendEvent({
                taskId,
                eventType: "upstream_diagnostic",
                payload: { kind: "queued_supplement_failed", message: err?.message ?? String(err) },
              });
            });
          }
        }
      })
      .catch(async (err) => {
        if (ctx.stopRequested) return;
        const stopEvidence = await handle.confirmStop();
        if (this.activeRuns.get(taskId)?.runId === run.id) {
          this.activeRuns.delete(taskId);
        }
        this.store.confirmRunStopped(run.id, {
          stopEvidence,
          nextTaskStatus: "failed",
          errorMessage: err?.message ?? String(err),
        });
      });

    return this.store.getRun(run.id)!;
  }

  // ---------- Approval Resolution (F01) ----------

  resolveApproval(
    approvalId: string,
    input: { runId: string; decision: PermissionDecision; reason?: string }
  ): { approval: Approval; outcome: PermissionOutcome } {
    const resolved = this.store.resolveApproval(approvalId, input);
    // Record task-scoped "allow_for_task" pattern strictly within this task's in-memory set
    if (input.decision === "allow_for_task" && resolved.approval.status === "approved_for_task") {
      const key = buildApprovalPatternKey(
        resolved.approval.toolName,
        resolved.approval.toolSummary,
        resolved.approval.toolArgs
      );
      let set = this.taskAllowPatterns.get(resolved.approval.taskId);
      if (!set) {
        set = new Set<string>();
        this.taskAllowPatterns.set(resolved.approval.taskId, set);
      }
      set.add(key);
    }
    const ctx = this.activeRuns.get(resolved.approval.taskId);
    if (ctx && ctx.runId === resolved.approval.runId) {
      const waiter = ctx.pendingApprovalResolvers.get(approvalId);
      if (waiter) {
        ctx.pendingApprovalResolvers.delete(approvalId);
        waiter(resolved.outcome);
      }
    }
    return { approval: resolved.approval, outcome: resolved.outcome };
  }

  // ---------- Two-Phase Stop: Pause / Cancel / Handoff (F02, F04, CR-03) ----------

  async stopActiveRun(taskId: string, nextStatus: "paused" | "cancelled", reason: string): Promise<StopEvidence | null> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const ctx = this.activeRuns.get(taskId);

    if (!ctx) {
      // CR-02: Even if in-memory activeRuns is empty (e.g. after restart), do NOT silently override unconfirmed persisted run
      if (task.activeRunId) {
        const persisted = this.store.getRun(task.activeRunId);
        if (persisted && persisted.stopState !== "stop_confirmed") {
          const alive = persisted.pid ? isProcessGroupAlive(persisted.pid) : false;
          if (alive) {
            throw new Error(
              `Task ${taskId} still has an unconfirmed running process group (pid=${persisted.pid}); cannot transition state until confirmed stopped`
            );
          }
          const ev: StopEvidence = {
            confirmed: true,
            pid: persisted.pid ?? undefined,
            cancelSent: false,
            method: "already_exited",
            exitCode: null,
            exitSignal: null,
            confirmedAt: new Date().toISOString(),
          };
          this.store.confirmRunStopped(persisted.id, {
            stopEvidence: ev,
            nextTaskStatus: nextStatus,
          });
          return ev;
        }
      }
      this.store.transitionTaskStatus(taskId, nextStatus, { reason });
      return null;
    }

    // Deduplicate concurrent stop calls on the same run
    if (ctx.stopPromise) {
      return ctx.stopPromise;
    }

    ctx.stopRequested = true;
    ctx.stopNextStatus = nextStatus;
    ctx.stopReason = reason;

    ctx.stopPromise = (async () => {
      // Phase 1: mark stop_requested + release blocked approval waiters
      this.store.markRunStopRequested(ctx.runId, reason);
      for (const resolver of ctx.pendingApprovalResolvers.values()) {
        resolver({ outcome: "cancelled", reason: `task_${nextStatus}` });
      }
      ctx.pendingApprovalResolvers.clear();

      // CR-03: If adapter is still starting, wait for startup to resolve so we cancel the real handle!
      if (ctx.phase === "starting") {
        await ctx.startFinished;
      }

      if (!ctx.handle) {
        // Startup threw before producing a handle; dispatchRun already handled state cleanup
        if (this.activeRuns.get(taskId)?.runId === ctx.runId) {
          this.activeRuns.delete(taskId);
        }
        const persisted = this.store.getRun(ctx.runId);
        return (
          persisted?.stopEvidence ?? {
            confirmed: true,
            pid: ctx.observedPid,
            cancelSent: true,
            method: "already_exited",
            exitCode: null,
            exitSignal: null,
            confirmedAt: new Date().toISOString(),
          }
        );
      }

      ctx.handle.requestCancel();

      // Phase 2: actively confirm process-group exit before releasing write ownership
      const stopEvidence = await ctx.handle.confirmStop();
      if (this.activeRuns.get(taskId)?.runId === ctx.runId) {
        this.activeRuns.delete(taskId);
      }

      this.store.confirmRunStopped(ctx.runId, {
        stopEvidence,
        nextTaskStatus: nextStatus,
      });
      return stopEvidence;
    })();

    return ctx.stopPromise;
  }

  async pauseTask(taskId: string, reason = "user_paused"): Promise<StopEvidence | null> {
    return this.stopActiveRun(taskId, "paused", reason);
  }

  async cancelTask(taskId: string, reason = "user_cancelled"): Promise<StopEvidence | null> {
    this.taskAllowPatterns.delete(taskId);
    this.store.supersedePendingSupplements(taskId);
    return this.stopActiveRun(taskId, "cancelled", reason);
  }

  getQueuedSupplements(taskId: string): QueuedSupplement[] {
    return this.store.listPendingSupplements(taskId);
  }

  /**
   * Subagent-level Append / Supplement (CR-01 & CR-07 hardened):
   * - Rejects archived/cancelled tasks (prevents falling back to main project directory).
   * - Persists queued supplements into SQLite so restarts preserve pending items without auto-running.
   */
  async appendInstruction(
    taskId: string,
    opts: AppendTaskInput
  ): Promise<{
    task: Task;
    run: Run | null;
    queued: boolean;
    supersededQueuedCount: number;
    queuedSupplements: QueuedSupplement[];
  }> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status === "archived" || task.status === "cancelled") {
      throw new Error("该任务已归档或已取消，无法直接追加执行；请在超级助理中基于当前分支发起新任务。");
    }

    const inferredReadOnly = detectReadOnlyConstraint(opts.text);
    const executorId = opts.executorId ?? detectExecutorDirective(opts.text);
    const effectivePermOverride = opts.permLevelOverride ?? (inferredReadOnly ? "read_only" : undefined);
    // Validate permission ceiling before mutating state (B03)
    narrowPermissionLevel(task.permLevel, effectivePermOverride);

    const isRunning = this.activeRuns.has(taskId);
    const shouldQueue = isRunning && opts.mode === "queue";
    const addAsConstraint = Boolean(opts.addAsConstraint || inferredReadOnly);

    this.store.recordTaskSupplement(taskId, {
      text: opts.text,
      mode: opts.mode,
      queued: shouldQueue,
      addAsConstraint,
      permLevelOverride: effectivePermOverride ?? null,
      executorId: executorId ?? null,
    });

    if (opts.approvalPolicy) {
      this.updateTaskApprovalPolicy(taskId, opts.approvalPolicy);
    }
    if (opts.reasoningEffort !== undefined) {
      this.store.updateTaskBrief(taskId, { reasoningEffort: opts.reasoningEffort });
    }

    if (shouldQueue) {
      this.store.enqueueSupplement({
        taskId,
        text: opts.text,
        executorId,
        modelId: opts.modelId,
        reasoningEffort: opts.reasoningEffort,
        permLevelOverride: effectivePermOverride,
      });
      const refreshed = this.store.getTask(taskId)!;
      const activeRun = refreshed.activeRunId ? this.store.getRun(refreshed.activeRunId) : null;
      return {
        task: refreshed,
        run: activeRun,
        queued: true,
        supersededQueuedCount: 0,
        queuedSupplements: this.getQueuedSupplements(taskId),
      };
    }

    // CR-07: Only mark previously queued items as superseded AFTER the new interrupt run succeeds!
    // If dispatch fails (e.g. startup error or invalid/disabled executor), A & B stay intact in `pending`.
    const pendingIdsToSupersede = this.store.listPendingSupplements(taskId).map((p) => p.id);
    const run = await this.handoffOrResumeTask(taskId, {
      executorId,
      modelId: opts.modelId,
      reasoningEffort: opts.reasoningEffort,
      additionalInstruction: opts.text,
      permLevelOverride: effectivePermOverride,
      approvalPolicy: opts.approvalPolicy,
    });
    const supersededQueuedCount = this.store.supersedeSupplementsByIds(pendingIdsToSupersede);
    return {
      task: this.store.getTask(taskId)!,
      run,
      queued: false,
      supersededQueuedCount,
      queuedSupplements: this.getQueuedSupplements(taskId),
    };
  }

  /**
   * F04 + CR-01 + CR-07: Resume or hand off a task using independent Task Brief + real Worktree diff.
   */
  async handoffOrResumeTask(
    taskId: string,
    opts: {
      idempotencyKey?: string;
      executorId?: string;
      modelId?: string | null;
      reasoningEffort?: string | null;
      additionalInstruction?: string;
      permLevelOverride?: PermissionLevel;
      approvalPolicy?: ApprovalPolicy;
      forceFreshSession?: boolean;
    }
  ): Promise<Run> {
    if (opts.idempotencyKey) {
      const existingEv = this.store.getEventByIdempotencyKey(opts.idempotencyKey);
      if (existingEv?.runId) {
        const existingRun = this.store.getRun(existingEv.runId);
        if (existingRun) return existingRun;
      }
    }
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status === "archived" || task.status === "cancelled") {
      throw new Error("该任务已归档或已取消，无法继续执行；请在超级助理中基于最新分支发起新任务。");
    }

    if (opts.approvalPolicy) {
      this.updateTaskApprovalPolicy(taskId, opts.approvalPolicy);
    }

    // Validate permission ceiling before stopping or dispatching (B03)
    const effectivePermLevel = narrowPermissionLevel(task.permLevel, opts.permLevelOverride);

    if (this.activeRuns.has(taskId)) {
      const stopEv = await this.pauseTask(taskId, "handoff_requested");
      if (stopEv && !stopEv.confirmed) {
        throw new Error(`Cannot hand off task ${taskId}: previous executor process group could not be confirmed stopped.`);
      }
    }

    // CR-07: Peek pending supplements BEFORE dispatch; only mark consumed AFTER dispatchRun succeeds
    // so a failed dispatch (e.g. concurrency limit or startup error) never loses queued items!
    let resolvedInstruction = opts.additionalInstruction;
    let resolvedPermOverride = opts.permLevelOverride;
    let resolvedExecutorOverride = opts.executorId;
    let resolvedModelOverride = opts.modelId;
    let resolvedEffortOverride = opts.reasoningEffort;
    let pendingIdsToConsume: string[] = [];
    if (!resolvedInstruction) {
      const pending = this.store.listPendingSupplements(taskId);
      if (pending.length > 0) {
        pendingIdsToConsume = pending.map((p) => p.id);
        resolvedInstruction = pending.map((p) => p.text).join("\n");
        const last = pending[pending.length - 1];
        if (!resolvedExecutorOverride) resolvedExecutorOverride = last.executorId;
        if (!resolvedModelOverride) resolvedModelOverride = last.modelId;
        if (!resolvedEffortOverride) resolvedEffortOverride = last.reasoningEffort;
        if (!resolvedPermOverride && pending.some((p) => p.permLevelOverride === "read_only")) {
          resolvedPermOverride = "read_only";
        }
      }
    }

    const latestRuns = this.store.listRunsByTask(taskId);
    const prevRun = latestRuns[0] ?? null;
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    const targetExecutorId = resolvedExecutorOverride ?? prevRun?.executorId ?? project?.defaultExecutorId ?? "agy-acp";
    const adapter = this.registry.get(targetExecutorId);
    if (!adapter) throw new Error(`Unknown executor: ${targetExecutorId}`);

    // B03: Re-evaluate session reuse when permission scope narrows or independent judgement is requested.
    const finalPermLevel = narrowPermissionLevel(task.permLevel, resolvedPermOverride);
    const permissionNarrowed = finalPermLevel !== task.permLevel;
    const canResumeNative =
      !opts.forceFreshSession &&
      !permissionNarrowed &&
      Boolean(prevRun?.externalSessionId) &&
      prevRun?.executorId === targetExecutorId &&
      adapter.capabilities.sessionResume;

    const prompt = canResumeNative
      ? resolvedInstruction ?? "Continue the task from where you left off."
      : this.buildHandoffBrief(this.store.getTask(taskId)!, resolvedInstruction, prevRun);

    if (!canResumeNative) {
      const briefWrite = writeArtifactAtomic(
        join(this.artifactsDir, taskId, `handoff_brief_${Date.now()}.md`),
        prompt
      );
      this.store.createArtifact({
        taskId,
        artifactType: "handoff_brief",
        ...briefWrite,
      });
      this.store.appendEvent({
        taskId,
        eventType: "handoff_started",
        payload: {
          fromExecutor: prevRun?.executorId ?? null,
          toExecutor: targetExecutorId,
          effectivePermLevel: finalPermLevel,
          forceFreshSession: Boolean(opts.forceFreshSession || permissionNarrowed),
        },
      });
    }

    const run = await this.dispatchRun(taskId, {
      executorId: targetExecutorId,
      modelId: resolvedModelOverride,
      reasoningEffort: resolvedEffortOverride,
      prompt,
      resumeSessionId: canResumeNative ? prevRun!.externalSessionId : null,
      permLevelOverride: resolvedPermOverride,
      approvalPolicy: opts.approvalPolicy,
    });
    if (opts.idempotencyKey) {
      this.store.appendEvent({
        idempotencyKey: opts.idempotencyKey,
        taskId,
        runId: run.id,
        eventType: "handoff_started",
        payload: {
          toExecutor: targetExecutorId,
          dedupAnchor: true,
        },
      });
    }
    if (pendingIdsToConsume.length > 0) {
      this.store.markSupplementsConsumed(pendingIdsToConsume);
    }
    return run;
  }

  // ---------- Preview Snapshot, T08 Verification, Apply & Merge (F03, M1-01~M1-04) ----------

  private getWorktreeRef(task: Task): WorktreeRef {
    if (!task.worktreePath || !task.worktreeBranch || !task.targetBranch || !task.baseCommit) {
      throw new Error(`Task ${task.id} does not have an assigned Git worktree`);
    }
    return {
      taskId: task.id,
      targetBranch: task.targetBranch,
      baseCommit: task.baseCommit,
      worktreeBranch: task.worktreeBranch,
      worktreePath: task.worktreePath,
    };
  }

  captureTaskSnapshot(
    taskId: string,
    opts: {
      runId?: string | null;
      verificationStatus?: VerificationStatus;
      verificationEvidence?: string | null;
      executorSelfReport?: string | null;
    } = {}
  ): { snapshot: ReviewSnapshot; fullDiff: string } {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const wt = this.getWorktreeRef(task);
    const captured = this.worktrees.captureCandidateSnapshot(wt);

    const diffWrite = writeArtifactAtomic(
      join(this.artifactsDir, taskId, `diff_${captured.candidateTreeHash.slice(0, 12)}.patch`),
      captured.fullDiff
    );
    const diffArtifact = this.store.createArtifact({
      taskId,
      runId: opts.runId ?? null,
      artifactType: "diff_patch",
      ...diffWrite,
    });

    const { snapshot } = this.store.createReviewSnapshot({
      taskId,
      runId: opts.runId ?? null,
      targetBranch: captured.targetBranch,
      baseCommit: captured.baseCommit,
      worktreeHead: captured.worktreeHead,
      candidateTreeHash: captured.candidateTreeHash,
      indexTreeHash: captured.indexTreeHash,
      changedFiles: captured.changedFiles,
      diffArtifactId: diffArtifact.id,
      verificationStatus: opts.verificationStatus ?? "unverified",
      verificationEvidence: opts.verificationEvidence ?? null,
      executorSelfReport: opts.executorSelfReport ?? null,
    });

    return { snapshot, fullDiff: captured.fullDiff };
  }

  /**
   * Codex-style Apply (M1-03 & CR-02 hardened):
   * Verifies no active/unconfirmed run, verifies byte-exact patch fidelity, applies to working tree
   * without auto-committing, and cleans up temporary worktree ONLY on verified apply.
   */
  applyTaskSnapshot(taskId: string, snapshotId: string): SafeApplyResult {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    this.assertNoUnconfirmedRun(taskId, "apply");

    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (!project) throw new Error(`Task ${taskId} has no bound project`);

    const snapshot = this.store.getReviewSnapshot(snapshotId);
    if (!snapshot || snapshot.taskId !== taskId) {
      throw new Error(`ReviewSnapshot ${snapshotId} not found for task ${taskId}`);
    }

    const wt = this.getWorktreeRef(task);
    const result = this.worktrees.applyReviewedSnapshot(
      project.rootPath,
      wt,
      snapshot.candidateTreeHash,
      snapshot.worktreeHead,
      snapshot.indexTreeHash
    );

    if (!result.applied) {
      const mergeStatus = result.reason === "apply_conflict" ? "conflict" : "rejected_stale";
      this.store.updateReviewSnapshotMerge(snapshot.id, mergeStatus, null, result.detail);
      return result;
    }

    if (!this.worktrees.removeAppliedWorktree(project.rootPath, wt, snapshot)) {
      const detail = "目标目录已应用补丁，但任务工作区随后发生变化，已保留工作区，请核对两处改动。";
      this.store.updateReviewSnapshotMerge(snapshot.id, "rejected_stale", null, detail);
      return { applied: false, reason: "apply_verification_mismatch", detail };
    }
    this.store.updateReviewSnapshotMerge(snapshot.id, "applied", null);
    this.store.clearWorktree(taskId, "applied_to_workspace");
    this.store.transitionTaskStatus(taskId, "archived", {
      snapshotId: snapshot.id,
      applyMode: "working_tree",
      changedFiles: result.changedFiles ?? [],
    });
    return result;
  }

  mergeTaskSnapshot(taskId: string, snapshotId: string, commitMessage?: string): SafeMergeResult {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    this.assertNoUnconfirmedRun(taskId, "merge");

    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (!project) throw new Error(`Task ${taskId} has no bound project`);

    const snapshot = this.store.getReviewSnapshot(snapshotId);
    if (!snapshot || snapshot.taskId !== taskId) {
      throw new Error(`ReviewSnapshot ${snapshotId} not found for task ${taskId}`);
    }

    const wt = this.getWorktreeRef(task);
    const result = this.worktrees.mergeReviewedSnapshot(
      project.rootPath,
      wt,
      snapshot.candidateTreeHash,
      commitMessage ?? `feat(${task.id}): ${task.title}`,
      snapshot.worktreeHead,
      snapshot.indexTreeHash
    );

    if (!result.merged) {
      const mergeStatus = result.reason === "merge_conflict" ? "conflict" : "rejected_stale";
      this.store.updateReviewSnapshotMerge(snapshot.id, mergeStatus, null, result.detail);
      return result;
    }

    // F03: Cleanup worktree ONLY after verified merge succeeded
    this.store.updateReviewSnapshotMerge(snapshot.id, "merged", result.mergedCommit ?? null);
    this.worktrees.removeWorktree(project.rootPath, wt, { forceDiscard: false });
    this.store.clearWorktree(taskId, "merged_cleanly");
    this.store.transitionTaskStatus(taskId, "archived", {
      snapshotId: snapshot.id,
      mergedCommit: result.mergedCommit ?? null,
    });
    return result;
  }

  /**
   * M1-04 (T08 Honest Verification):
   * - Writes FULL untrimmed log to verification_log artifact.
   * - Classifies exact command kind (typecheck / test / build / custom) so UI never mislabels typecheck as "核心测试已通过".
   * - Re-checks candidateTreeHash after command completes; if files changed during verification, marks unverified.
   */
  detectDefaultVerifyCommand(cwd: string): string | null {
    const pkgPath = join(cwd, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
        if (pkg.scripts?.typecheck) return "npm run typecheck";
        if (pkg.scripts?.test) return "npm test";
        if (pkg.scripts?.build) return "npm run build";
      } catch {
        // ignore invalid package.json
      }
    }
    if (existsSync(join(cwd, "Cargo.toml"))) return "cargo check";
    if (existsSync(join(cwd, "go.mod"))) return "go test ./...";
    if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "pytest.ini"))) return "pytest";
    return null;
  }

  async verifyTaskSnapshot(
    taskId: string,
    opts: { command?: string } = {}
  ): Promise<{
    snapshot: ReviewSnapshot | null;
    command: string;
    verifyKind: VerifyKind;
    exitCode: number;
    output: string;
    truncated: boolean;
    changedDuringVerify: boolean;
    artifactId: string;
    verificationStatus: VerificationStatus;
  }> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    this.assertNoUnconfirmedRun(taskId, "verify");

    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    const cwd = task.worktreePath ?? project?.rootPath;
    if (!cwd || !existsSync(cwd)) {
      throw new Error(`No accessible workspace directory for task ${taskId}`);
    }

    const command = opts.command?.trim() || this.detectDefaultVerifyCommand(cwd);
    if (!command) {
      throw new Error("未自动识别到可用的校验命令，请在命令框中指定要运行的校验命令（如 npm test）");
    }
    const verifyKind = classifyVerifyCommand(command);

    // Bind verification to live candidate snapshot when a Git worktree is present
    let snapshot: ReviewSnapshot | null = null;
    if (task.worktreePath && task.targetBranch && task.baseCommit && task.worktreeBranch) {
      snapshot = this.captureTaskSnapshot(taskId).snapshot;
    }

    const execRes = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        "/bin/zsh",
        ["-lc", command],
        { cwd, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const code = err && typeof (err as any).code === "number" ? (err as any).code : err ? 1 : 0;
          resolve({ exitCode: code, stdout: stdout ?? "", stderr: stderr ?? "" });
        }
      );
    });

    const combinedOutput = [execRes.stdout, execRes.stderr].filter(Boolean).join("\n").trim();

    // M1-04: Check whether workspace files mutated during verification
    let changedDuringVerify = false;
    if (snapshot && task.worktreePath && task.targetBranch && task.baseCommit && task.worktreeBranch) {
      const afterSnap = this.worktrees.captureCandidateSnapshot(this.getWorktreeRef(task));
      changedDuringVerify = afterSnap.candidateTreeHash !== snapshot.candidateTreeHash ||
        afterSnap.indexTreeHash !== snapshot.indexTreeHash || afterSnap.worktreeHead !== snapshot.worktreeHead;
    }

    const verificationStatus: VerificationStatus = changedDuringVerify
      ? "unverified"
      : execRes.exitCode === 0
        ? "verified_pass"
        : "failed";

    // Write FULL untrimmed output into verification_log artifact file
    const fullLogContent = [
      `source=harness_exec`,
      `kind=${verifyKind}`,
      `command=${command}`,
      `exit_code=${execRes.exitCode}`,
      `changed_during_verify=${changedDuringVerify}`,
      `status=${verificationStatus}`,
      "---",
      combinedOutput,
    ].join("\n");

    const logWrite = writeArtifactAtomic(
      join(this.artifactsDir, taskId, `verify_${Date.now()}.log`),
      fullLogContent
    );
    const artifact = this.store.createArtifact({
      taskId,
      artifactType: "verification_log",
      ...logWrite,
    });

    // Keep SQLite summary bounded with explicit truncation marker pointing to the full artifact
    const MAX_EVIDENCE_CHARS = 4000;
    const truncated = combinedOutput.length > MAX_EVIDENCE_CHARS;
    const bodyExcerpt = truncated
      ? `[日志已截断，完整输出见产物 ${artifact.id}]\n${combinedOutput.slice(-MAX_EVIDENCE_CHARS)}`
      : combinedOutput;

    const evidenceSummary = [
      `source=harness_exec`,
      `kind=${verifyKind}`,
      `command=${command}`,
      `exit_code=${execRes.exitCode}`,
      changedDuringVerify ? "note=校验期间工作区文件发生变化，需重新校验" : "",
      bodyExcerpt,
    ]
      .filter(Boolean)
      .join("\n");

    if (snapshot) {
      snapshot = this.store.updateReviewSnapshotVerification(
        snapshot.id,
        verificationStatus,
        evidenceSummary
      ).snapshot;
    }

    return {
      snapshot,
      command,
      verifyKind,
      exitCode: execRes.exitCode,
      output: combinedOutput,
      truncated,
      changedDuringVerify,
      artifactId: artifact.id,
      verificationStatus,
    };
  }

  /**
   * M1-01 + CR-02: Refuses archiving/removing a task that still has uncommitted edits,
   * unmerged commits on its task branch, or an unconfirmed active run.
   */
  completeTask(taskId: string): Task {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    this.assertNoUnconfirmedRun(taskId, "complete");

    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (project && task.worktreePath && task.worktreeBranch && task.targetBranch && task.baseCommit) {
      const wt = this.getWorktreeRef(task);
      const undelivered = this.worktrees.inspectUndeliveredWork(project.rootPath, wt);
      if (undelivered.hasAny) {
        const reasons: string[] = [];
        if (undelivered.hasUncommitted) reasons.push("工作区有未提交修改");
        if (undelivered.unmergedCommitCount > 0) reasons.push(`任务分支有 ${undelivered.unmergedCommitCount} 个未合并提交`);
        if (undelivered.hasCandidateDiff && reasons.length === 0) reasons.push("相对基线存在未交付文件差异");
        throw new Error(
          `该任务仍有未交付的代码成果（${reasons.join("、")}），已保留分支与工作区。请先「应用改动」「合并提交」或显式「放弃本次改动」。`
        );
      }

      // Genuinely zero undelivered work -> safe to remove empty worktree & branch
      this.worktrees.removeWorktree(project.rootPath, wt, { forceDiscard: false });
      this.store.clearWorktree(taskId, "completed_no_changes");
    }
    this.taskAllowPatterns.delete(taskId);
    return this.store.transitionTaskStatus(taskId, "archived", { reason: "user_completed" }).task;
  }

  inspectTaskUndelivered(taskId: string): UndeliveredSummary {
    const task = this.store.getTask(taskId);
    if (!task) {
      return {
        hasAny: false,
        hasUncommitted: false,
        unmergedCommitCount: 0,
        hasCandidateDiff: false,
        changedFileCount: 0,
        changedFiles: [],
        worktreeBranch: null,
        targetBranch: null,
      };
    }
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (!project || !task.worktreePath || !task.worktreeBranch || !task.targetBranch || !task.baseCommit) {
      return {
        hasAny: false,
        hasUncommitted: false,
        unmergedCommitCount: 0,
        hasCandidateDiff: false,
        changedFileCount: 0,
        changedFiles: [],
        worktreeBranch: task.worktreeBranch ?? null,
        targetBranch: task.targetBranch ?? null,
      };
    }
    const check = this.worktrees.inspectUndeliveredWork(project.rootPath, this.getWorktreeRef(task));
    return {
      hasAny: check.hasAny,
      hasUncommitted: check.hasUncommitted,
      unmergedCommitCount: check.unmergedCommitCount,
      hasCandidateDiff: check.hasCandidateDiff,
      changedFileCount: check.changedFiles.length,
      changedFiles: check.changedFiles,
      worktreeBranch: task.worktreeBranch,
      targetBranch: task.targetBranch,
    };
  }

  private formatUndeliveredReason(u: UndeliveredSummary): string {
    const reasons: string[] = [];
    if (u.changedFileCount > 0) reasons.push(`${u.changedFileCount} 个未交付改动文件`);
    else if (u.hasUncommitted) reasons.push("工作区有未提交修改");
    if (u.unmergedCommitCount > 0) reasons.push(`任务分支有 ${u.unmergedCommitCount} 个未合并提交`);
    if (u.hasCandidateDiff && reasons.length === 0) reasons.push("相对基线存在未交付文件差异");
    return reasons.join("、") || "存在未交付代码成果";
  }

  deleteTask(taskId: string, opts: { confirmDiscard?: boolean } = {}): boolean {
    const task = this.store.getTask(taskId);
    if (!task) return false;
    this.assertNoUnconfirmedRun(taskId, "delete");

    // U02: Protect undelivered code changes unless caller explicitly confirmed discard
    const undelivered = this.inspectTaskUndelivered(taskId);
    if (undelivered.hasAny && !opts.confirmDiscard) {
      throw new Error(
        `该任务仍有未交付的代码成果（${this.formatUndeliveredReason(undelivered)}），已保留分支与工作区。请先验收或显式确认丢弃后再删除。`
      );
    }

    this.taskAllowPatterns.delete(taskId);
    this.store.supersedePendingSupplements(taskId);
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (project && task.worktreePath && task.worktreeBranch) {
      try {
        this.worktrees.removeWorktree(
          project.rootPath,
          { taskId: task.id, worktreePath: task.worktreePath, worktreeBranch: task.worktreeBranch },
          { forceDiscard: Boolean(opts.confirmDiscard) }
        );
      } catch {
        // best-effort cleanup if worktree already removed manually
      }
    }
    return this.store.deleteTask(taskId);
  }

  discardTaskChanges(taskId: string, opts: { confirmDiscard?: boolean } = {}): void {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    this.assertNoUnconfirmedRun(taskId, "discard");

    // U02: Require explicit confirmation before destroying undelivered changes
    const undelivered = this.inspectTaskUndelivered(taskId);
    if (undelivered.hasAny && !opts.confirmDiscard) {
      throw new Error(
        `该任务仍有未交付的代码成果（${this.formatUndeliveredReason(undelivered)}），请二次确认后再放弃改动。`
      );
    }

    this.taskAllowPatterns.delete(taskId);
    this.store.supersedePendingSupplements(taskId);
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (project && task.worktreePath && task.worktreeBranch) {
      this.worktrees.removeWorktree(
        project.rootPath,
        { taskId: task.id, worktreePath: task.worktreePath, worktreeBranch: task.worktreeBranch },
        { forceDiscard: true }
      );
      this.store.clearWorktree(taskId, "user_discarded");
    }
    this.store.transitionTaskStatus(taskId, "cancelled", { reason: "user_discarded" });
  }

  async shutdownAll(): Promise<void> {
    const taskIds = Array.from(this.activeRuns.keys());
    await Promise.all(taskIds.map((id) => this.pauseTask(id, "daemon_shutdown")));
  }

  // ---------- Prompt Builders ----------

  private buildInitialPrompt(task: Task): string {
    const lines = [`Task Title: ${task.title}`, `Goal: ${task.goal}`];
    if (task.constraints.length > 0) {
      lines.push("Constraints:\n" + task.constraints.map((c) => `- ${c}`).join("\n"));
    }
    return lines.join("\n\n");
  }

  private buildHandoffBrief(task: Task, additionalInstruction?: string, prevRun?: Run | null): string {
    const lines = [
      "You are taking over an existing task in this workspace from a previous run/executor.",
      `Task Title: ${task.title}`,
      `Original Goal: ${task.goal}`,
    ];
    if (prevRun) {
      lines.push(
        `Previous Run: executor=${prevRun.executorId}${prevRun.modelId ? ` (${prevRun.modelId})` : ""}${
          prevRun.errorMessage ? ` | Stopped with error: ${prevRun.errorMessage.slice(0, 300)}` : ""
        }`
      );
      if (prevRun.resultSummary) {
        lines.push(`Previous Executor Summary (self-report, verify against disk):\n${prevRun.resultSummary.slice(0, 800)}`);
      }
    }
    if (task.constraints.length > 0) {
      lines.push("Constraints (MUST preserve):\n" + task.constraints.map((c) => `- ${c}`).join("\n"));
    }
    if (task.completedItems.length > 0) {
      lines.push("Completed Items:\n" + task.completedItems.map((c) => `- ${c}`).join("\n"));
    }
    if (task.nextStep && task.nextStep !== additionalInstruction && !additionalInstruction?.includes(task.nextStep)) {
      lines.push(`Next Step: ${task.nextStep}`);
    }
    const approvals = this.store.listApprovals(task.id);
    const rejectedOrExpired = approvals.filter(
      (a) => a.status === "rejected" || a.status === "cancelled_fail_closed" || a.status === "expired"
    );
    if (rejectedOrExpired.length > 0) {
      lines.push(
        "Unconfirmed / Rejected Operations (DO NOT blindly repeat without confirmation):\n" +
          rejectedOrExpired
            .slice(0, 5)
            .map((a) => `- [${a.status}] ${a.toolSummary}${a.rejectReason ? ` (${a.rejectReason})` : ""}`)
            .join("\n")
      );
    }
    if (task.worktreePath && task.targetBranch && task.baseCommit && task.worktreeBranch) {
      try {
        const snap = this.worktrees.captureCandidateSnapshot({
          taskId: task.id,
          targetBranch: task.targetBranch,
          baseCommit: task.baseCommit,
          worktreeBranch: task.worktreeBranch,
          worktreePath: task.worktreePath,
        });
        lines.push(
          `Observed Workspace Changes (verified vs ${snap.baseCommit.slice(0, 8)}): ${
            snap.changedFiles.length > 0 ? snap.changedFiles.join(", ") : "(no file changes yet)"
          }`
        );
      } catch {
        // ignore if non-git
      }
    }
    if (additionalInstruction) {
      lines.push(`New User Instruction: ${additionalInstruction}`);
    }
    lines.push("Preserve valid existing changes, verify your work, and report clearly what was verified vs unverified.");
    return lines.join("\n\n");
  }
}
