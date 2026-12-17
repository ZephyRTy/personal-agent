import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  CommandRouter,
  CoreDaemonServer,
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
  isProcessGroupAlive,
  type AssistantBrain,
  type ExecutorAdapter,
  type ExecutorRunRequest,
} from "../src/index.ts";

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "baseline\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

interface RecordedDispatch {
  executorId: string;
  taskId: string;
  cwd: string;
  permLevel: string;
  approvalPolicy?: string;
  reasoningEffort?: string | null;
  resumeSessionId?: string | null;
}

function makeMockAdapter(
  id: string,
  calls: RecordedDispatch[],
  opts: {
    failOnce?: boolean;
    hang?: boolean;
    onStart?: (req: ExecutorRunRequest) => void | Promise<void>;
  } = {}
): ExecutorAdapter {
  let failedOnce = false;
  return {
    id,
    displayName: `mock-${id}`,
    defaultModel: "mock-model",
    capabilities: {
      streaming: true,
      approvalGate: true,
      cooperativeCancel: true,
      sessionResume: true,
      worktreeWrite: id !== "direct-llm",
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: "verified",
    },
    async checkHealth() {
      return { available: true, authenticated: true };
    },
    async startRun(req) {
      if (opts.failOnce && !failedOnce) {
        failedOnce = true;
        throw new Error("Simulated transient adapter failure");
      }
      calls.push({
        executorId: id,
        taskId: req.taskId,
        cwd: req.cwd,
        permLevel: req.permLevel,
        approvalPolicy: req.approvalPolicy,
        reasoningEffort: req.reasoningEffort,
        resumeSessionId: req.resumeSessionId,
      });
      await opts.onStart?.(req);
      let resolveDone!: () => void;
      const done = new Promise<any>((r) => {
        resolveDone = () =>
          r({
            stopReason: "cancelled",
            stopEvidence: {
              confirmed: true,
              cancelSent: true,
              method: "already_exited",
              exitCode: 0,
              exitSignal: null,
              confirmedAt: new Date().toISOString(),
            },
          });
      });
      return {
        done: opts.hang === false ? Promise.resolve({
          stopReason: "completed",
          resultSummary: "ok",
          stopEvidence: {
            confirmed: true,
            cancelSent: false,
            method: "already_exited",
            exitCode: 0,
            exitSignal: null,
            confirmedAt: new Date().toISOString(),
          },
        }) : done,
        requestCancel() {
          resolveDone();
        },
        async confirmStop() {
          resolveDone();
          return {
            confirmed: true,
            cancelSent: true,
            method: "already_exited",
            exitCode: 0,
            exitSignal: null,
            confirmedAt: new Date().toISOString(),
          };
        },
      };
    },
  };
}

test("M2-01: control resume keeps write access, reasoningEffort, and approvalPolicy across explicit, auto, and semantic paths", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-01-"));
  const plainDir = join(base, "plain");
  const gitDir = join(base, "repo");
  mkdirSync(plainDir, { recursive: true });
  initGitRepo(gitDir);

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  let semanticControlTargetId: string | undefined;
  const fakeBrain: AssistantBrain = {
    async decide() {
      return {
        intent: "control_task",
        control: "resume",
        targetTaskId: semanticControlTargetId,
        permLevel: "read_only",
        providerLabel: "fake-brain",
      };
    },
    async close() {},
  };
  const router = new CommandRouter(rt, undefined, fakeBrain);

  try {
    // 1. Plain dir paused writable task -> explicit control resume with read_only + effort + strict
    const plainProj = rt.registerProject({ rootPath: plainDir, name: "plain", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task: plainTask } = await rt.createAndStartTask({
      projectId: plainProj.id,
      title: "Plain A",
      goal: "Plain A",
      permLevel: "worktree_write",
      autoStart: false,
    });
    const r0 = store.startRun(plainTask.id, { executorId: "agy-acp" }).run;
    store.updateRunRuntimeInfo(r0.id, { pid: 999991, externalSessionId: "sess_writable_1" });
    rt.recoverOnBoot(() => false);

    const resExplicit = await router.handleCommand({
      idempotencyKey: "m2-01-explicit",
      projectId: plainProj.id,
      taskId: plainTask.id,
      text: "继续",
      permLevel: "read_only",
      reasoningEffort: "high",
      approvalPolicy: "strict",
    });
    assert.equal(resExplicit.action, "control_executed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].permLevel, "worktree_write");
    assert.equal(calls[0].reasoningEffort, "high");
    assert.equal(calls[0].approvalPolicy, "strict");
    assert.equal(calls[0].resumeSessionId, null, "Policy change must not reuse the previous session");

    await rt.pauseTask(plainTask.id);

    // 2. Git repo paused writable task -> auto-matched control resume with read_only
    const gitProj = rt.registerProject({ rootPath: gitDir, name: "repo", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task: gitTask } = await rt.createAndStartTask({
      projectId: gitProj.id,
      title: "Git B",
      goal: "Git B",
      permLevel: "worktree_write",
      autoStart: false,
    });
    store.transitionTaskStatus(gitTask.id, "paused", { reason: "user_paused" });

    const resAuto = await router.handleCommand({
      idempotencyKey: "m2-01-auto",
      projectId: gitProj.id,
      text: "继续",
      permLevel: "read_only",
      reasoningEffort: "medium",
    });
    assert.equal(resAuto.action, "control_executed");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].taskId, gitTask.id);
    assert.equal(calls[1].permLevel, "worktree_write");
    assert.equal(calls[1].reasoningEffort, "medium");

    await rt.pauseTask(gitTask.id);

    // 3. Semantic brain control_task path with read_only
    semanticControlTargetId = gitTask.id;
    const resSemantic = await router.handleCommand({
      idempotencyKey: "m2-01-semantic",
      projectId: gitProj.id,
      text: "帮我接着看下刚才那个任务，但千万别改代码",
    });
    assert.equal(resSemantic.action, "control_executed");
    assert.equal(calls.length, 3);
    assert.equal(calls[2].permLevel, "worktree_write");
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("M2-02: real-path directory write lock covers persisted stop_unconfirmed, symlink aliases, re-registered projects, and releases after exit", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-02-"));
  const plainDir = join(base, "plain");
  const symlinkDir = join(base, "plain-alias");
  const otherDir = join(base, "other");
  mkdirSync(plainDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  symlinkSync(plainDir, symlinkDir);

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  const sleeper = spawn("sleep", ["15"], { detached: true, stdio: "ignore" });
  await once(sleeper, "spawn");

  try {
    const projA = rt.registerProject({ rootPath: plainDir, name: "plainA", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const projAlias = rt.registerProject({ rootPath: symlinkDir, name: "plainAlias", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const projOther = rt.registerProject({ rootPath: otherDir, name: "other", scopePartition: "work", defaultExecutorId: "agy-acp" });

    const { task: taskA } = await rt.createAndStartTask({
      projectId: projA.id,
      title: "Writer A",
      goal: "Writer A",
      permLevel: "worktree_write",
      autoStart: false,
    });
    const runA = store.startRun(taskA.id, { executorId: "agy-acp" }).run;
    store.updateRunRuntimeInfo(runA.id, { pid: sleeper.pid! });

    // Reboot recovery with live PID -> stop_unconfirmed
    rt.recoverOnBoot();
    assert.equal(rt.getTaskRecoveryInfo(taskA.id).kind, "stop_unconfirmed");

    // 1. Second writer in SAME project must be rejected
    await assert.rejects(
      () =>
        rt.createAndStartTask({
          projectId: projA.id,
          title: "Writer B",
          goal: "Writer B",
          permLevel: "worktree_write",
          autoStart: true,
        }),
      /目录写互斥冲突/
    );

    // 2. Second writer via SYMLINK ALIAS project must ALSO be rejected
    await assert.rejects(
      () =>
        rt.createAndStartTask({
          projectId: projAlias.id,
          title: "Writer Alias",
          goal: "Writer Alias",
          permLevel: "worktree_write",
          autoStart: true,
        }),
      /目录写互斥冲突/
    );
    assert.equal(calls.length, 0);

    await assert.rejects(() => rt.createAndStartTask({
      projectId: projA.id,
      title: "Reader C",
      goal: "Reader C",
      permLevel: "read_only",
      autoStart: true,
    }), /目录写互斥冲突/);
    assert.equal(calls.length, 0);

    // 4. Writable task in a DIFFERENT directory IS allowed
    const otherRes = await rt.createAndStartTask({
      projectId: projOther.id,
      title: "Writer Other",
      goal: "Writer Other",
      permLevel: "worktree_write",
      autoStart: true,
    });
    assert.equal(otherRes.task.status, "running");
    assert.equal(calls.length, 1);

    // 5. Terminate orphan process group, recheck -> lock released -> same-dir writer now succeeds!
    process.kill(-sleeper.pid!, "SIGKILL");
    const deadline = Date.now() + 3000;
    while (isProcessGroupAlive(sleeper.pid!) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const recheck = rt.recheckUnconfirmedStop(taskA.id);
    assert.equal(recheck.confirmed, true);

    const writerAfterExit = await rt.createAndStartTask({
      projectId: projA.id,
      title: "Writer After Exit",
      goal: "Writer After Exit",
      permLevel: "worktree_write",
      autoStart: true,
    });
    assert.equal(writerAfterExit.task.status, "running");
    assert.equal(calls.length, 2);
  } finally {
    if (sleeper.pid && isProcessGroupAlive(sleeper.pid)) {
      try {
        process.kill(-sleeper.pid, "SIGKILL");
      } catch {}
    }
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("M2-03: concurrent identical handoff idempotencyKey coalesces to 1 run, rejects conflicting targets, survives restart, and recovers after failure", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-03-"));
  const repoDir = join(base, "repo");
  initGitRepo(repoDir);

  const dbPath = join(base, "harness.db");
  const store = new HarnessStore(dbPath);
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  registry.register(makeMockAdapter("codex-exec", calls, { failOnce: true }));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  try {
    const proj = rt.registerProject({ rootPath: repoDir, name: "repo", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task: taskA } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Task A",
      goal: "Task A",
      autoStart: false,
    });
    const { task: taskB } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Task B",
      goal: "Task B",
      autoStart: false,
    });

    // 1. Concurrent identical key -> strictly 1 dispatch, same Run returned to both
    const [r1, r2] = await Promise.all([
      rt.handoffOrResumeTask(taskA.id, { executorId: "agy-acp", idempotencyKey: "handoff-same-1" }),
      rt.handoffOrResumeTask(taskA.id, { executorId: "agy-acp", idempotencyKey: "handoff-same-1" }),
    ]);
    assert.equal(r1.id, r2.id);
    assert.equal(calls.length, 1);

    // 2. Same key with DIFFERENT target task or executor -> explicit conflict rejection
    await assert.rejects(
      () => rt.handoffOrResumeTask(taskB.id, { executorId: "agy-acp", idempotencyKey: "handoff-same-1" }),
      /conflicts/
    );
    await assert.rejects(
      () => rt.handoffOrResumeTask(taskA.id, { executorId: "codex-exec", idempotencyKey: "handoff-same-1" }),
      /conflicts/
    );

    // 3. Replay after simulated restart (fresh TaskRuntimeEngine on same SQLite DB) -> returns exact run, no new start
    await rt.pauseTask(taskA.id);
    const rt2 = new TaskRuntimeEngine({ dataDir: base, store, registry });
    const replayed = await rt2.handoffOrResumeTask(taskA.id, { executorId: "agy-acp", idempotencyKey: "handoff-same-1" });
    assert.equal(replayed.id, r1.id);
    assert.equal(calls.length, 1);

    // 4. Failed attempt releases key so retry with the SAME key succeeds
    await assert.rejects(
      () => rt2.handoffOrResumeTask(taskB.id, { executorId: "codex-exec", idempotencyKey: "handoff-retry-key" }),
      /Simulated transient adapter failure/
    );
    const recoveredRun = await rt2.handoffOrResumeTask(taskB.id, {
      executorId: "codex-exec",
      idempotencyKey: "handoff-retry-key",
    });
    assert.equal(recoveredRun.executorId, "codex-exec");
    assert.equal(calls.length, 2);
    await rt2.shutdownAll();
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("M2-04: cross-project explicit and semantic targets require disambiguation while global mode permits explicit targeting", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-04-"));
  const dirA = join(base, "projA");
  const dirB = join(base, "projB");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  let brainTargetId: string | undefined;
  const fakeBrain: AssistantBrain = {
    async decide() {
      return {
        intent: "append_task",
        targetTaskId: brainTargetId,
        providerLabel: "fake-brain",
      };
    },
    async close() {},
  };
  const router = new CommandRouter(rt, undefined, fakeBrain);

  try {
    const projA = rt.registerProject({ rootPath: dirA, name: "projA", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const projB = rt.registerProject({ rootPath: dirB, name: "projB", scopePartition: "work", defaultExecutorId: "agy-acp" });

    const { task: taskA } = await rt.createAndStartTask({
      projectId: projA.id,
      title: "Task in A",
      goal: "Task in A",
      permLevel: "read_only",
      autoStart: false,
    });
    store.transitionTaskStatus(taskA.id, "paused", { reason: "user_paused" });

    // 1. Control resume in Project B targeting Project A's taskId -> disambiguation_required, Task A untouched
    const ctrlConflict = await router.handleCommand({
      idempotencyKey: "m2-04-ctrl",
      projectId: projB.id,
      taskId: taskA.id,
      text: "继续",
    });
    assert.equal(ctrlConflict.action, "disambiguation_required");
    assert.equal(store.getTask(taskA.id)?.status, "paused");
    assert.equal(calls.length, 0);

    // 2. Explicit supplement in Project B targeting Project A's taskId -> disambiguation_required, Task A untouched
    const suppConflict = await router.handleCommand({
      idempotencyKey: "m2-04-supp",
      projectId: projB.id,
      taskId: taskA.id,
      text: "补充一条说明",
    });
    assert.equal(suppConflict.action, "disambiguation_required");
    assert.equal(store.getTask(taskA.id)?.status, "paused");
    assert.equal(calls.length, 0);

    // 3. Semantic append_task returning Project A's taskId while user is in Project B -> disambiguation_required
    brainTargetId = taskA.id;
    const semConflict = await router.handleCommand({
      idempotencyKey: "m2-04-sem",
      projectId: projB.id,
      text: "顺便看看这个细节",
    });
    assert.equal(semConflict.action, "disambiguation_required");
    assert.equal(store.getTask(taskA.id)?.status, "paused");
    assert.equal(calls.length, 0);

    // 4. Global mode (no projectId) explicitly targeting Task A -> allowed!
    const globalRes = await router.handleCommand({
      idempotencyKey: "m2-04-global",
      taskId: taskA.id,
      text: "继续",
    });
    assert.equal(globalRes.action, "control_executed");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].taskId, taskA.id);
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("M2-05: missing-PID subprocess run stays stop_unconfirmed across boot, recheck, and cancel; direct-llm confirms exited; live PID refuses manual override", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-05-"));
  const dir = join(base, "plain");
  mkdirSync(dir, { recursive: true });

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  registry.register(makeMockAdapter("direct-llm", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  try {
    const proj = rt.registerProject({ rootPath: dir, name: "plain", scopePartition: "work", defaultExecutorId: "agy-acp" });

    // A. Subprocess executor without recorded PID
    const { task: subTask } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Unknown PID Subprocess",
      goal: "Unknown PID",
      autoStart: false,
    });
    const subRun = store.startRun(subTask.id, { executorId: "agy-acp" }).run;

    // B. Non-subprocess direct-llm executor without PID
    const { task: llmTask } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Direct LLM",
      goal: "Direct LLM",
      permLevel: "read_only",
      autoStart: false,
    });
    const llmRun = store.startRun(llmTask.id, { executorId: "direct-llm" }).run;

    // C. Known live PID subprocess
    const { task: liveTask } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Live PID",
      goal: "Live PID",
      autoStart: false,
    });
    const liveRun = store.startRun(liveTask.id, { executorId: "agy-acp" }).run;
    store.updateRunRuntimeInfo(liveRun.id, { pid: 424242 });

    rt.recoverOnBoot((pid) => pid === 424242);

    // Check A: MUST be stop_unconfirmed with pid_unknown
    const infoA = rt.getTaskRecoveryInfo(subTask.id);
    assert.equal(infoA.kind, "stop_unconfirmed");
    assert.equal(infoA.stopUnconfirmedReason, "pid_unknown");
    assert.equal(store.getRun(subRun.id)?.stopEvidence?.method, "pid_unknown");

    // Recheck without forceManualConfirm MUST NOT unlock
    const recheckDefault = rt.recheckUnconfirmedStop(subTask.id);
    assert.equal(recheckDefault.confirmed, false);
    assert.equal(recheckDefault.reason, "pid_unknown");

    // Cancel and handoff MUST NOT silently unlock
    await assert.rejects(() => rt.cancelTask(subTask.id), /unknown PID/);
    await assert.rejects(() => rt.handoffOrResumeTask(subTask.id, {}), /stop_state='stop_requested'/);

    // Explicit manual confirmation unlocks with method='manual_confirm'
    const manualUnlock = rt.recheckUnconfirmedStop(subTask.id, undefined, { forceManualConfirm: true });
    assert.equal(manualUnlock.confirmed, true);
    assert.equal(store.getRun(subRun.id)?.stopEvidence?.method, "manual_confirm");
    // TK-01: the earlier cancellation survives an unknown PID and is applied on safe unlock.
    assert.equal(store.getTask(subTask.id)?.status,"cancelled");
    assert.equal(rt.getTaskRecoveryInfo(subTask.id).kind, "none");
    await assert.rejects(rt.handoffOrResumeTask(subTask.id,{}),/已取消/);

    // Check B: direct-llm cleanly confirmed via no_subprocess_executor
    assert.equal(rt.getTaskRecoveryInfo(llmTask.id).kind, "interrupted_resumable");
    assert.equal(store.getRun(llmRun.id)?.stopEvidence?.method, "no_subprocess_executor");

    // Check C: Known live PID MUST refuse even forceManualConfirm=true
    const liveAttempt = rt.recheckUnconfirmedStop(liveTask.id, () => true, { forceManualConfirm: true });
    assert.equal(liveAttempt.confirmed, false);
    assert.equal(liveAttempt.alive, true);
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("M2-06: CLI port conflict and same-dataDir lock refusal perform zero DB mutation; candidate launcher rejects stable dir/port", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-06-"));
  const dataDir = join(base, "data");
  const plainDir = join(base, "plain");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });

  const cliPath = resolve(process.cwd(), "src/cli.ts");
  // Run from a clean snapshot even when the developer has already built the desktop.
  mkdirSync(join(base, "scripts"));
  const launcherPath = join(base, "scripts/launch-candidate.mjs");
  writeFileSync(launcherPath, readFileSync(resolve(process.cwd(), "../../scripts/launch-candidate.mjs")));
  const store = new HarnessStore(join(dataDir, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir, store, registry });

  const sleeper = spawn("sleep", ["15"], { detached: true, stdio: "ignore" });
  await once(sleeper, "spawn");

  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const occupiedPort = (listener.address() as any).port as number;

  let daemonChild: ReturnType<typeof spawn> | null = null;
  try {
    const proj = rt.registerProject({ rootPath: plainDir, name: "plain", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Active Before Conflict",
      goal: "Active",
      autoStart: false,
    });
    const run = store.startRun(task.id, { executorId: "agy-acp" }).run;
    store.updateRunRuntimeInfo(run.id, { pid: sleeper.pid! });
    const { approval } = store.createApproval({
      taskId: task.id,
      runId: run.id,
      externalRequestId: "apr_live_1",
      toolName: "shell",
      toolSummary: "npm test",
      toolArgs: {},
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });

    // 1. Port conflict: CLI exits 1 with EADDRINUSE and leaves task, run, approval, and PID 100% untouched
    const statusBeforeConflict = store.getTask(task.id)?.status;
    assert.equal(statusBeforeConflict, "needs_input");
    const cliConflict = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", cliPath], {
      env: { ...process.env, HARNESS_DATA_DIR: dataDir, HARNESS_PORT: String(occupiedPort) },
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(cliConflict.status, 1);
    assert.match(cliConflict.stderr, /EADDRINUSE/);
    assert.equal(store.getTask(task.id)?.status, statusBeforeConflict);
    assert.equal(store.getRun(run.id)?.stopState, "running");
    assert.equal(store.getRun(run.id)?.pid, sleeper.pid);
    assert.equal(store.getApproval(approval.id)?.status, "pending");

    // 2. Same dataDir, DIFFERENT port: start real CLI #1, then spawn CLI #2 on same dir + different port -> DATA_DIR_LOCKED
    const dataDir2 = join(base, "data2");
    mkdirSync(dataDir2, { recursive: true });
    daemonChild = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", cliPath], {
      env: { ...process.env, HARNESS_DATA_DIR: dataDir2, HARNESS_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = "";
      daemonChild!.stdout?.on("data", (d) => {
        buf += d.toString();
        if (buf.includes("Core Daemon listening")) resolveReady();
      });
      daemonChild!.once("exit", (code) => rejectReady(new Error(`daemon1 exited early: ${code}`)));
    });

    const cliDupDir = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", cliPath], {
      env: { ...process.env, HARNESS_DATA_DIR: dataDir2, HARNESS_PORT: "0" },
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(cliDupDir.status, 1);
    assert.match(cliDupDir.stderr, /DATA_DIR_LOCKED/);

    // 3. Candidate launcher refuses Stable default dataDir or port 4789
    const stableDir = join(homedir(), "Library", "Application Support", "personal-agent-harness");
    const candStableDir = spawnSync(process.execPath, [launcherPath], {
      env: { ...process.env, HARNESS_DATA_DIR: stableDir, HARNESS_PORT: "4795" },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(candStableDir.status, 1);
    assert.match(candStableDir.stderr, /Refusing to start/);

    const candStablePort = spawnSync(process.execPath, [launcherPath], {
      env: { ...process.env, HARNESS_DATA_DIR: join(base, "cand-ok"), HARNESS_PORT: "4789" },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(candStablePort.status, 1);
    assert.match(candStablePort.stderr, /Refusing to start: HARNESS_PORT=4789/);
    assert.equal(existsSync(join(base, "cand-ok")), false);
    const missing = spawnSync(process.execPath, [launcherPath], {
      env: { ...process.env, HARNESS_DATA_DIR: join(base, "cand-ok"), HARNESS_PORT: "4795" },
      encoding: "utf8",
    });
    assert.match(missing.stderr, /Missing built desktop bundle/);
  } finally {
    daemonChild?.kill("SIGTERM");
    listener.close();
    if (sleeper.pid && isProcessGroupAlive(sleeper.pid)) {
      try {
        process.kill(-sleeper.pid, "SIGKILL");
      } catch {}
    }
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("M2-07: active policy tightening from full_auto or Codex strict refuses silent in-place claim and supports pause_and_apply", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-07-"));
  const repoDir = join(base, "repo");
  initGitRepo(repoDir);

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  registry.register(makeMockAdapter("codex-exec", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt);
  const server = new CoreDaemonServer({ runtime: rt, router, port: 0 });
  await server.start();

  try {
    const proj = rt.registerProject({
      rootPath: repoDir,
      name: "repo",
      scopePartition: "work",
      defaultExecutorId: "agy-acp",
      defaultApprovalPolicy: "full_auto",
    });

    // 1. Active AGY run in full_auto -> HTTP PATCH auto returns 409 POLICY_REQUIRES_PAUSE
    const { task: agyTask } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "AGY Full Auto",
      goal: "AGY Full Auto",
      executorId: "agy-acp",
      approvalPolicy: "full_auto",
      autoStart: true,
    });

    const resp409 = await fetch(`${server.baseUrl}/api/tasks/${agyTask.id}/policy`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${server.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ approvalPolicy: "strict" }),
    });
    assert.equal(resp409.status, 409);
    const body409 = (await resp409.json()) as any;
    assert.equal(body409.code, "POLICY_REQUIRES_PAUSE");
    assert.equal(store.getTask(agyTask.id)?.approvalPolicy, "full_auto");

    // pause_and_apply pauses run, confirms stop, and updates policy cleanly
    const respPause = await fetch(`${server.baseUrl}/api/tasks/${agyTask.id}/policy`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${server.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ approvalPolicy: "strict", applyMode: "pause_and_apply" }),
    });
    assert.equal(respPause.status, 200);
    const bodyPause = (await respPause.json()) as any;
    assert.equal(bodyPause.pausedForPolicyChange, true);
    assert.equal(bodyPause.task.status, "paused");
    assert.equal(bodyPause.task.approvalPolicy, "strict");

    // 2. Active Codex run in on_request -> auto_workspace works in-place, strict requires pause
    const { task: codexTask } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Codex On Request",
      goal: "Codex On Request",
      executorId: "codex-exec",
      approvalPolicy: "on_request",
      autoStart: true,
    });
    const inPlace = await rt.changeTaskApprovalPolicy(codexTask.id, "auto_workspace", "auto");
    assert.equal(inPlace.effectiveImmediately, true);
    assert.equal(inPlace.task.approvalPolicy, "auto_workspace");

    await assert.rejects(
      () => rt.changeTaskApprovalPolicy(codexTask.id, "strict", "auto"),
      (err: any) => err?.code === "POLICY_REQUIRES_PAUSE"
    );
    const codexPaused = await rt.changeTaskApprovalPolicy(codexTask.id, "strict", "pause_and_apply");
    assert.equal(codexPaused.pausedForPolicyChange, true);
    assert.equal(codexPaused.task.approvalPolicy, "strict");
    assert.equal(codexPaused.task.status, "paused");
  } finally {
    await rt.shutdownAll();
    await server.stop();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R1: queued supplements persist approvalPolicy, merge to strictest on auto-drain/restart/retry, and never alter active Run 1", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-r1-"));
  const repoDir = join(base, "repo");
  initGitRepo(repoDir);

  const dbPath = join(base, "harness.db");
  const store = new HarnessStore(dbPath);
  const calls: Array<{ req: ExecutorRunRequest; finish: () => void }> = [];
  let failOnCallIndex = -1;
  const registry = new ExecutorRegistry();
  registry.register({
    id: "agy-acp",
    displayName: "mock-agy",
    defaultModel: "mock",
    capabilities: {
      streaming: true,
      approvalGate: true,
      cooperativeCancel: true,
      sessionResume: true,
      worktreeWrite: true,
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: "verified",
    },
    async checkHealth() {
      return { available: true, authenticated: true };
    },
    async startRun(req) {
      const idx = calls.length;
      if (idx === failOnCallIndex) {
        failOnCallIndex = -1;
        throw new Error("Simulated Run 2 transient startup failure");
      }
      const { promise: done, resolve: resolveDone } = Promise.withResolvers<any>();
      const ev = {
        confirmed: true,
        cancelSent: false,
        method: "already_exited" as const,
        exitCode: 0,
        exitSignal: null,
        confirmedAt: new Date().toISOString(),
      };
      calls.push({
        req,
        finish: () => resolveDone({ stopReason: "completed", summary: "ok", stopEvidence: ev }),
      });
      return {
        done,
        requestCancel() {
          resolveDone({ stopReason: "cancelled", summary: "", stopEvidence: { ...ev, cancelSent: true } });
        },
        async confirmStop() {
          return ev;
        },
      };
    },
  });

  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt);

  try {
    const proj = rt.registerProject({
      rootPath: repoDir,
      name: "repo",
      scopePartition: "work",
      defaultExecutorId: "agy-acp",
      defaultApprovalPolicy: "full_auto",
    });

    // 1. Start full_auto Run 1, queue mixed policies (full_auto + strict) -> Run 1 stays full_auto, auto-drain Run 2 gets strict
    const { task } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "R1 Queue",
      goal: "Initial",
      permLevel: "worktree_write",
      approvalPolicy: "full_auto",
      autoStart: true,
    });
    assert.equal(calls[0].req.approvalPolicy, "full_auto");

    const q1 = await router.handleCommand({
      idempotencyKey: "r1-q1",
      projectId: proj.id,
      taskId: task.id,
      text: "补充一：继续放宽",
      approvalPolicy: "full_auto",
    });
    const q2 = await router.handleCommand({
      idempotencyKey: "r1-q2",
      projectId: proj.id,
      taskId: task.id,
      text: "补充二：补充单元测试并严格审批",
      approvalPolicy: "strict",
    });
    assert.equal(q1.action === "task_appended" && q1.queued, true);
    assert.equal(q2.action === "task_appended" && q2.queued, true);
    // Active Run 1's task policy MUST NOT be retroactively mutated while Run 1 is running
    assert.equal(store.getTask(task.id)?.approvalPolicy, "full_auto");

    // Finish Run 1 -> auto-drain consumes both supplements with strictest policy ("strict")
    calls[0].finish();
    for (let i = 0; i < 100 && calls.length < 2; i += 1) await wait(10);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].req.approvalPolicy, "strict");

    // 2. Restart persistence + startup failure retry retains queued strict policy
    const { task: task2 } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "R1 Restart Retry",
      goal: "Initial 2",
      permLevel: "worktree_write",
      approvalPolicy: "full_auto",
      autoStart: true,
    });
    await router.handleCommand({
      idempotencyKey: "r1-q3",
      projectId: proj.id,
      taskId: task2.id,
      text: "重启后也必须严格审批",
      approvalPolicy: "strict",
    });
    await rt.pauseTask(task2.id);

    // Fresh runtime over same SQLite DB simulates restart; first resume fails -> queue preserved -> retry gets strict!
    const rt2 = new TaskRuntimeEngine({ dataDir: base, store, registry });
    failOnCallIndex = calls.length;
    await assert.rejects(() => rt2.handoffOrResumeTask(task2.id, {}), /Simulated Run 2 transient startup failure/);
    assert.equal(rt2.getQueuedSupplements(task2.id).length, 1);
    assert.equal(rt2.getQueuedSupplements(task2.id)[0].approvalPolicy, "strict");

    await rt2.handoffOrResumeTask(task2.id, {});
    assert.equal(calls[calls.length - 1].req.approvalPolicy, "strict");
    await rt2.shutdownAll();
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R2: project removal & re-registration (including symlink alias) preserve real-path write lock via persisted runs.cwd", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-r2-"));
  const plainDir = join(base, "plain");
  const aliasDir = join(base, "plain-alias");
  const unrelatedDir = join(base, "unrelated");
  mkdirSync(plainDir, { recursive: true });
  mkdirSync(unrelatedDir, { recursive: true });
  symlinkSync(plainDir, aliasDir);

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  const sleeper = spawn("sleep", ["20"], { detached: true, stdio: "ignore" });
  await once(sleeper, "spawn");

  try {
    const projA = rt.registerProject({ rootPath: plainDir, name: "A", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task: taskA } = await rt.createAndStartTask({
      projectId: projA.id,
      title: "Writer A",
      goal: "Writer A",
      permLevel: "worktree_write",
      autoStart: false,
    });
    const runA = store.startRun(taskA.id, { executorId: "agy-acp" }).run;
    store.updateRunRuntimeInfo(runA.id, { pid: sleeper.pid! });
    rt.recoverOnBoot();
    assert.equal(rt.getTaskRecoveryInfo(taskA.id).kind, "stop_unconfirmed");

    // 1. runtime.deleteProject refuses removing a project with an unconfirmed writable run
    assert.throws(() => rt.deleteProject(projA.id), /无法移除项目/);

    // 2. Even if deleted directly via store.deleteProject, persisted runs.cwd STILL blocks re-registered same path & symlink alias!
    assert.equal(store.deleteProject(projA.id), true);
    const projB = rt.registerProject({ rootPath: plainDir, name: "B", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const projAlias = rt.registerProject({ rootPath: aliasDir, name: "Alias", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const projUnrelated = rt.registerProject({ rootPath: unrelatedDir, name: "Unrelated", scopePartition: "work", defaultExecutorId: "agy-acp" });

    await assert.rejects(
      () => rt.createAndStartTask({ projectId: projB.id, title: "B", goal: "B", permLevel: "worktree_write", autoStart: true }),
      /目录写互斥冲突/
    );
    await assert.rejects(
      () => rt.createAndStartTask({ projectId: projAlias.id, title: "Alias", goal: "Alias", permLevel: "worktree_write", autoStart: true }),
      /目录写互斥冲突/
    );
    assert.equal(calls.length, 0);

    // 3. Unrelated directory is unaffected
    const unrelatedRes = await rt.createAndStartTask({
      projectId: projUnrelated.id,
      title: "Unrelated",
      goal: "Unrelated",
      permLevel: "worktree_write",
      autoStart: true,
    });
    assert.equal(unrelatedRes.task.status, "running");
    assert.equal(calls.length, 1);

    // 4. Once orphan exits & recheck confirms -> projB write succeeds!
    process.kill(-sleeper.pid!, "SIGKILL");
    const deadline = Date.now() + 3000;
    while (isProcessGroupAlive(sleeper.pid!) && Date.now() < deadline) await wait(50);
    assert.equal(rt.recheckUnconfirmedStop(taskA.id).confirmed, true);

    const bAfterExit = await rt.createAndStartTask({
      projectId: projB.id,
      title: "B after exit",
      goal: "B after exit",
      permLevel: "worktree_write",
      autoStart: true,
    });
    assert.equal(bAfterExit.task.status, "running");
    assert.equal(calls.length, 2);
  } finally {
    if (sleeper.pid && isProcessGroupAlive(sleeper.pid)) {
      try {
        process.kill(-sleeper.pid, "SIGKILL");
      } catch {}
    }
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R3: concurrent identical CommandRouter resume (explicit, auto, semantic) coalesces to 1 dispatch with consistent receipts", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-r3-"));
  const dir = join(base, "plain");
  mkdirSync(dir, { recursive: true });

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(
    makeMockAdapter("agy-acp", calls, {
      onStart: async () => {
        await wait(40);
      },
    })
  );
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  let semTarget = "";
  const brain: AssistantBrain = {
    async decide() {
      return { intent: "control_task", control: "resume", targetTaskId: semTarget, providerLabel: "fake" };
    },
    async close() {},
  };
  const router = new CommandRouter(rt, undefined, brain);

  try {
    const proj = rt.registerProject({ rootPath: dir, name: "plain", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "T",
      goal: "T",
      permLevel: "worktree_write",
      autoStart: false,
    });
    const run = store.startRun(task.id, { executorId: "agy-acp" }).run;
    store.updateRunRuntimeInfo(run.id, { pid: 999991 });
    rt.recoverOnBoot(() => false);

    // 1. Concurrent explicit target resume
    const [a1, a2] = await Promise.all([
      router.handleCommand({ idempotencyKey: "r3-explicit", projectId: proj.id, taskId: task.id, text: "继续" }),
      router.handleCommand({ idempotencyKey: "r3-explicit", projectId: proj.id, taskId: task.id, text: "继续" }),
    ]);
    assert.equal(calls.length, 1);
    assert.equal(a1.action, "control_executed");
    assert.equal(a2.action, "control_executed");

    // Post-completion replay with same key returns deduplicated cached result without starting another run
    const replay = await router.handleCommand({ idempotencyKey: "r3-explicit", projectId: proj.id, taskId: task.id, text: "继续" });
    assert.equal(replay.deduplicated, true);
    assert.equal(calls.length, 1);

    // 2. Concurrent auto-matched resume
    await rt.pauseTask(task.id);
    const [b1, b2] = await Promise.all([
      router.handleCommand({ idempotencyKey: "r3-auto", projectId: proj.id, text: "继续" }),
      router.handleCommand({ idempotencyKey: "r3-auto", projectId: proj.id, text: "继续" }),
    ]);
    assert.equal(calls.length, 2);
    assert.equal(b1.action, "control_executed");
    assert.equal(b2.action, "control_executed");

    // 3. Concurrent semantic control resume
    await rt.pauseTask(task.id);
    semTarget = task.id;
    const [c1, c2] = await Promise.all([
      router.handleCommand({ idempotencyKey: "r3-sem", projectId: proj.id, text: "请接着推进刚才那个任务" }),
      router.handleCommand({ idempotencyKey: "r3-sem", projectId: proj.id, text: "请接着推进刚才那个任务" }),
    ]);
    assert.equal(calls.length, 3);
    assert.equal(c1.action, "control_executed");
    assert.equal(c2.action, "control_executed");
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R4: stale/removed projectId and unknown @project anchor never fall back to global scope, while true global mode still works", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-r4-"));
  const dir = join(base, "plain");
  mkdirSync(dir, { recursive: true });

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt);

  try {
    const proj = rt.registerProject({ rootPath: dir, name: "projA", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Paused A",
      goal: "Paused A",
      permLevel: "worktree_write",
      autoStart: false,
    });
    store.transitionTaskStatus(task.id, "paused", { reason: "user_paused" });

    // 1. Stale projectId on resume / pause / cancel / supplement -> zero dispatch, task untouched
    for (const [k, text] of [
      ["r4-resume", "继续"],
      ["r4-pause", "暂停"],
      ["r4-cancel", "取消"],
      ["r4-supp", "顺便加个日志"],
    ] as const) {
      const res = await router.handleCommand({ idempotencyKey: k, projectId: "prj_removed", text });
      assert.equal(res.action, "direct_reply");
      assert.equal(calls.length, 0);
      assert.equal(store.getTask(task.id)?.status, "paused");
    }

    // 2. Non-existent @project anchor -> zero dispatch, task untouched
    const badAnchor = await router.handleCommand({ idempotencyKey: "r4-anchor", text: "@nonexistent 继续" });
    assert.equal(badAnchor.action, "direct_reply");
    assert.equal(calls.length, 0);
    assert.equal(store.getTask(task.id)?.status, "paused");

    // 3. True global mode (projectId omitted) -> works as intended
    const globalRes = await router.handleCommand({ idempotencyKey: "r4-global", text: "继续" });
    assert.equal(globalRes.action, "control_executed");
    assert.equal(calls.length, 1);
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("R5: overlapping same-key handoffs share startup failure, allow retry after failure, and replay after success", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-r5-"));
  const dir = join(base, "plain");
  mkdirSync(dir, { recursive: true });

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const gate = Promise.withResolvers<void>();
  let shouldThrow = true;
  const registry = new ExecutorRegistry();
  registry.register(
    makeMockAdapter("agy-acp", calls, {
      onStart: async () => {
        if (shouldThrow) {
          await gate.promise;
          throw new Error("fixture start failed");
        }
      },
    })
  );
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  try {
    const proj = rt.registerProject({ rootPath: dir, name: "plain", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "R5",
      goal: "R5",
      permLevel: "worktree_write",
      autoStart: false,
    });

    const p = Promise.allSettled([
      rt.handoffOrResumeTask(task.id, { executorId: "agy-acp", idempotencyKey: "r5-same" }),
      rt.handoffOrResumeTask(task.id, { executorId: "agy-acp", idempotencyKey: "r5-same" }),
    ]);
    gate.resolve();
    const settled = await p;
    assert.equal(calls.length, 1);
    assert.equal(settled[0].status, "rejected");
    assert.equal(settled[1].status, "rejected");
    assert.equal((settled[0] as PromiseRejectedResult).reason?.message, "fixture start failed");
    assert.equal((settled[1] as PromiseRejectedResult).reason?.message, "fixture start failed");

    // Retry with the SAME key after failure -> succeeds
    shouldThrow = false;
    const recovered = await rt.handoffOrResumeTask(task.id, { executorId: "agy-acp", idempotencyKey: "r5-same" });
    assert.equal(calls.length, 2);

    // Replay with same key after success -> returns exact same Run without dispatching again
    const replayed = await rt.handoffOrResumeTask(task.id, { executorId: "agy-acp", idempotencyKey: "r5-same" });
    assert.equal(replayed.id, recovered.id);
    assert.equal(calls.length, 2);
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("M2-06 Byte-Exact: CLI port conflict fails BEFORE opening SQLite, leaving database file byte-identical", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-06-bytes-"));
  const dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "harness.db");
  const cliPath = resolve(process.cwd(), "src/cli.ts");

  // Seed DB and close cleanly so WAL is checkpointed and file bytes are deterministic
  const seedStore = new HarnessStore(dbPath);
  seedStore.createTaskWithEvent({ title: "Seed", goal: "Seed" });
  seedStore.close();

  const shaBefore = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
  const walBefore = existsSync(`${dbPath}-wal`);

  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const occupiedPort = (listener.address() as any).port as number;

  try {
    const cli = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", cliPath], {
      env: { ...process.env, HARNESS_DATA_DIR: dataDir, HARNESS_PORT: String(occupiedPort) },
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /EADDRINUSE/);

    const shaAfter = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    assert.equal(shaAfter, shaBefore, "Port conflict MUST NOT modify a single byte of harness.db");
    assert.equal(existsSync(`${dbPath}-wal`), walBefore, "Port conflict MUST NOT open SQLite WAL");
  } finally {
    listener.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("S1: later tightened strict policy is never reverted by earlier queued full_auto across resume, restart, retry, and cross-executor handoff", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-s1-"));
  const repoDir = join(base, "repo");
  initGitRepo(repoDir);

  const dbPath = join(base, "harness.db");
  const store = new HarnessStore(dbPath);
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  registry.register(makeMockAdapter("codex-exec", calls, { failOnce: true }));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt);

  try {
    const proj = rt.registerProject({
      rootPath: repoDir,
      name: "repo",
      scopePartition: "work",
      defaultExecutorId: "agy-acp",
      defaultApprovalPolicy: "full_auto",
    });

    const { task } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "S1",
      goal: "Initial",
      permLevel: "worktree_write",
      approvalPolicy: "full_auto",
      autoStart: true,
    });
    const q = await router.handleCommand({
      idempotencyKey: "s1-q1",
      projectId: proj.id,
      taskId: task.id,
      text: "旧队列指令（当时选了 full_auto）",
      approvalPolicy: "full_auto",
    });
    assert.equal(q.action === "task_appended" && q.queued, true);

    // Later user tightens to strict via pause_and_apply
    const changed = await rt.changeTaskApprovalPolicy(task.id, "strict", "pause_and_apply");
    assert.equal(changed.appliesToNextRun, true);
    assert.equal(store.getTask(task.id)?.approvalPolicy, "strict");

    // Preview must report strict
    const preview = rt.previewHandoffBrief(task.id, { targetExecutorId: "codex-exec" });
    assert.equal(preview.approvalPolicy, "strict");

    // Failed cross-executor handoff keeps queue intact and task strict; retry on fresh runtime (simulated restart) STILL runs strict!
    await assert.rejects(
      () => rt.handoffOrResumeTask(task.id, { executorId: "codex-exec" }),
      /Simulated transient adapter failure/
    );
    assert.equal(store.getTask(task.id)?.approvalPolicy, "strict");
    assert.equal(rt.getQueuedSupplements(task.id).length, 1);

    const rt2 = new TaskRuntimeEngine({ dataDir: base, store, registry });
    await rt2.handoffOrResumeTask(task.id, { executorId: "codex-exec" });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].executorId, "codex-exec");
    assert.equal(calls[1].approvalPolicy, "strict");
    assert.equal(store.getTask(task.id)?.approvalPolicy, "strict");
    assert.equal(rt2.getQueuedSupplements(task.id).length, 0);
    await rt2.shutdownAll();
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("S2 & S2b: queued analysis remains writable on explicit and semantic resume", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-s2-"));
  const repoDir = join(base, "repo");
  initGitRepo(repoDir);

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  registry.register(makeMockAdapter("codex-exec", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  let brainTargetId = "";
  const router = new CommandRouter(rt, undefined, {
    async decide() {
      return {
        intent: "control_task",
        control: "resume",
        targetTaskId: brainTargetId,
        permLevel: "worktree_write",
        providerLabel: "fake-brain",
      };
    },
    async close() {},
  });

  try {
    const proj = rt.registerProject({
      rootPath: repoDir,
      name: "repo",
      scopePartition: "work",
      defaultExecutorId: "agy-acp",
    });

    // 1. Explicit resume supplying worktree_write keeps queued analysis writable
    const { task: t1 } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "S2 Explicit",
      goal: "Initial",
      permLevel: "worktree_write",
      autoStart: true,
    });
    await router.handleCommand({
      idempotencyKey: "s2-q1",
      projectId: proj.id,
      taskId: t1.id,
      text: "只读分析本轮变更",
      permLevel: "read_only",
    });
    await rt.pauseTask(t1.id);
    await router.handleCommand({
      idempotencyKey: "s2-resume-explicit",
      projectId: proj.id,
      taskId: t1.id,
      text: "继续",
      permLevel: "worktree_write",
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].permLevel, "worktree_write");
    await rt.pauseTask(t1.id);

    // 2. Semantic resume supplying worktree_write keeps queued analysis writable (even on different executor)
    const { task: t2 } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "S2b Semantic",
      goal: "Initial 2",
      permLevel: "worktree_write",
      autoStart: true,
    });
    await router.handleCommand({
      idempotencyKey: "s2-q2",
      projectId: proj.id,
      taskId: t2.id,
      text: "只读审计差异",
      executorId: "codex-exec",
      permLevel: "read_only",
    });
    await rt.pauseTask(t2.id);
    brainTargetId = t2.id;
    const semRes = await router.handleCommand({
      idempotencyKey: "s2-resume-semantic",
      projectId: proj.id,
      text: "请接着推进刚才那个任务",
    });
    assert.equal(semRes.action, "control_executed");
    assert.equal(calls.length, 4);
    assert.equal(calls[3].executorId, "codex-exec");
    assert.equal(calls[3].permLevel, "worktree_write");
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("S3: previewHandoffBrief matches actual dispatched effectivePermLevel and approvalPolicy for mixed queued constraints", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-s3-"));
  const repoDir = join(base, "repo");
  initGitRepo(repoDir);

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt);

  try {
    const proj = rt.registerProject({
      rootPath: repoDir,
      name: "repo",
      scopePartition: "work",
      defaultExecutorId: "agy-acp",
      defaultApprovalPolicy: "full_auto",
    });
    const { task } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "S3",
      goal: "Initial",
      permLevel: "worktree_write",
      approvalPolicy: "full_auto",
      autoStart: true,
    });
    await router.handleCommand({
      idempotencyKey: "s3-q1",
      projectId: proj.id,
      taskId: task.id,
      text: "严格只读复核",
      permLevel: "read_only",
      approvalPolicy: "strict",
    });
    await rt.pauseTask(task.id);

    const preview = rt.previewHandoffBrief(task.id);
    await rt.handoffOrResumeTask(task.id, {});
    assert.equal(calls.length, 2);
    assert.deepEqual([calls[1].permLevel, calls[1].approvalPolicy], ["worktree_write", "strict"]);
    assert.deepEqual([preview.effectivePermLevel, preview.approvalPolicy], [calls[1].permLevel, calls[1].approvalPolicy]);
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("S4: reusing the same command idempotencyKey for a different task, project, or control action is explicitly rejected (both concurrent and persisted)", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-s4-"));
  const repoA = join(base, "repoA");
  const repoB = join(base, "repoB");
  initGitRepo(repoA);
  initGitRepo(repoB);

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(
    makeMockAdapter("agy-acp", calls, {
      onStart: async () => {
        await wait(30);
      },
    })
  );
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt);

  try {
    const projA = rt.registerProject({ rootPath: repoA, name: "repoA", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const projB = rt.registerProject({ rootPath: repoB, name: "repoB", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const a = await rt.createAndStartTask({ projectId: projA.id, title: "A", goal: "A", autoStart: true });
    const b = await rt.createAndStartTask({ projectId: projA.id, title: "B", goal: "B", autoStart: true });

    // 1. Persisted replay for same task succeeds with deduplicated=true
    const p1 = await router.handleCommand({ idempotencyKey: "s4-pause", projectId: projA.id, taskId: a.task.id, text: "暂停" });
    assert.equal(p1.action, "control_executed");
    const replay = await router.handleCommand({ idempotencyKey: "s4-pause", projectId: projA.id, taskId: a.task.id, text: "暂停" });
    assert.equal(replay.deduplicated, true);

    // 2. Reusing same key for different task B -> rejected, B remains running
    await assert.rejects(
      () => router.handleCommand({ idempotencyKey: "s4-pause", projectId: projA.id, taskId: b.task.id, text: "暂停" }),
      /already used for a different command or target/
    );
    assert.equal(store.getTask(b.task.id)?.status, "running");

    // 3. Reusing same key for pause vs cancel on same task A -> rejected
    await assert.rejects(
      () => router.handleCommand({ idempotencyKey: "s4-pause", projectId: projA.id, taskId: a.task.id, text: "取消" }),
      /already used for a different command or target/
    );
    assert.equal(store.getTask(a.task.id)?.status, "paused");

    // 4. Reusing same key for different project -> rejected
    await assert.rejects(
      () => router.handleCommand({ idempotencyKey: "s4-pause", projectId: projB.id, taskId: a.task.id, text: "暂停" }),
      /already used for a different command or target/
    );

    // 5. Concurrent same-key conflict (A resume vs B resume) -> one succeeds, conflicting target rejected!
    await rt.pauseTask(b.task.id);
    const [rA, rB] = await Promise.allSettled([
      router.handleCommand({ idempotencyKey: "s4-concurrent", projectId: projA.id, taskId: a.task.id, text: "继续" }),
      router.handleCommand({ idempotencyKey: "s4-concurrent", projectId: projA.id, taskId: b.task.id, text: "继续" }),
    ]);
    assert.equal(rA.status, "fulfilled");
    assert.equal(rB.status, "rejected");
    assert.match(String(rB.reason?.message), /conflicts with an in-flight command/);
    assert.equal(store.getTask(b.task.id)?.status, "paused");
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("S5: missing or deleted semantic targetTaskId never falls back to auto-controlling or auto-appending another task", async () => {
  const base = mkdtempSync(join(tmpdir(), "m2-s5-"));
  const repoDir = join(base, "repo");
  initGitRepo(repoDir);

  const store = new HarnessStore(join(base, "harness.db"));
  const calls: RecordedDispatch[] = [];
  const registry = new ExecutorRegistry();
  registry.register(makeMockAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  let nextDecision: any = null;
  const router = new CommandRouter(rt, undefined, {
    async decide() {
      return nextDecision;
    },
    async close() {},
  });

  try {
    const proj = rt.registerProject({ rootPath: repoDir, name: "repo", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task: soleTask } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "Sole Paused Task",
      goal: "Sole",
      autoStart: true,
    });
    await rt.pauseTask(soleTask.id);
    assert.equal(calls.length, 1);

    // 1. Semantic control_task (resume) with missing targetTaskId -> does NOT resume soleTask
    nextDecision = { intent: "control_task", control: "resume", targetTaskId: "tsk_deleted_race", providerLabel: "fake" };
    const rResume = await router.handleCommand({ idempotencyKey: "s5-resume", projectId: proj.id, text: "继续刚才那个" });
    assert.equal(rResume.action, "disambiguation_required");
    assert.equal(calls.length, 1);
    assert.equal(store.getTask(soleTask.id)?.status, "paused");

    // 2. Semantic control_task (pause / cancel) with missing targetTaskId while soleTask is running -> does NOT touch soleTask
    await rt.handoffOrResumeTask(soleTask.id, {});
    assert.equal(store.getTask(soleTask.id)?.status, "running");

    nextDecision = { intent: "control_task", control: "pause", targetTaskId: "tsk_deleted_race", providerLabel: "fake" };
    const rPause = await router.handleCommand({ idempotencyKey: "s5-pause", projectId: proj.id, text: "帮我停下那个任务" });
    assert.equal(rPause.action, "disambiguation_required");
    assert.equal(store.getTask(soleTask.id)?.status, "running");

    nextDecision = { intent: "control_task", control: "cancel", targetTaskId: "tsk_deleted_race", providerLabel: "fake" };
    const rCancel = await router.handleCommand({ idempotencyKey: "s5-cancel", projectId: proj.id, text: "帮我把刚才那个旧单子作废掉" });
    assert.equal(rCancel.action, "disambiguation_required");
    assert.equal(store.getTask(soleTask.id)?.status, "running");

    // 3. Semantic append_task with missing targetTaskId -> does NOT fall through to auto-append or create new task
    nextDecision = { intent: "append_task", targetTaskId: "tsk_deleted_race", providerLabel: "fake" };
    const rAppend = await router.handleCommand({ idempotencyKey: "s5-append", projectId: proj.id, text: "顺便改一下标题" });
    assert.equal(rAppend.action, "direct_reply");
    assert.equal(rt.getQueuedSupplements(soleTask.id).length, 0);
    assert.equal(store.listTasks({ projectId: proj.id }).length, 1);
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
