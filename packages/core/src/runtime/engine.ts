import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  narrowPermissionLevel,
  type AppendTaskInput,
  type Approval,
  type CreateProjectInput,
  type PermissionDecision,
  type PermissionLevel,
  type PermissionOutcome,
  type Project,
  type ReviewSnapshot,
  type Run,
  type StopEvidence,
  type Task,
  type TaskStatus,
  type VerificationStatus,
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
  handle: ExecutorRunHandle;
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
  permLevelOverride?: PermissionLevel;
  createdAt: string;
}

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

  private activeRuns = new Map<string, ActiveRunContext>(); // keyed by taskId
  private queuedSupplements = new Map<string, QueuedSupplement[]>(); // keyed by taskId
  private streamListeners = new Set<StreamDeltaListener>();

  constructor(opts: TaskRuntimeOptions) {
    this.store = opts.store;
    this.registry = opts.registry;
    this.artifactsDir = join(opts.dataDir, "artifacts");
    this.logsDir = join(opts.dataDir, "logs");
    mkdirSync(this.artifactsDir, { recursive: true });
    mkdirSync(this.logsDir, { recursive: true });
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

  /** T04: Recover any interrupted runs on Daemon boot without silently re-running. */
  recoverOnBoot(): Task[] {
    return this.store.recoverInterruptedRunsOnBoot((pid) => isProcessGroupAlive(pid));
  }

  // ---------- Projects ----------

  registerProject(input: CreateProjectInput): Project {
    const gitInfo = inspectGitRepo(input.rootPath);
    return this.store.createProject({
      ...input,
      isGitRepo: gitInfo.isGitRepo,
      defaultBranch: gitInfo.defaultBranch,
    });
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
    permLevel?: PermissionLevel;
    autoStart?: boolean;
  }): Promise<{ deduplicated: boolean; task: Task; run: Run | null }> {
    const project = input.projectId ? this.store.getProject(input.projectId) : null;
    const permLevel = input.permLevel ?? project?.defaultPermLevel ?? "worktree_write";
    const executorId = input.executorId ?? project?.defaultExecutorId ?? "agy-acp";

    const created = this.store.createTaskWithEvent({
      idempotencyKey: input.idempotencyKey,
      projectId: project?.id ?? null,
      title: input.title,
      goal: input.goal,
      constraints: input.constraints,
      permLevel,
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
      modelId: input.modelId,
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
      prompt: string;
      resumeSessionId?: string | null;
      permLevelOverride?: PermissionLevel;
    }
  ): Promise<Run> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const adapter = this.registry.get(opts.executorId);
    if (!adapter) throw new Error(`Unknown executor: ${opts.executorId}`);

    // B03: Task permission acts as strict ceiling; individual runs can narrow (e.g. read_only review step)
    const effectivePermLevel = narrowPermissionLevel(task.permLevel, opts.permLevelOverride);

    if (effectivePermLevel === "worktree_write" && !adapter.capabilities.worktreeWrite) {
      throw new Error(
        `Executor '${adapter.id}' does not declare worktreeWrite capability (cannot run writable step on task ${taskId})`
      );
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
    if (execCfg && this.countActiveRunsForExecutor(adapter.id) >= execCfg.maxConcurrency) {
      throw new Error(
        `Executor '${adapter.id}' reached max concurrency (${execCfg.maxConcurrency})`
      );
    }

    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    const cwd = task.worktreePath ?? project?.rootPath ?? process.cwd();
    const logFilePath = join(this.logsDir, `${taskId}-${Date.now()}.log`);

    const started = this.store.startRun(taskId, {
      executorId: adapter.id,
      modelId: opts.modelId ?? execCfg?.defaultModel ?? adapter.defaultModel,
      logFilePath,
    });
    const run = started.run;

    const pendingApprovalResolvers = new Map<string, (outcome: PermissionOutcome) => void>();

    const handle = await adapter.startRun({
      taskId,
      runId: run.id,
      cwd,
      prompt: opts.prompt,
      modelId: run.modelId,
      permLevel: effectivePermLevel,
      resumeSessionId: opts.resumeSessionId,
      logFilePath,
      onRuntimeInfo: (info) => {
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

    const ctx: ActiveRunContext = {
      taskId,
      runId: run.id,
      executorId: adapter.id,
      handle,
      pendingApprovalResolvers,
    };
    this.activeRuns.set(taskId, ctx);

    // Monitor completion asynchronously and enforce confirmed process-group exit
    handle.done
      .then(async (result) => {
        const stopEvidence = await handle.confirmStop();
        // Cancel any unresolved approval waiters for this run
        for (const resolver of pendingApprovalResolvers.values()) {
          resolver({ outcome: "cancelled", reason: "run_ended" });
        }
        pendingApprovalResolvers.clear();
        if (this.activeRuns.get(taskId)?.runId === run.id) {
          this.activeRuns.delete(taskId);
        }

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

          // Drain queued user supplements automatically once current run finishes cleanly
          const pending = this.queuedSupplements.get(taskId);
          if (pending && pending.length > 0) {
            this.queuedSupplements.delete(taskId);
            const combinedText = pending.map((p) => p.text).join("\n");
            const last = pending[pending.length - 1];
            const anyReadOnly = pending.some((p) => p.permLevelOverride === "read_only");
            void this.handoffOrResumeTask(taskId, {
              executorId: last.executorId,
              modelId: last.modelId,
              additionalInstruction: combinedText,
              permLevelOverride: anyReadOnly ? "read_only" : last.permLevelOverride,
            }).catch((err) => {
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

  // ---------- Two-Phase Stop: Pause / Cancel / Handoff (F02 & F04) ----------

  async stopActiveRun(taskId: string, nextStatus: "paused" | "cancelled", reason: string): Promise<StopEvidence | null> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const ctx = this.activeRuns.get(taskId);

    if (!ctx) {
      this.store.transitionTaskStatus(taskId, nextStatus, { reason });
      return null;
    }

    // Phase 1: mark stop_requested + send cooperative cancel + release any blocked approval waiter
    this.store.markRunStopRequested(ctx.runId, reason);
    for (const resolver of ctx.pendingApprovalResolvers.values()) {
      resolver({ outcome: "cancelled", reason: `task_${nextStatus}` });
    }
    ctx.pendingApprovalResolvers.clear();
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
  }

  async pauseTask(taskId: string, reason = "user_paused"): Promise<StopEvidence | null> {
    return this.stopActiveRun(taskId, "paused", reason);
  }

  async cancelTask(taskId: string, reason = "user_cancelled"): Promise<StopEvidence | null> {
    this.queuedSupplements.delete(taskId);
    return this.stopActiveRun(taskId, "cancelled", reason);
  }

  getQueuedSupplements(taskId: string): QueuedSupplement[] {
    return [...(this.queuedSupplements.get(taskId) ?? [])];
  }

  /**
   * Subagent-level Append / Supplement:
   * - Persists constraints (including auto-detected read-only / no-code-edit constraints) into Task Brief.
   * - Supports `mode="interrupt"` (stop current run cleanly and apply immediately) and `mode="queue"`
   *   (queue while running and auto-dispatch right after the current run finishes).
   */
  async appendInstruction(
    taskId: string,
    opts: AppendTaskInput
  ): Promise<{ task: Task; run: Run | null; queued: boolean; queuedSupplements: QueuedSupplement[] }> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    const inferredReadOnly = detectReadOnlyConstraint(opts.text);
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
      executorId: opts.executorId ?? null,
    });

    if (shouldQueue) {
      const list = this.queuedSupplements.get(taskId) ?? [];
      list.push({
        id: `q_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
        text: opts.text,
        executorId: opts.executorId,
        modelId: opts.modelId,
        permLevelOverride: effectivePermOverride,
        createdAt: new Date().toISOString(),
      });
      this.queuedSupplements.set(taskId, list);
      const refreshed = this.store.getTask(taskId)!;
      const activeRun = refreshed.activeRunId ? this.store.getRun(refreshed.activeRunId) : null;
      return {
        task: refreshed,
        run: activeRun,
        queued: true,
        queuedSupplements: this.getQueuedSupplements(taskId),
      };
    }

    // Interrupting supersedes any previously queued follow-ups so execution order stays clear
    this.queuedSupplements.delete(taskId);
    const run = await this.handoffOrResumeTask(taskId, {
      executorId: opts.executorId,
      modelId: opts.modelId,
      additionalInstruction: opts.text,
      permLevelOverride: effectivePermOverride,
    });
    return {
      task: this.store.getTask(taskId)!,
      run,
      queued: false,
      queuedSupplements: this.getQueuedSupplements(taskId),
    };
  }

  /**
   * F04: Resume or hand off a task to any executor using the independent Task Brief + real Worktree diff.
   * Refuses to proceed unless any previous active run is confirmed stopped.
   */
  async handoffOrResumeTask(
    taskId: string,
    opts: {
      executorId?: string;
      modelId?: string | null;
      additionalInstruction?: string;
      permLevelOverride?: PermissionLevel;
      forceFreshSession?: boolean;
    }
  ): Promise<Run> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    // Validate permission ceiling before stopping or dispatching (B03)
    const effectivePermLevel = narrowPermissionLevel(task.permLevel, opts.permLevelOverride);

    if (this.activeRuns.has(taskId)) {
      const stopEv = await this.pauseTask(taskId, "handoff_requested");
      if (stopEv && !stopEv.confirmed) {
        throw new Error(`Cannot hand off task ${taskId}: previous executor process group could not be confirmed stopped.`);
      }
    }

    const latestRuns = this.store.listRunsByTask(taskId);
    const prevRun = latestRuns[0] ?? null;
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    const targetExecutorId = opts.executorId ?? prevRun?.executorId ?? project?.defaultExecutorId ?? "agy-acp";
    const adapter = this.registry.get(targetExecutorId);
    if (!adapter) throw new Error(`Unknown executor: ${targetExecutorId}`);

    // B03: Re-evaluate session reuse when permission scope narrows or independent judgement is requested.
    const permissionNarrowed = effectivePermLevel !== task.permLevel;
    const canResumeNative =
      !opts.forceFreshSession &&
      !permissionNarrowed &&
      Boolean(prevRun?.externalSessionId) &&
      prevRun?.executorId === targetExecutorId &&
      adapter.capabilities.sessionResume;

    const prompt = canResumeNative
      ? opts.additionalInstruction ?? "Continue the task from where you left off."
      : this.buildHandoffBrief(this.store.getTask(taskId)!, opts.additionalInstruction);

    if (!canResumeNative) {
      // Persist handoff brief as an auditable artifact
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
          effectivePermLevel,
          forceFreshSession: Boolean(opts.forceFreshSession || permissionNarrowed),
        },
      });
    }

    return this.dispatchRun(taskId, {
      executorId: targetExecutorId,
      modelId: opts.modelId,
      prompt,
      resumeSessionId: canResumeNative ? prevRun!.externalSessionId : null,
      permLevelOverride: opts.permLevelOverride,
    });
  }

  // ---------- Preview Snapshot & Safe Merge (F03) ----------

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
      changedFiles: captured.changedFiles,
      diffArtifactId: diffArtifact.id,
      verificationStatus: opts.verificationStatus ?? "unverified",
      verificationEvidence: opts.verificationEvidence ?? null,
      executorSelfReport: opts.executorSelfReport ?? null,
    });

    return { snapshot, fullDiff: captured.fullDiff };
  }

  /**
   * Codex-style Apply: applies the reviewed snapshot patch directly to the local working tree
   * without creating a git commit, then cleans up the temporary worktree.
   */
  applyTaskSnapshot(taskId: string, snapshotId: string): SafeApplyResult {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (this.activeRuns.has(taskId)) {
      throw new Error(`Cannot apply task ${taskId} while an executor run is still active`);
    }
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (!project) throw new Error(`Task ${taskId} has no bound project`);

    const snapshot = this.store.getReviewSnapshot(snapshotId);
    if (!snapshot || snapshot.taskId !== taskId) {
      throw new Error(`ReviewSnapshot ${snapshotId} not found for task ${taskId}`);
    }

    const wt = this.getWorktreeRef(task);
    const result = this.worktrees.applyReviewedSnapshot(project.rootPath, wt, snapshot.candidateTreeHash);

    if (!result.applied) {
      const mergeStatus = result.reason === "apply_conflict" ? "conflict" : "rejected_stale";
      this.store.updateReviewSnapshotMerge(snapshot.id, mergeStatus, null, result.detail);
      return result;
    }

    this.store.updateReviewSnapshotMerge(snapshot.id, "applied", null);
    this.worktrees.removeWorktree(project.rootPath, wt, { forceDiscard: true });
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
    if (this.activeRuns.has(taskId)) {
      throw new Error(`Cannot merge task ${taskId} while an executor run is still active`);
    }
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
      commitMessage ?? `feat(${task.id}): ${task.title}`
    );

    if (!result.merged) {
      const mergeStatus = result.reason === "merge_conflict" ? "conflict" : "rejected_stale";
      this.store.updateReviewSnapshotMerge(snapshot.id, mergeStatus, null, result.detail);
      return result;
    }

    // F03: Cleanup worktree ONLY after merge succeeded
    this.store.updateReviewSnapshotMerge(snapshot.id, "merged", result.mergedCommit ?? null);
    this.worktrees.removeWorktree(project.rootPath, wt);
    this.store.clearWorktree(taskId, "merged_cleanly");
    this.store.transitionTaskStatus(taskId, "archived", {
      snapshotId: snapshot.id,
      mergedCommit: result.mergedCommit ?? null,
    });
    return result;
  }

  /**
   * T08: Runs a real verification command inside the task workspace and records an honest
   * `verified_pass` or `failed` verdict bound to the live candidate snapshot.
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
    exitCode: number;
    output: string;
    verificationStatus: VerificationStatus;
  }> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (this.activeRuns.has(taskId)) {
      throw new Error(`Cannot verify task ${taskId} while an executor run is still active`);
    }

    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    const cwd = task.worktreePath ?? project?.rootPath;
    if (!cwd || !existsSync(cwd)) {
      throw new Error(`No accessible workspace directory for task ${taskId}`);
    }

    const command = opts.command?.trim() || this.detectDefaultVerifyCommand(cwd);
    if (!command) {
      throw new Error("未自动识别到可用的校验命令，请在命令框中指定要运行的校验命令（如 npm test）");
    }

    // Bind verification to the live candidate snapshot when a Git worktree is present
    let snapshot: ReviewSnapshot | null = null;
    if (task.worktreePath && task.targetBranch && task.baseCommit && task.worktreeBranch) {
      snapshot = this.captureTaskSnapshot(taskId).snapshot;
    }

    const execRes = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        "/bin/zsh",
        ["-lc", command],
        { cwd, timeout: 120_000, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const code = err && typeof (err as any).code === "number" ? (err as any).code : err ? 1 : 0;
          resolve({ exitCode: code, stdout: stdout ?? "", stderr: stderr ?? "" });
        }
      );
    });

    const combinedOutput = [execRes.stdout, execRes.stderr].filter(Boolean).join("\n").trim();
    const verificationStatus: VerificationStatus = execRes.exitCode === 0 ? "verified_pass" : "failed";
    const evidenceText = `$ ${command}\nexit_code=${execRes.exitCode}\n${combinedOutput.slice(-4000)}`.trim();

    const logWrite = writeArtifactAtomic(
      join(this.artifactsDir, taskId, `verify_${Date.now()}.log`),
      evidenceText
    );
    this.store.createArtifact({
      taskId,
      artifactType: "verification_log",
      ...logWrite,
    });

    if (snapshot) {
      snapshot = this.store.updateReviewSnapshotVerification(snapshot.id, verificationStatus, evidenceText).snapshot;
    }

    return {
      snapshot,
      command,
      exitCode: execRes.exitCode,
      output: combinedOutput,
      verificationStatus,
    };
  }

  completeTask(taskId: string): Task {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (this.activeRuns.has(taskId)) {
      throw new Error(`Stop active run before completing task ${taskId}`);
    }
    // If an unused/clean worktree exists with zero uncommitted changes, remove it cleanly (F03 safe: forceDiscard=false)
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (project && task.worktreePath && task.worktreeBranch) {
      try {
        this.worktrees.removeWorktree(
          project.rootPath,
          { taskId: task.id, worktreePath: task.worktreePath, worktreeBranch: task.worktreeBranch },
          { forceDiscard: false }
        );
        this.store.clearWorktree(taskId, "completed_no_changes");
      } catch {
        // Keep worktree intact if it still has uncommitted changes
      }
    }
    return this.store.transitionTaskStatus(taskId, "archived", { reason: "user_completed" }).task;
  }

  deleteTask(taskId: string): boolean {
    const task = this.store.getTask(taskId);
    if (!task) return false;
    if (this.activeRuns.has(taskId)) {
      throw new Error(`Stop active run before deleting task ${taskId}`);
    }
    this.queuedSupplements.delete(taskId);
    const project = task.projectId ? this.store.getProject(task.projectId) : null;
    if (project && task.worktreePath && task.worktreeBranch) {
      try {
        this.worktrees.removeWorktree(
          project.rootPath,
          { taskId: task.id, worktreePath: task.worktreePath, worktreeBranch: task.worktreeBranch },
          { forceDiscard: true }
        );
      } catch {
        // best-effort cleanup if worktree already removed manually
      }
    }
    return this.store.deleteTask(taskId);
  }

  discardTaskChanges(taskId: string): void {
    this.queuedSupplements.delete(taskId);
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (this.activeRuns.has(taskId)) {
      throw new Error(`Stop active run before discarding task ${taskId}`);
    }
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

  private buildHandoffBrief(task: Task, additionalInstruction?: string): string {
    const lines = [
      "You are taking over an existing task in this workspace from a previous run/executor.",
      `Task Title: ${task.title}`,
      `Original Goal: ${task.goal}`,
    ];
    if (task.constraints.length > 0) {
      lines.push("Constraints:\n" + task.constraints.map((c) => `- ${c}`).join("\n"));
    }
    if (task.completedItems.length > 0) {
      lines.push("Completed Items:\n" + task.completedItems.map((c) => `- ${c}`).join("\n"));
    }
    if (task.nextStep) {
      lines.push(`Next Step: ${task.nextStep}`);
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
