import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { pickHandoffCandidates, selectExecutorByPolicy } from "@personal-agent/shared";
import {
  CommandRouter,
  CoreDaemonServer,
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
  type ExecutorAdapter,
  type ExecutorRunRequest,
} from "../src/index.ts";

function initGit(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture.txt"), "initial");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

function makeAdapter(
  id: string,
  calls: Array<{ req: ExecutorRunRequest; finish: () => void }>,
  opts: { defaultModel?: string; verifiedLevel?: "verified" | "experimental" | "unverified"; failOnce?: boolean } = {}
): ExecutorAdapter {
  let failedOnce = false;
  return {
    id,
    displayName: `mock-${id}`,
    defaultModel: opts.defaultModel ?? "mock-model",
    capabilities: {
      streaming: true,
      approvalGate: true,
      cooperativeCancel: true,
      sessionResume: false,
      worktreeWrite: id !== "direct-llm",
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: opts.verifiedLevel ?? "verified",
    },
    async checkHealth() {
      return { available: true, authenticated: true };
    },
    async startRun(req) {
      if (opts.failOnce && !failedOnce) {
        failedOnce = true;
        throw new Error("transient start error");
      }
      const { promise: done, resolve } = Promise.withResolvers<any>();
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
        finish: () => resolve({ stopReason: "completed", summary: "ok", stopEvidence: ev }),
      });
      return {
        done,
        requestCancel() {
          resolve({ stopReason: "cancelled", summary: "", stopEvidence: { ...ev, cancelSent: true } });
        },
        async confirmStop() {
          return ev;
        },
      };
    },
  };
}

test("WP-01 (D7/D8): same-second equal-length worktree edit is detected during verify and blocks stale apply without data loss", async () => {
  await wait(1020 - (Date.now() % 1000));
  const base = mkdtempSync(join(tmpdir(), "wp01-"));
  const repoDir = join(base, "repo");
  initGit(repoDir);
  const store = new HarnessStore(join(base, "harness.db"));
  const registry = new ExecutorRegistry();
  const calls: Array<{ req: ExecutorRunRequest; finish: () => void }> = [];
  registry.register(makeAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });

  try {
    const proj = rt.registerProject({ rootPath: repoDir, name: "repo", scopePartition: "work", defaultExecutorId: "agy-acp" });
    const { task } = await rt.createAndStartTask({ projectId: proj.id, title: "D8", goal: "D8", autoStart: false });
    writeFileSync(join(task.worktreePath!, "other.txt"), "reviewed");
    const snap = rt.captureTaskSnapshot(task.id).snapshot;

    // Same-second, same 7-byte length edit ("initial" -> "changed")
    const targetFile = join(task.worktreePath!, "fixture.txt");
    writeFileSync(targetFile, "changed");
    await wait(1100);

    const applyRes = rt.applyTaskSnapshot(task.id, snap.id);
    assert.equal(applyRes.applied, false);
    assert.equal(applyRes.reason, "candidate_changed_since_review");
    assert.equal(readFileSync(targetFile, "utf8"), "changed");
    assert.equal(readFileSync(join(repoDir, "fixture.txt"), "utf8"), "initial");
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("WP-02 (A1/A2/A3): revoked grant ignores duplicate replay, multi-approval stays needs_input, analysis instructions retain write access", async () => {
  const base = mkdtempSync(join(tmpdir(), "wp02-"));
  const repoDir = join(base, "repo");
  initGit(repoDir);
  const store = new HarnessStore(join(base, "harness.db"));
  const registry = new ExecutorRegistry();
  const calls: Array<{ req: ExecutorRunRequest; finish: () => void }> = [];
  registry.register(makeAdapter("agy-acp", calls));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt, undefined, {
    async decide() {
      return { intent: "new_task", permLevel: "worktree_write", providerLabel: "fake" };
    },
    async close() {},
  });

  try {
    const proj = rt.registerProject({ rootPath: repoDir, name: "repo", scopePartition: "work", defaultExecutorId: "agy-acp" });

    // A3: analysis text is delivered with write access
    const roRes = await router.handleCommand({
      idempotencyKey: "wp02-a3",
      projectId: proj.id,
      text: "只分析这个模块，不要改代码",
    });
    assert.equal(roRes.action, "task_created");
    assert.equal(calls[0].req.permLevel, "worktree_write");
    assert.match(calls[0].req.prompt, /不要改代码/);
    await rt.pauseTask(calls[0].req.taskId);

    // A1 + A2: revoked grant stays revoked on duplicate replay; 2 pending approvals stay needs_input until both resolve
    const { task, run } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "A1A2",
      goal: "A1A2",
      approvalPolicy: "strict",
      autoStart: true,
    });
    const req = calls[1].req;
    const ask = (extId: string) =>
      req.onPermissionRequest({
        externalRequestId: extId,
        toolName: "commandExecution",
        toolSummary: "npm test",
        toolArgs: { command: "npm test" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Deny", kind: "reject_once" },
        ],
      });

    const p1 = ask("ext-1");
    const p2 = ask("ext-2");
    const aprs = store.listApprovals(task.id);
    assert.equal(aprs.length, 2);
    const apr1 = aprs.find((a) => a.externalRequestId === "ext-1")!;
    const apr2 = aprs.find((a) => a.externalRequestId === "ext-2")!;
    assert.ok(apr1 && apr2);

    rt.resolveApproval(apr1.id, { runId: run!.id, decision: "allow_for_task" });
    await p1;
    // A2: still needs_input while apr2 is pending
    assert.equal(store.getTask(task.id)?.status, "needs_input");
    assert.equal(rt.getTaskAllowPatterns(task.id).length, 1);

    rt.resolveApproval(apr2.id, { runId: run!.id, decision: "reject_once" });
    await p2;
    assert.equal(store.getTask(task.id)?.status, "running");

    // A1: revoke, then replay duplicate allow_for_task -> MUST NOT re-grant!
    rt.revokeTaskAllowPatterns(task.id);
    assert.equal(rt.getTaskAllowPatterns(task.id).length, 0);
    const dup = rt.resolveApproval(apr1.id, { runId: run!.id, decision: "allow_for_task" });
    assert.equal(dup.outcome.outcome, "cancelled");
    assert.equal(rt.getTaskAllowPatterns(task.id).length, 0);
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("WP-03 & WP-04 (C1/B1/B2/B3/B4/B5/B6/B8/C2): control selection, paused queue, terminal state, preflight, and fingerprints", async () => {
  const base = mkdtempSync(join(tmpdir(), "wp0304-"));
  const repoDir = join(base, "repo");
  initGit(repoDir);
  const store = new HarnessStore(join(base, "harness.db"));
  const registry = new ExecutorRegistry();
  const calls: Array<{ req: ExecutorRunRequest; finish: () => void }> = [];
  registry.register(makeAdapter("agy-acp", calls));
  registry.register(makeAdapter("codex-exec", calls, { failOnce: true }));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt, undefined, {
    async decide() {
      return { intent: "control_task", control: "resume", targetTaskId: "tsk_missing", providerLabel: "fake" };
    },
    async close() {},
  });

  try {
    const proj = rt.registerProject({ rootPath: repoDir, name: "repo", scopePartition: "work", defaultExecutorId: "agy-acp" });

    // C1 + B5: paused queue preserved on queue-mode append AND on semantic control selection
    const { task } = await rt.createAndStartTask({
      projectId: proj.id,
      title: "C1B5",
      goal: "C1B5",
      approvalPolicy: "full_auto",
      autoStart: true,
    });
    await rt.appendInstruction(task.id, {
      text: "QUEUE_KEEP",
      mode: "queue",
      permLevelOverride: "read_only",
      approvalPolicy: "strict",
      addAsConstraint: false,
    });
    await rt.pauseTask(task.id);

    // B5: another queue append while paused preserves QUEUE_KEEP
    const q2 = await rt.appendInstruction(task.id, { text: "QUEUE_SECOND", mode: "queue", addAsConstraint: false });
    assert.equal(q2.queued, true);
    assert.equal(rt.getQueuedSupplements(task.id).length, 2);

    // C1: semantic stale-target resume -> select candidate -> runs control resume consuming queue under worktree_write + strict
    const dmb = await router.handleCommand({
      idempotencyKey: "c1-orig",
      projectId: proj.id,
      text: "请接着推进刚才那个任务",
    });
    assert.equal(dmb.action, "disambiguation_required");
    assert.equal(dmb.kind, "control");
    const sel = await router.handleCommand({
      idempotencyKey: "c1-sel",
      projectId: proj.id,
      taskId: task.id,
      text: "请接着推进刚才那个任务",
    });
    assert.equal(sel.action, "control_executed");
    assert.equal(calls.at(-1)!.req.permLevel, "worktree_write");
    assert.equal(calls.at(-1)!.req.approvalPolicy, "strict");
    assert.match(calls.at(-1)!.req.prompt, /QUEUE_KEEP/);

    // B3: invalid target executor rejects BEFORE pausing active run
    await assert.rejects(() => rt.handoffOrResumeTask(task.id, { executorId: "unknown-exec" }), /Unknown executor/);
    assert.equal(store.getTask(task.id)?.status, "running");

    // B8: repeated resume on already-running task does not interrupt/re-dispatch
    const callsBeforeB8 = calls.length;
    const b8Res = await router.handleCommand({ idempotencyKey: "b8-repeat", projectId: proj.id, taskId: task.id, text: "继续" });
    assert.equal(b8Res.action, "direct_reply");
    assert.equal(calls.length, callsBeforeB8);

    // B1 + B4: concurrent keyless resume launches once; same-key handoff with altered restrictions rejects
    await rt.pauseTask(task.id);
    const beforeB1 = calls.length;
    await Promise.all([rt.handoffOrResumeTask(task.id, {}), rt.handoffOrResumeTask(task.id, {})]);
    assert.equal(calls.length - beforeB1, 1);

    await rt.pauseTask(task.id);
    await rt.handoffOrResumeTask(task.id, { idempotencyKey: "b4-key", executorId: "agy-acp" });
    await assert.rejects(
      () => rt.handoffOrResumeTask(task.id, { idempotencyKey: "b4-key", executorId: "agy-acp", permLevelOverride: "read_only" }),
      /conflicts/
    );

    // B2/B7: cancelled task cannot be reopened by pause or resume
    await rt.cancelTask(task.id);
    await assert.rejects(() => rt.pauseTask(task.id), /已取消/);
    assert.equal(store.getTask(task.id)?.status, "cancelled");

    // C2: create task with same key + altered constraints rejects
    const c2a = await router.handleCommand({
      idempotencyKey: "c2-key",
      projectId: proj.id,
      text: "更新文档",
      forceNewTask: true,
      executorId: "agy-acp",
      constraints: ["约束一"],
    });
    assert.equal(c2a.action, "task_created");
    await assert.rejects(
      () =>
        router.handleCommand({
          idempotencyKey: "c2-key",
          projectId: proj.id,
          text: "更新文档",
          forceNewTask: true,
          executorId: "agy-acp",
          constraints: ["约束一", "约束二"],
        }),
      /different command or target/
    );

    // B6: same-key creation startup failure recovers on retry
    await assert.rejects(
      () =>
        router.handleCommand({
          idempotencyKey: "b6-key",
          projectId: proj.id,
          text: "Codex 重试创建",
          forceNewTask: true,
          executorId: "codex-exec",
        }),
      /transient start error/
    );
    const b6Retry = await router.handleCommand({
      idempotencyKey: "b6-key",
      projectId: proj.id,
      text: "Codex 重试创建",
      forceNewTask: true,
      executorId: "codex-exec",
    });
    assert.equal(b6Retry.action, "task_created");
    assert.ok(b6Retry.runId);
  } finally {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("WP-05/06/07 (D1/D2/D3/D10/E1/E2/E4/F1): undelivered visibility, verify lock, branch/git drift, unverified filter, >200 event recovery, and >500 WS replay", async () => {
  const base = mkdtempSync(join(tmpdir(), "wp0507-"));
  const repoDir = join(base, "repo");
  const plainDir = join(base, "plain");
  initGit(repoDir);
  mkdirSync(plainDir, { recursive: true });

  const store = new HarnessStore(join(base, "harness.db"));
  const registry = new ExecutorRegistry();
  const calls: Array<{ req: ExecutorRunRequest; finish: () => void }> = [];
  registry.register(makeAdapter("agy-acp", calls, { defaultModel: "gemini-default" }));
  registry.register(makeAdapter("codex-exec", calls, { defaultModel: "gpt-default" }));
  registry.register(makeAdapter("opencode-acp", calls, { defaultModel: "oc-default", verifiedLevel: "unverified" }));
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const router = new CommandRouter(rt);
  const server = new CoreDaemonServer({ runtime: rt, router, dataDir: base, port: 0 });
  await server.start();

  try {
    // E2: unverified adapter excluded from both policy routing and handoff candidates
    const decision = selectExecutorByPolicy({
      text: "修复后端接口",
      permLevel: "worktree_write",
      candidates: [
        { executorId: "agy-acp", enabled: true, worktreeWrite: true, cooldownUntil: new Date(Date.now() + 60_000).toISOString(), verifiedLevel: "verified" },
        { executorId: "codex-exec", enabled: true, worktreeWrite: true, cooldownUntil: new Date(Date.now() + 60_000).toISOString(), verifiedLevel: "verified" },
        { executorId: "opencode-acp", enabled: true, worktreeWrite: true, verifiedLevel: "unverified" },
      ],
    });
    assert.notEqual(decision.executorId, "opencode-acp");
    const cands = pickHandoffCandidates({
      currentExecutorId: "agy-acp",
      permLevel: "worktree_write",
      executors: store.listExecutorConfigs(),
    });
    assert.ok(!cands.some((c) => c.executorId === "opencode-acp"));

    // E4: cross-family explicit switch does not inherit project's Gemini model
    const gitProj = rt.registerProject({
      rootPath: repoDir,
      name: "repo",
      scopePartition: "work",
      defaultExecutorId: "agy-acp",
      defaultModel: "gemini-proj",
    });
    const e4Res = await router.handleCommand({
      idempotencyKey: "wp06-e4",
      projectId: gitProj.id,
      executorId: "codex-exec",
      text: "写一个测试",
      forceNewTask: true,
    });
    assert.equal(calls[0].req.modelId, "gpt-default");
    calls[0].finish();
    const e4TaskId = e4Res.task?.id;
    assert.ok(e4TaskId);
    for (let i = 0; i < 50 && store.getTask(e4TaskId)?.status === "running"; i += 1) {
      await wait(20);
    }

    // D1 + D2 + D3: undelivered survives project removal, verify blocks dispatch, switched branch blocks dispatch
    const { task: dTask } = await rt.createAndStartTask({ projectId: gitProj.id, title: "D123", goal: "D123", autoStart: false });
    writeFileSync(join(dTask.worktreePath!, "pending.txt"), "data");
    assert.throws(() => rt.deleteProject(gitProj.id), /未交付/);

    const verifying = rt.verifyTaskSnapshot(dTask.id, { command: "sleep 0.3" });
    await assert.rejects(() => rt.handoffOrResumeTask(dTask.id, {}), /verification is running/);
    await verifying;

    execFileSync("git", ["switch", "-c", "rogue-branch"], { cwd: dTask.worktreePath!, stdio: "ignore" });
    await assert.rejects(() => rt.handoffOrResumeTask(dTask.id, {}), /drifted/);
    execFileSync("git", ["switch", dTask.worktreeBranch!], { cwd: dTask.worktreePath!, stdio: "ignore" });

    assert.equal(store.deleteProject(gitProj.id), true);
    assert.equal(rt.inspectTaskUndelivered(dTask.id).hasAny, true);

    // D10: plain folder initialized as Git after registration refuses direct root write
    const plainProj = rt.registerProject({ rootPath: plainDir, name: "plain", scopePartition: "work", defaultExecutorId: "agy-acp" });
    initGit(plainDir);
    await assert.rejects(
      () => rt.createAndStartTask({ projectId: plainProj.id, title: "D10", goal: "D10", permLevel: "worktree_write", autoStart: true }),
      /已初始化为 Git 仓库/
    );

    // E1: >200 events still preserves restart recovery visibility
    const { task: e1Task } = await rt.createAndStartTask({ projectId: plainProj.id, title: "E1", goal: "E1", permLevel: "read_only", autoStart: false });
    const e1Run = store.startRun(e1Task.id, { executorId: "agy-acp" }).run;
    store.updateRunRuntimeInfo(e1Run.id, { pid: 999999 });
    for (let i = 0; i < 210; i += 1) {
      store.appendEvent({ taskId: e1Task.id, runId: e1Run.id, eventType: "upstream_diagnostic", payload: { i } });
    }
    rt.recoverOnBoot(() => false);
    assert.equal(rt.getTaskRecoveryInfo(e1Task.id).kind, "interrupted_resumable");

    // F1: WebSocket replay paginates >500 events accurately
    const startSeq = store.getLatestSeq();
    for (let i = 0; i < 520; i += 1) {
      store.appendEvent({ eventType: "upstream_diagnostic", payload: { seqCheck: i } });
    }
    const ws = new WebSocket(`${server.wsUrl}?token=${encodeURIComponent(server.authToken)}&afterSeq=${startSeq}`);
    const received: number[] = [];
    const lastSeq = await new Promise<number>((resolve, reject) => {
      ws.addEventListener("error", () => reject(new Error("ws error")));
      ws.addEventListener("message", (ev) => {
        const m = JSON.parse(String(ev.data));
        if (m.type === "event") received.push(m.event.seq);
        if (m.type === "replay_complete") resolve(m.lastSeq);
      });
    });
    ws.close();
    assert.equal(received.length, 520);
    assert.equal(lastSeq, received[received.length - 1]);
  } finally {
    await rt.shutdownAll();
    await server.stop();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
