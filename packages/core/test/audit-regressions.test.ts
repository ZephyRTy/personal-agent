import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatVerificationLabel, type ExecutorCapabilities } from "@personal-agent/shared";
import {
  AgyAcpAdapter,
  CommandRouter,
  CoreDaemonServer,
  detectControlIntent,
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
  confirmProcessGroupExit,
  isProcessGroupAlive,
  type AssistantBrain,
  type ExecutorAdapter,
  type ExecutorRunHandle,
  type ExecutorRunRequest,
  type ExecutorRunResult,
} from "../src/index.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createRepo(repoDir: string, branch = "feat/audit-reg"): void {
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src/index.ts"), 'export const BASE = "initial";\n');
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify(
      {
        name: "audit-sample",
        scripts: {
          typecheck: "node -e 'process.exit(0)'",
          test: "node -e 'console.log(\"REAL_TEST_INVOKED\"); console.error(\"unit test failed\"); process.exit(1)'",
        },
      },
      null,
      2
    )
  );
  git(repoDir, ["init", "-b", branch]);
  git(repoDir, ["config", "user.email", "audit@local"]);
  git(repoDir, ["config", "user.name", "Audit Bot"]);
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial commit"]);
}

function makeSimpleAdapter(id = "mock-exec"): ExecutorAdapter {
  const capabilities: ExecutorCapabilities = {
    streaming: true,
    approvalGate: false,
    cooperativeCancel: true,
    sessionResume: false,
    worktreeWrite: true,
    structuredOutput: true,
    quotaQuery: false,
    verifiedLevel: "verified",
  };
  return {
    id,
    displayName: "Simple Mock",
    defaultModel: "mock-1",
    capabilities,
    async checkHealth() {
      return { executorId: id, available: true };
    },
    async startRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
      return {
        done: Promise.resolve({ stopReason: "completed", summary: `done:${req.cwd}` }),
        requestCancel: () => undefined,
        confirmStop: async () => ({
          confirmed: true,
          cancelSent: false,
          method: "already_exited",
          exitCode: 0,
          exitSignal: null,
          confirmedAt: new Date().toISOString(),
        }),
      };
    },
  };
}

async function waitForStatus(store: HarnessStore, taskId: string, expected: string[], timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = store.getTask(taskId);
    if (t && expected.includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${taskId} to reach ${expected.join("|")}, got ${store.getTask(taskId)?.status}`);
}

test("Explicit Codex audit bypasses the brain and project default, including task follow-ups", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "harness-routing-"));
  const store = new HarnessStore(join(dataDir, "harness.db"));
  const registry = new ExecutorRegistry();
  registry.register(makeSimpleAdapter("agy-acp"));
  registry.register(makeSimpleAdapter("codex-exec"));
  const runtime = new TaskRuntimeEngine({ dataDir, store, registry });
  t.after(async () => {
    await runtime.shutdownAll();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const router = new CommandRouter(runtime, undefined, {
    async decide() { assert.fail("An explicit assignment must not call the routing model"); },
    async close() {},
  });
  const project = runtime.registerProject({
    name: "audit", rootPath: dataDir, scopePartition: "work",
    defaultExecutorId: "agy-acp", defaultPermLevel: "worktree_write",
  });
  const text = "让codex根据当前项目里的审计原则，对M1阶段的产品进行技术和产品功能审计";
  const result = await router.handleCommand({ idempotencyKey: "audit", text, projectId: project.id });
  assert.equal(result.action, "task_created");
  assert.equal(result.task.goal, text);
  assert.equal(result.task.permLevel, "worktree_write");
  assert.equal(store.getRun(result.runId!)?.executorId, "codex-exec");
  const taskId = result.task.id;
  await waitForStatus(store, taskId, ["ready_for_review"]);
  const followUp = await runtime.appendInstruction(taskId, { text: "可以", mode: "interrupt", addAsConstraint: false });
  assert.equal(followUp.run?.executorId, "codex-exec");
  await waitForStatus(store, taskId, ["ready_for_review"]);
  const manual = await router.handleCommand({
    idempotencyKey: "manual", taskId, text: "用 Codex 复核", executorId: "agy-acp",
  });
  assert.equal(manual.action, "task_appended");
  await waitForStatus(store, taskId, ["ready_for_review"]);
  assert.equal(store.listRunsByTask(taskId)[0].executorId, "agy-acp");
  const switched = await runtime.appendInstruction(taskId, {
    text: "改用 Codex 审计", mode: "interrupt", addAsConstraint: false,
  });
  assert.equal(switched.run?.executorId, "codex-exec");
  await waitForStatus(store, taskId, ["ready_for_review"]);
});

test("AGY resume excludes ACP history from both streaming and the saved answer", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "harness-replay-"));
  const { HOME, PATH } = process.env;
  process.env.HOME = dir;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(() => {
    process.env.HOME = HOME;
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "agy"), `#!/usr/bin/env node
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const chunk = (text, sessionId = "saved") => send({
  method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text } } }
});
lines.on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "session/load") chunk("上一轮的计划");
  if (method === "session/prompt") {
    if (params.prompt[0].text.includes("未知")) {
      chunk("我接下来检查");
      return send({id,result:{stopReason:"max_turn_requests"}});
    }
    if (params.prompt[0].text.includes("进度")) {
      chunk("正在定位");
      send({method:"session/update",params:{sessionId:"saved",update:{sessionUpdate:"tool_call"}}});
      chunk("继续核对\\n[FIN");
      chunk("AL]\\n模型目录来自兜底配置");
      return send({id,result:{stopReason:"end_turn"}});
    }
    chunk("其他会话", "other");
    chunk("继续");
    chunk("审计");
  }
  send({ id, result: method === "session/prompt" ? {stopReason:"end_turn"} : {} });
});
`, { mode: 0o755 });
  const chunks: string[] = [];
  const handle = await new AgyAcpAdapter().startRun({
    taskId: "task", runId: "second", cwd: dir, logFilePath: join(dir, "run.log"),
    resumeSessionId: "saved", prompt: "可以", permLevel: "read_only",
    onStream: (event) => chunks.push(String(event.data.text)),
    onPermissionRequest: async () => ({ outcome: "cancelled", reason: "read_only" }),
  });
  try {
    const result = await handle.done;
    assert.equal(result.stopReason, "completed", result.errorMessage);
    assert.deepEqual(chunks, ["继续", "审计"]);
    assert.equal(result.summary, "继续审计");
  } finally {
    await handle.confirmStop();
  }
  for (const prompt of ["未知", "进度"]) {
    const progress: string[] = [];
    const next = await new AgyAcpAdapter().startRun({
      taskId:"task",runId:prompt,cwd:dir,logFilePath:join(dir,"run.log"),
      resumeSessionId:"saved",prompt,permLevel:"read_only",
      onStream:ev => { if (ev.channel === "progress") progress.push(String(ev.data.text)); },
      onPermissionRequest:async () => ({outcome:"cancelled",reason:"read_only"}),
    });
    try {
      const result = await next.done;
      if (prompt === "未知") {
        assert.equal(result.stopReason,"failed");
        assert.equal(result.upstreamReason,"max_turn_requests");
      } else {
        assert.deepEqual(progress,["正在定位","继续核对"]);
        assert.equal(result.summary,"模型目录来自兜底配置");
      }
    } finally { await next.confirmStop(); }
  }
});

test("M1-01, M1-02, M1-03 & T07 Git Merge Conflict: Delivery & Byte-Exact Fidelity", async () => {
  const baseDir = join(tmpdir(), `harness-audit-git-${Date.now()}`);
  const dataDir = join(baseDir, "data");
  const repoDir = join(baseDir, "repo");
  mkdirSync(dataDir, { recursive: true });
  createRepo(repoDir);

  const store = new HarnessStore(join(dataDir, "harness.db"));
  const registry = new ExecutorRegistry();
  registry.register(makeSimpleAdapter());
  const runtime = new TaskRuntimeEngine({ dataDir, store, registry });

  try {
    const project = runtime.registerProject({
      name: "audit-repo",
      rootPath: repoDir,
      scopePartition: "work",
      defaultExecutorId: "mock-exec",
      defaultPermLevel: "worktree_write",
    });

    // --- M1-01: completeTask preserves uncommitted changes AND unmerged commits on task branch ---
    // Case 1a: Clean zero-diff worktree -> completeTask archives & cleans empty worktree
    const zeroTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "zero-diff",
        goal: "no edits",
        autoStart: false,
      })
    ).task;
    const completedZero = runtime.completeTask(zeroTask.id);
    assert.equal(completedZero.status, "archived");
    assert.equal(existsSync(zeroTask.worktreePath!), false);

    // Case 1b: Uncommitted edit -> completeTask MUST refuse & preserve worktree
    const dirtyTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "dirty-uncommitted",
        goal: "uncommitted file",
        autoStart: false,
      })
    ).task;
    writeFileSync(join(dirtyTask.worktreePath!, "uncommitted.txt"), "draft\n");
    assert.throws(() => runtime.completeTask(dirtyTask.id), /未交付/);
    assert.equal(existsSync(dirtyTask.worktreePath!), true);
    runtime.discardTaskChanges(dirtyTask.id, { confirmDiscard: true });

    // Case 1c: Committed on task branch (clean worktree!) without merging -> completeTask MUST refuse & preserve branch!
    const committedTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "committed-unmerged",
        goal: "committed file",
        autoStart: false,
      })
    ).task;
    writeFileSync(join(committedTask.worktreePath!, "pending.txt"), "important commit\n");
    git(committedTask.worktreePath!, ["add", "pending.txt"]);
    git(committedTask.worktreePath!, ["commit", "-m", "unmerged work"]);
    assert.equal(git(committedTask.worktreePath!, ["status", "--porcelain"]), "");
    assert.throws(() => runtime.completeTask(committedTask.id), /未合并提交/);
    assert.equal(existsSync(committedTask.worktreePath!), true);
    assert.ok(git(repoDir, ["branch", "--list", committedTask.worktreeBranch!]).includes(committedTask.worktreeBranch!));
    runtime.discardTaskChanges(committedTask.id, { confirmDiscard: true });

    // --- M1-02: Task worktree switched to another branch, detached HEAD, OR HEAD changed (even empty commit) MUST be rejected by BOTH merge AND apply ---
    const switchTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "switch-branch",
        goal: "branch switch guard",
        autoStart: false,
      })
    ).task;
    writeFileSync(join(switchTask.worktreePath!, "important.txt"), "must not drop\n");
    const snapSwitch = runtime.captureTaskSnapshot(switchTask.id).snapshot;
    // Switch worktree to a different branch while keeping file contents identical
    git(switchTask.worktreePath!, ["checkout", "-b", "manual-other"]);
    const switchedMerge = runtime.mergeTaskSnapshot(switchTask.id, snapSwitch.id);
    assert.equal(switchedMerge.merged, false);
    assert.equal(switchedMerge.reason, "worktree_branch_changed");
    assert.equal(existsSync(switchTask.worktreePath!), true);

    // Apply MUST also reject switched task branch!
    const switchedApply = runtime.applyTaskSnapshot(switchTask.id, snapSwitch.id);
    assert.equal(switchedApply.applied, false);
    assert.equal(switchedApply.reason, "worktree_branch_changed");
    assert.equal(existsSync(switchTask.worktreePath!), true);

    // Also reject detached HEAD on both merge & apply
    git(switchTask.worktreePath!, ["checkout", "--detach"]);
    const detachedMerge = runtime.mergeTaskSnapshot(switchTask.id, snapSwitch.id);
    assert.equal(detachedMerge.merged, false);
    assert.equal(detachedMerge.reason, "worktree_branch_changed");
    const detachedApply = runtime.applyTaskSnapshot(switchTask.id, snapSwitch.id);
    assert.equal(detachedApply.applied, false);
    assert.equal(detachedApply.reason, "worktree_branch_changed");

    // Switch back to expected branch, then add an empty commit (same tree hash, changed worktreeHead!) -> MUST reject old snapshot!
    git(switchTask.worktreePath!, ["checkout", switchTask.worktreeBranch!]);
    git(switchTask.worktreePath!, ["commit", "--allow-empty", "-m", "empty head bump"]);
    const headBumpMerge = runtime.mergeTaskSnapshot(switchTask.id, snapSwitch.id);
    assert.equal(headBumpMerge.merged, false);
    assert.equal(headBumpMerge.reason, "candidate_changed_since_review");
    const headBumpApply = runtime.applyTaskSnapshot(switchTask.id, snapSwitch.id);
    assert.equal(headBumpApply.applied, false);
    assert.equal(headBumpApply.reason, "candidate_changed_since_review");

    // Recapture fresh snapshot after HEAD bump -> merge succeeds and delivers file
    const refreshedSnapSwitch = runtime.captureTaskSnapshot(switchTask.id).snapshot;
    const cleanMerge = runtime.mergeTaskSnapshot(switchTask.id, refreshedSnapSwitch.id);
    assert.equal(cleanMerge.merged, true);
    assert.equal(readFileSync(join(repoDir, "important.txt"), "utf8"), "must not drop\n");

    // --- M1-03 + UTF-8 filename: Byte-exact apply fidelity (trailing spaces, blank lines, no EOF newline, binary, Chinese filename) ---
    const byteTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "byte-exact",
        goal: "preserve exact bytes",
        autoStart: false,
      })
    ).task;
    const trailingBytes = Buffer.from("trailing   \n", "utf8");
    const blankLinesBytes = Buffer.from("line1\n\n\nline2\n\n", "utf8");
    const noEofBytes = Buffer.from("no-eof-newline", "utf8");
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x42, 0x20, 0x20]);
    const chineseBytes = Buffer.from("中文内容末尾三空格   \n", "utf8");

    writeFileSync(join(byteTask.worktreePath!, "trailing.md"), trailingBytes);
    writeFileSync(join(byteTask.worktreePath!, "blanks.txt"), blankLinesBytes);
    writeFileSync(join(byteTask.worktreePath!, "noeof.txt"), noEofBytes);
    writeFileSync(join(byteTask.worktreePath!, "data.bin"), binBytes);
    writeFileSync(join(byteTask.worktreePath!, "中文说明.md"), chineseBytes);

    // Add unrelated dirty local file in repoDir to verify it is preserved untouched
    writeFileSync(join(repoDir, "unrelated_local.txt"), "keep-me\n");

    const byteSnap = runtime.captureTaskSnapshot(byteTask.id).snapshot;
    assert.equal(
      byteSnap.changedFiles.includes("中文说明.md"),
      true,
      "changedFiles must contain raw UTF-8 Chinese filename without octal escaping"
    );
    const applyRes = runtime.applyTaskSnapshot(byteTask.id, byteSnap.id);
    assert.equal(applyRes.applied, true);
    assert.equal(readFileSync(join(repoDir, "trailing.md")).equals(trailingBytes), true, "Trailing spaces MUST survive");
    assert.equal(readFileSync(join(repoDir, "blanks.txt")).equals(blankLinesBytes), true, "Blank lines MUST survive");
    assert.equal(readFileSync(join(repoDir, "noeof.txt")).equals(noEofBytes), true, "Missing EOF newline MUST survive");
    assert.equal(readFileSync(join(repoDir, "data.bin")).equals(binBytes), true, "Binary bytes MUST survive");
    assert.equal(readFileSync(join(repoDir, "中文说明.md")).equals(chineseBytes), true, "Chinese filename bytes MUST survive");
    assert.equal(readFileSync(join(repoDir, "unrelated_local.txt"), "utf8"), "keep-me\n");
    rmSync(join(repoDir, "unrelated_local.txt"), { force: true });
    rmSync(join(repoDir, "trailing.md"), { force: true });
    rmSync(join(repoDir, "blanks.txt"), { force: true });
    rmSync(join(repoDir, "noeof.txt"), { force: true });
    rmSync(join(repoDir, "data.bin"), { force: true });
    rmSync(join(repoDir, "中文说明.md"), { force: true });

    // --- T07: True Git merge conflict aborts cleanly & preserves both sides ---
    const conflictTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "real-git-conflict",
        goal: "conflicting line",
        autoStart: false,
      })
    ).task;
    writeFileSync(join(conflictTask.worktreePath!, "src/index.ts"), 'export const BASE = "agent-change";\n');
    const cSnap = runtime.captureTaskSnapshot(conflictTask.id).snapshot;

    // Advance target branch with conflicting commit on the same line
    writeFileSync(join(repoDir, "src/index.ts"), 'export const BASE = "main-change";\n');
    git(repoDir, ["add", "src/index.ts"]);
    git(repoDir, ["commit", "-m", "main conflicting change"]);

    const conflictMerge = runtime.mergeTaskSnapshot(conflictTask.id, cSnap.id);
    assert.equal(conflictMerge.merged, false);
    assert.equal(conflictMerge.reason, "merge_conflict");
    assert.equal(git(repoDir, ["status", "--porcelain"]), "", "Main repo must remain clean after aborted merge");
    assert.equal(readFileSync(join(repoDir, "src/index.ts"), "utf8"), 'export const BASE = "main-change";\n');
    assert.equal(existsSync(conflictTask.worktreePath!), true, "Worktree preserved on merge conflict");
    runtime.discardTaskChanges(conflictTask.id, { confirmDiscard: true });
  } finally {
    await runtime.shutdownAll();
    store.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("M1-04 (T08 Honest Verification), CR-01, CR-02, CR-03, CR-05 & CR-07", async () => {
  const baseDir = join(tmpdir(), `harness-audit-runtime-${Date.now()}`);
  const dataDir = join(baseDir, "data");
  const repoDir = join(baseDir, "repo");
  mkdirSync(dataDir, { recursive: true });
  createRepo(repoDir);

  const store = new HarnessStore(join(dataDir, "harness.db"));
  const registry = new ExecutorRegistry();

  // Delayed-start & throwing adapters for CR-03 and CR-05
  let releaseDelayedStart!: () => void;
  let delayedStartReached!: () => void;
  const delayedStartReachedPromise = new Promise<void>((r) => {
    delayedStartReached = r;
  });
  let delayedWroteLateFile = false;

  const delayedAdapter: ExecutorAdapter = {
    id: "delayed-exec",
    displayName: "Delayed Mock",
    defaultModel: "d-1",
    capabilities: {
      streaming: false,
      approvalGate: false,
      cooperativeCancel: true,
      sessionResume: false,
      worktreeWrite: true,
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: "verified",
    },
    async checkHealth() {
      return { executorId: "delayed-exec", available: true };
    },
    async startRun(req) {
      let cancelled = false;
      delayedStartReached();
      await new Promise<void>((r) => {
        releaseDelayedStart = r;
      });
      let resolveDone!: (res: ExecutorRunResult) => void;
      const done = new Promise<ExecutorRunResult>((r) => {
        resolveDone = r;
      });
      const timer = setTimeout(() => {
        if (!cancelled) {
          delayedWroteLateFile = true;
          writeFileSync(join(req.cwd, "late_after_cancel.txt"), "bad\n");
          resolveDone({ stopReason: "completed", summary: "late write" });
        }
      }, 60);
      timer.unref();
      return {
        done,
        requestCancel: () => {
          cancelled = true;
          clearTimeout(timer);
          resolveDone({ stopReason: "cancelled", summary: "cancelled during start" });
        },
        confirmStop: async () => {
          cancelled = true;
          clearTimeout(timer);
          resolveDone({ stopReason: "cancelled", summary: "confirmed" });
          await done;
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

  let shouldThrowStart = true;
  const flakyStartAdapter: ExecutorAdapter = {
    id: "flaky-start",
    displayName: "Flaky Start",
    defaultModel: "f-1",
    capabilities: {
      streaming: false,
      approvalGate: false,
      cooperativeCancel: true,
      sessionResume: false,
      worktreeWrite: true,
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: "verified",
    },
    async checkHealth() {
      return { executorId: "flaky-start", available: true };
    },
    async startRun() {
      if (shouldThrowStart) {
        throw new Error("spawn failed before pid");
      }
      return {
        done: Promise.resolve({ stopReason: "completed", summary: "retry succeeded" }),
        requestCancel: () => undefined,
        confirmStop: async () => ({
          confirmed: true,
          cancelSent: false,
          method: "already_exited",
          exitCode: 0,
          exitSignal: null,
          confirmedAt: new Date().toISOString(),
        }),
      };
    },
  };

  let slowGate!: () => void;
  const slowStartConcurrentAdapter: ExecutorAdapter = {
    id: "capped-exec",
    displayName: "Capped Mock",
    defaultModel: "c-1",
    capabilities: {
      streaming: false,
      approvalGate: false,
      cooperativeCancel: true,
      sessionResume: false,
      worktreeWrite: true,
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: "verified",
    },
    async checkHealth() {
      return { executorId: "capped-exec", available: true };
    },
    async startRun() {
      await new Promise<void>((r) => {
        const prev = slowGate;
        slowGate = () => {
          prev?.();
          r();
        };
      });
      let resolveDone!: (res: ExecutorRunResult) => void;
      const done = new Promise<ExecutorRunResult>((r) => {
        resolveDone = r;
      });
      return {
        done,
        requestCancel: () => resolveDone({ stopReason: "cancelled", summary: "" }),
        confirmStop: async () => {
          resolveDone({ stopReason: "cancelled", summary: "" });
          await done;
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

  registry.register(makeSimpleAdapter());
  registry.register(delayedAdapter);
  registry.register(flakyStartAdapter);
  registry.register(slowStartConcurrentAdapter);

  const runtime = new TaskRuntimeEngine({ dataDir, store, registry });

  try {
    const project = runtime.registerProject({
      name: "runtime-repo",
      rootPath: repoDir,
      scopePartition: "work",
      defaultExecutorId: "mock-exec",
      defaultPermLevel: "worktree_write",
    });

    // --- M1-04: Honest verifyKind, full artifact log, truncation marker, & mutation-during-verify detection ---
    const vTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "verify-honesty",
        goal: "test M1-04",
        autoStart: false,
      })
    ).task;
    writeFileSync(join(vTask.worktreePath!, "src/v.ts"), "export const v = 1;\n");

    const defaultVerify = await runtime.verifyTaskSnapshot(vTask.id);
    assert.equal(defaultVerify.verifyKind, "typecheck");
    assert.equal(defaultVerify.verificationStatus, "verified_pass");
    assert.equal(defaultVerify.snapshot?.verificationEvidence?.includes("kind=typecheck"), true);
    assert.equal(
      formatVerificationLabel(defaultVerify.verificationStatus, defaultVerify.snapshot?.verificationEvidence),
      "类型检查已通过（未运行单测）"
    );

    // Real failing test script outputs REAL_TEST_INVOKED -> classified as test + failed
    const explicitTestVerify = await runtime.verifyTaskSnapshot(vTask.id, { command: "npm test" });
    assert.equal(explicitTestVerify.verifyKind, "test");
    assert.equal(explicitTestVerify.verificationStatus, "failed");
    assert.equal(explicitTestVerify.output.includes("REAL_TEST_INVOKED"), true);
    assert.equal(
      formatVerificationLabel(explicitTestVerify.verificationStatus, explicitTestVerify.snapshot?.verificationEvidence),
      "测试未通过，请查看详情"
    );

    // M1-04 Round-2 counterexamples: echo / --help / --version MUST ALL be `custom` and NEVER display "测试已通过"
    for (const deceptiveCmd of ["echo npm test", "npm test --help", "npm test --version", "node --test --help"]) {
      const decRes = await runtime.verifyTaskSnapshot(vTask.id, { command: deceptiveCmd });
      assert.equal(decRes.verifyKind, "custom", `${deceptiveCmd} must be classified as custom`);
      assert.equal(decRes.output.includes("REAL_TEST_INVOKED"), false, `${deceptiveCmd} did not invoke real test script`);
      const label = formatVerificationLabel(decRes.verificationStatus, decRes.snapshot?.verificationEvidence);
      assert.equal(label, `自定义命令已通过（${deceptiveCmd}）`);
      assert.notEqual(label, "测试已通过");
    }

    // Legitimate passing real test (including legal pass-through args) IS classified as `test` -> "测试已通过"
    writeFileSync(
      join(vTask.worktreePath!, "package.json"),
      JSON.stringify(
        {
          name: "audit-sample",
          scripts: {
            typecheck: "node -e 'process.exit(0)'",
            test: "node -e 'console.log(\"REAL_TEST_INVOKED\", process.argv.slice(1).join(\" \")); process.exit(0)' --",
          },
        },
        null,
        2
      )
    );
    const passTestVerify = await runtime.verifyTaskSnapshot(vTask.id, { command: "npm test -- --tag=smoke" });
    assert.equal(passTestVerify.verifyKind, "test");
    assert.equal(passTestVerify.verificationStatus, "verified_pass");
    assert.equal(passTestVerify.output.includes("REAL_TEST_INVOKED"), true);
    assert.equal(passTestVerify.output.includes("--tag=smoke"), true);
    assert.equal(
      formatVerificationLabel(passTestVerify.verificationStatus, passTestVerify.snapshot?.verificationEvidence),
      "测试已通过"
    );

    const chainedVerify = await runtime.verifyTaskSnapshot(vTask.id, { command: "echo ok && npm run typecheck" });
    assert.equal(chainedVerify.verifyKind, "custom", "Chained shell commands MUST be classified as custom");

    // Full log saved in artifact even when > 4000 chars, with explicit truncation marker in DB summary
    const bigLogVerify = await runtime.verifyTaskSnapshot(vTask.id, {
      command: "node -e 'console.log(\"X\".repeat(5200))'",
    });
    assert.equal(bigLogVerify.truncated, true);
    assert.equal(bigLogVerify.snapshot?.verificationEvidence?.includes("日志已截断"), true);
    const art = store.getArtifact(bigLogVerify.artifactId)!;
    assert.ok(readFileSync(art.filePath, "utf8").length > 5200, "Artifact must store FULL untrimmed log");

    // Mutating worktree during verify invalidates verdict -> unverified
    const mutateVerify = await runtime.verifyTaskSnapshot(vTask.id, {
      command: "node -e 'require(\"fs\").writeFileSync(\"mutated_during_verify.txt\", \"dirty\")'",
    });
    assert.equal(mutateVerify.changedDuringVerify, true);
    assert.equal(mutateVerify.verificationStatus, "unverified");
    runtime.discardTaskChanges(vTask.id, { confirmDiscard: true });

    // --- CR-01: Archived tasks (via complete, apply, AND merge) MUST NOT append/resume into main project root ---
    const archivedTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "archived-guard",
        goal: "test CR-01",
        autoStart: false,
      })
    ).task;
    runtime.completeTask(archivedTask.id);
    await assert.rejects(
      () => runtime.appendInstruction(archivedTask.id, { text: "keep coding", mode: "interrupt", addAsConstraint: false }),
      /已归档/
    );
    await assert.rejects(
      () => runtime.handoffOrResumeTask(archivedTask.id, { additionalInstruction: "keep coding" }),
      /已归档/
    );
    await assert.rejects(
      () => runtime.dispatchRun(archivedTask.id, { executorId: "mock-exec", prompt: "direct write" }),
      /no valid isolated worktree/
    );

    // Also verify apply-archived and merge-archived tasks refuse writable append
    const appliedArch = (
      await runtime.createAndStartTask({ projectId: project.id, title: "apply-arch", goal: "g", autoStart: false })
    ).task;
    writeFileSync(join(appliedArch.worktreePath!, "applied_cr01.txt"), "ok\n");
    const applyArchSnap = runtime.captureTaskSnapshot(appliedArch.id).snapshot;
    assert.equal(runtime.applyTaskSnapshot(appliedArch.id, applyArchSnap.id).applied, true);
    await assert.rejects(
      () => runtime.appendInstruction(appliedArch.id, { text: "write more", mode: "interrupt", addAsConstraint: false }),
      /已归档/
    );
    rmSync(join(repoDir, "applied_cr01.txt"), { force: true });

    const mergedArch = (
      await runtime.createAndStartTask({ projectId: project.id, title: "merge-arch", goal: "g", autoStart: false })
    ).task;
    writeFileSync(join(mergedArch.worktreePath!, "merged_cr01.txt"), "ok\n");
    const mergeArchSnap = runtime.captureTaskSnapshot(mergedArch.id).snapshot;
    assert.equal(runtime.mergeTaskSnapshot(mergedArch.id, mergeArchSnap.id).merged, true);
    await assert.rejects(
      () => runtime.appendInstruction(mergedArch.id, { text: "write more", mode: "interrupt", addAsConstraint: false }),
      /已归档/
    );

    // --- CR-02: Multi-restart unconfirmed stop guard ---
    const stuckTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "stuck-recovery",
        goal: "test CR-02",
        autoStart: false,
      })
    ).task;
    const stuckRun = store.startRun(stuckTask.id, { executorId: "mock-exec" }).run;
    store.updateRunRuntimeInfo(stuckRun.id, { pid: 999991 });

    // First boot recovery: process still alive -> stop_requested, ended_at stays NULL, workspace mutations blocked!
    let probeCalls = 0;
    runtime.recoverOnBoot(() => {
      probeCalls++;
      return true;
    });
    assert.equal(probeCalls, 1);
    assert.equal(store.getRun(stuckRun.id)?.stopState, "stop_requested");
    assert.equal(store.getRun(stuckRun.id)?.endedAt, null);
    assert.throws(() => runtime.completeTask(stuckTask.id), /stop_state='stop_requested'/);
    assert.throws(() => runtime.deleteTask(stuckTask.id), /stop_state='stop_requested'/);
    assert.throws(() => runtime.discardTaskChanges(stuckTask.id), /stop_state='stop_requested'/);

    // Second boot recovery: process now exited -> probe IS called again, stop_confirmed, lock released!
    runtime.recoverOnBoot(() => {
      probeCalls++;
      return false;
    });
    assert.equal(probeCalls, 2);
    assert.equal(store.getRun(stuckRun.id)?.stopState, "stop_confirmed");
    assert.equal(store.getTask(stuckTask.id)?.activeRunId, null);
    assert.equal(runtime.completeTask(stuckTask.id).status, "archived");

    // --- CR-03a: Cancel during adapter.startRun() awaits handle, cancels cleanly, zero late writes ---
    const startCancelTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "cancel-during-start",
        goal: "test CR-03",
        autoStart: false,
      })
    ).task;
    const dispatchPromise = runtime.dispatchRun(startCancelTask.id, {
      executorId: "delayed-exec",
      prompt: "start slowly",
    });
    await delayedStartReachedPromise;
    const cancelPromise = runtime.cancelTask(startCancelTask.id);
    // Release adapter startup AFTER cancel was requested
    releaseDelayedStart();
    const [stopEv] = await Promise.all([cancelPromise, dispatchPromise]);
    assert.equal(stopEv?.confirmed, true);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(delayedWroteLateFile, false, "Cancelled-during-start run MUST NOT write late files");
    assert.equal(store.getTask(startCancelTask.id)?.status, "cancelled");
    runtime.deleteTask(startCancelTask.id);

    // --- CR-03b: Startup exception releases lock cleanly so retry succeeds ---
    const flakyTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "flaky-start-task",
        goal: "test CR-03 throw",
        autoStart: false,
      })
    ).task;
    await assert.rejects(
      () => runtime.dispatchRun(flakyTask.id, { executorId: "flaky-start", prompt: "try 1" }),
      /spawn failed/
    );
    assert.equal(store.getTask(flakyTask.id)?.status, "failed");
    assert.equal(store.getTask(flakyTask.id)?.activeRunId, null);
    shouldThrowStart = false;
    await runtime.handoffOrResumeTask(flakyTask.id, { executorId: "flaky-start", additionalInstruction: "retry" });
    await waitForStatus(store, flakyTask.id, ["ready_for_review"]);
    runtime.completeTask(flakyTask.id);

    // --- CR-05: Concurrency cap enforced synchronously during startup wait ---
    const t1 = (await runtime.createAndStartTask({ projectId: project.id, title: "c1", goal: "c1", autoStart: false })).task;
    const t2 = (await runtime.createAndStartTask({ projectId: project.id, title: "c2", goal: "c2", autoStart: false })).task;
    const t3 = (await runtime.createAndStartTask({ projectId: project.id, title: "c3", goal: "c3", autoStart: false })).task;
    const p1 = runtime.dispatchRun(t1.id, { executorId: "capped-exec", prompt: "1" });
    const p2 = runtime.dispatchRun(t2.id, { executorId: "capped-exec", prompt: "2" });
    await assert.rejects(
      () => runtime.dispatchRun(t3.id, { executorId: "capped-exec", prompt: "3" }),
      /reached max concurrency \(2\)/
    );
    slowGate?.();
    await Promise.all([p1, p2]);
    await runtime.cancelTask(t1.id);
    await runtime.cancelTask(t2.id);
    runtime.deleteTask(t1.id);
    runtime.deleteTask(t2.id);
    runtime.deleteTask(t3.id);

    // --- CR-07: Queued supplements persist across restart, survive failed resume AND failed interrupt, and never duplicate in prompts ---
    const capturedPrompts: string[] = [];
    const promptSpyAdapter: ExecutorAdapter = {
      ...makeSimpleAdapter("prompt-spy"),
      async startRun(req) {
        capturedPrompts.push(req.prompt);
        return {
          done: Promise.resolve({ stopReason: "completed", summary: "spy-done" }),
          requestCancel: () => undefined,
          confirmStop: async () => ({
            confirmed: true,
            cancelSent: false,
            method: "already_exited",
            exitCode: 0,
            exitSignal: null,
            confirmedAt: new Date().toISOString(),
          }),
        };
      },
    };
    registry.register(promptSpyAdapter);
    store.upsertExecutorConfig({
      executorId: "prompt-spy",
      displayName: "Prompt Spy",
      capabilities: promptSpyAdapter.capabilities,
    });

    const qTask = (
      await runtime.createAndStartTask({
        projectId: project.id,
        title: "queued-persist",
        goal: "test CR-07",
        autoStart: false,
      })
    ).task;
    store.enqueueSupplement({ taskId: qTask.id, text: "Step A" });
    store.enqueueSupplement({ taskId: qTask.id, text: "Step B" });
    // Construct a fresh TaskRuntimeEngine sharing the same SQLite DB (simulating restart)
    const runtime2 = new TaskRuntimeEngine({ dataDir, store, registry });
    const pendingAfterRestart = runtime2.getQueuedSupplements(qTask.id);
    assert.deepEqual(
      pendingAfterRestart.map((x) => x.text),
      ["Step A", "Step B"]
    );
    // 1. If resume dispatch fails, pending supplements MUST remain intact!
    shouldThrowStart = true;
    await assert.rejects(
      () => runtime2.handoffOrResumeTask(qTask.id, { executorId: "flaky-start" }),
      /spawn failed/
    );
    assert.deepEqual(
      runtime2.getQueuedSupplements(qTask.id).map((x) => x.text),
      ["Step A", "Step B"],
      "Failed resume dispatch MUST NOT lose queued supplements"
    );
    // 2. CR-07 re-audit counterexample: If INTERRUPT append fails (throwing adapter or unknown executor), A & B MUST remain pending!
    await assert.rejects(
      () =>
        runtime2.appendInstruction(qTask.id, {
          text: "Urgent Interrupt C",
          mode: "interrupt",
          executorId: "flaky-start",
          addAsConstraint: false,
        }),
      /spawn failed/
    );
    assert.deepEqual(
      runtime2.getQueuedSupplements(qTask.id).map((x) => x.text),
      ["Step A", "Step B"],
      "Failed interrupt MUST NOT prematurely supersede queued supplements"
    );
    // 3. Resuming with working executor consumes A & B exactly once (not duplicated in Next Step)
    await runtime2.handoffOrResumeTask(qTask.id, { executorId: "prompt-spy", forceFreshSession: true });
    await waitForStatus(store, qTask.id, ["ready_for_review"]);
    assert.equal(runtime2.getQueuedSupplements(qTask.id).length, 0);
    const firstResumePrompt = capturedPrompts[0] ?? "";
    assert.equal(firstResumePrompt.split("Step B").length - 1, 1, "Step B must appear ONCE in prompt, not duplicated in Next Step");

    // 4. Subsequent fresh handoff with NO new instruction MUST NOT repeat consumed Step A / Step B
    await runtime2.handoffOrResumeTask(qTask.id, { executorId: "prompt-spy", forceFreshSession: true });
    await waitForStatus(store, qTask.id, ["ready_for_review"]);
    const secondResumePrompt = capturedPrompts[1] ?? "";
    assert.equal(secondResumePrompt.includes("Step A"), false, "Consumed Step A must not repeat on later handoff");
    assert.equal(secondResumePrompt.includes("Step B"), false, "Consumed Step B must not repeat on later handoff");
    runtime2.completeTask(qTask.id);
  } finally {
    await runtime.shutdownAll();
    store.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("CR-04 (Chinese Control Intent), CR-06 (Clear Assistant Cache) & Real Process-Group T03", async () => {
  const baseDir = join(tmpdir(), `harness-audit-router-${Date.now()}`);
  const dataDir = join(baseDir, "data");
  const repoDir = join(baseDir, "repo");
  mkdirSync(dataDir, { recursive: true });
  createRepo(repoDir);

  // Unit assertions for CR-04 Chinese control intent (zero false positives)
  assert.equal(detectControlIntent("暂停"), "pause");
  assert.equal(detectControlIntent("暂停一下"), "pause");
  assert.equal(detectControlIntent("先暂停"), "pause");
  assert.equal(detectControlIntent("继续"), "resume");
  assert.equal(detectControlIntent("取消"), "cancel");
  assert.equal(detectControlIntent("暂停，我先看下代码"), "pause");
  assert.equal(detectControlIntent("暂停功能怎么实现"), null, "Normal question MUST NOT match pause control");
  assert.equal(detectControlIntent("取消订单接口怎么设计"), null, "Normal question MUST NOT match cancel control");

  const store = new HarnessStore(join(dataDir, "harness.db"));
  const registry = new ExecutorRegistry();

  // Real detached OS process-group adapter for true T03 (cancel A, B completes naturally)
  const procAdapter: ExecutorAdapter = {
    id: "proc-exec",
    displayName: "Real Process Group",
    defaultModel: "p-1",
    capabilities: {
      streaming: false,
      approvalGate: false,
      cooperativeCancel: true,
      sessionResume: false,
      worktreeWrite: true,
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: "verified",
    },
    async checkHealth() {
      return { executorId: "proc-exec", available: true };
    },
    async startRun(req) {
      const targetFile = req.prompt.includes("TASK_B") ? "b_done.txt" : "a_late.txt";
      const delayMs = req.prompt.includes("TASK_B") ? 350 : 2500;
      const script = `
        const fs = require("fs");
        fs.writeFileSync("ready.flag", String(process.pid));
        setTimeout(() => { fs.writeFileSync(${JSON.stringify(targetFile)}, "written"); }, ${delayMs});
      `;
      const child = spawn(process.execPath, ["-e", script], {
        cwd: req.cwd,
        detached: true,
        stdio: "ignore",
      });
      const pid = child.pid!;
      req.onRuntimeInfo?.({ pid });
      let cancelSent = false;
      let exited = false;
      let exitCode: number | null = null;
      let exitSignal: string | null = null;
      const done = new Promise<ExecutorRunResult>((resolve) => {
        child.once("exit", (code, signal) => {
          exited = true;
          exitCode = code;
          exitSignal = signal;
          resolve({
            stopReason: cancelSent || signal ? "cancelled" : code === 0 ? "completed" : "failed",
            summary: `pid=${pid} exited`,
          });
        });
      });
      return {
        pid,
        done,
        requestCancel: () => {
          cancelSent = true;
          try {
            process.kill(-pid, "SIGTERM");
          } catch {
            // already exited
          }
        },
        confirmStop: async () =>
          confirmProcessGroupExit({
            pid,
            isExited: () => exited,
            getExitInfo: () => ({ exitCode, exitSignal }),
            cancelSent,
            gracefulMs: 800,
            killWaitMs: 800,
          }),
      };
    },
  };
  registry.register(procAdapter);

  const recordedBrainTurns: Array<Array<{ role: string; text: string }>> = [];
  let holdBrainReply: (() => void) | null = null;
  const spyBrain: AssistantBrain = {
    async decide(ctx) {
      recordedBrainTurns.push([...ctx.recentTurns]);
      if (ctx.userText === "INFLIGHT_BEFORE_CLEAR") {
        await new Promise<void>((r) => {
          holdBrainReply = r;
        });
      }
      return {
        intent: "direct_reply",
        reply: `echo:${ctx.userText}`,
        providerLabel: "spy-brain",
      };
    },
    async close() {
      return undefined;
    },
  };

  const runtime = new TaskRuntimeEngine({ dataDir, store, registry });
  const router = new CommandRouter(runtime, undefined, spyBrain);
  const server = new CoreDaemonServer({ runtime, router, port: 0 });
  await server.start();

  const callApi = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${server.authToken}`, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as any };
  };

  try {
    const proj = (
      await callApi("POST", "/api/projects", {
        name: "proc-repo",
        rootPath: repoDir,
        defaultExecutorId: "proc-exec",
      })
    ).json.project;

    // --- CR-06: Clearing assistant messages invalidates Router in-memory cache ---
    await callApi("POST", "/api/commands", {
      idempotencyKey: "cr06-1",
      projectId: proj.id,
      source: "assistant",
      scopeLabel: "proc-repo",
      text: "第一轮秘密上下文",
    });
    await callApi("POST", "/api/commands", {
      idempotencyKey: "cr06-2",
      projectId: proj.id,
      source: "assistant",
      scopeLabel: "proc-repo",
      text: "第二轮追问",
    });
    assert.ok(recordedBrainTurns[1].some((t) => t.text.includes("第一轮秘密上下文")));

    await callApi("DELETE", `/api/assistant/messages?projectId=${proj.id}`);
    // Verify in-flight reply started BEFORE clear is NOT written back to SQLite or cache after clear!
    const inFlightReq = callApi("POST", "/api/commands", {
      idempotencyKey: "cr06-inflight",
      projectId: proj.id,
      source: "assistant",
      scopeLabel: "proc-repo",
      text: "INFLIGHT_BEFORE_CLEAR",
    });
    while (!holdBrainReply) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await callApi("DELETE", `/api/assistant/messages?projectId=${proj.id}`);
    holdBrainReply();
    await inFlightReq;

    const dbAfterInflightClear = await callApi("GET", `/api/assistant/messages?projectId=${proj.id}`);
    assert.equal(dbAfterInflightClear.json.messages.length, 0, "Pre-clear in-flight reply must NOT be written back to SQLite");

    await callApi("POST", "/api/commands", {
      idempotencyKey: "cr06-3",
      projectId: proj.id,
      source: "assistant",
      scopeLabel: "proc-repo",
      text: "清空后的新对话",
    });
    assert.equal(recordedBrainTurns[recordedBrainTurns.length - 1].length, 0, "Cleared scope MUST NOT leak old turns into brain");

    // CR-06 re-audit counterexample: Global clear (no projectId) MUST invalidate a brand-new project's VERY FIRST in-flight request!
    const repoDir2 = join(baseDir, "repo-brand-new");
    createRepo(repoDir2);
    const projNew = (
      await callApi("POST", "/api/projects", {
        name: "brand-new-proj",
        rootPath: repoDir2,
        defaultExecutorId: "proc-exec",
      })
    ).json.project;

    holdBrainReply = null;
    const brandNewInflight = callApi("POST", "/api/commands", {
      idempotencyKey: "cr06-global-first-inflight",
      projectId: projNew.id,
      source: "assistant",
      scopeLabel: "brand-new-proj",
      text: "INFLIGHT_BEFORE_CLEAR",
    });
    while (!holdBrainReply) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // Global clear (without projectId) while brand-new project's first request is still in flight
    await callApi("DELETE", "/api/assistant/messages");
    holdBrainReply();
    await brandNewInflight;

    const brandNewSaved = await callApi("GET", `/api/assistant/messages?projectId=${projNew.id}`);
    assert.equal(brandNewSaved.json.messages.length, 0, "Global clear MUST block brand-new project's first in-flight SQLite write");
    await callApi("POST", "/api/commands", {
      idempotencyKey: "cr06-brand-new-next",
      projectId: projNew.id,
      source: "assistant",
      scopeLabel: "brand-new-proj",
      text: "全局清空后的下一句",
    });
    assert.equal(recordedBrainTurns[recordedBrainTurns.length - 1].length, 0, "Global clear MUST also block in-memory cache leak");

    // --- CR-04 + Real Process-Group T03: Chinese "暂停"/"继续"/"取消" + multi-candidate disambiguation ---
    const taskA = (
      await runtime.createAndStartTask({
        projectId: proj.id,
        title: "proc-A",
        goal: "TASK_A",
        executorId: "proc-exec",
      })
    ).task;
    const taskB = (
      await runtime.createAndStartTask({
        projectId: proj.id,
        title: "proc-B",
        goal: "TASK_B",
        executorId: "proc-exec",
      })
    ).task;

    // Wait until both OS child processes are genuinely running & ready
    const readyDeadline = Date.now() + 3000;
    while (
      Date.now() < readyDeadline &&
      (!existsSync(join(taskA.worktreePath!, "ready.flag")) || !existsSync(join(taskB.worktreePath!, "ready.flag")))
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const pidA = Number(readFileSync(join(taskA.worktreePath!, "ready.flag"), "utf8"));
    const pidB = Number(readFileSync(join(taskB.worktreePath!, "ready.flag"), "utf8"));

    // Multi-candidate pure Chinese "暂停" MUST trigger disambiguation_required (never create a new task or run)
    const ambigPause = await callApi("POST", "/api/commands", {
      idempotencyKey: "cr04-ambig-pause",
      projectId: proj.id,
      text: "暂停",
    });
    assert.equal(ambigPause.json.action, "disambiguation_required");
    assert.equal(ambigPause.json.candidates.length, 2);

    // Pure Chinese "暂停" with taskId=taskA pauses A without creating a new Run, then "继续" resumes A!
    const runsBeforePause = store.listRunsByTask(taskA.id).length;
    const pauseA = await callApi("POST", "/api/commands", {
      idempotencyKey: "cr04-pause-a",
      projectId: proj.id,
      taskId: taskA.id,
      text: "暂停",
    });
    assert.equal(pauseA.json.action, "control_executed");
    assert.equal(pauseA.json.control, "pause");
    assert.equal(store.listRunsByTask(taskA.id).length, runsBeforePause, "Pause must NOT create a new Run");
    assert.equal(isProcessGroupAlive(pidA), false, "Process group A MUST exit on pause");

    const resumeA = await callApi("POST", "/api/commands", {
      idempotencyKey: "cr04-resume-a",
      projectId: proj.id,
      text: "继续",
    });
    assert.equal(resumeA.json.action, "control_executed");
    assert.equal(resumeA.json.control, "resume");
    assert.equal(resumeA.json.taskId, taskA.id);

    // Send pure Chinese "取消" with explicit taskId=taskA -> must cancel A directly with NO new Run created!
    const runsBeforeCancel = store.listRunsByTask(taskA.id).length;
    const cancelRes = await callApi("POST", "/api/commands", {
      idempotencyKey: "cr04-cancel-a",
      projectId: proj.id,
      taskId: taskA.id,
      text: "取消",
    });
    assert.equal(cancelRes.json.action, "control_executed");
    assert.equal(cancelRes.json.control, "cancel");
    assert.equal(store.listRunsByTask(taskA.id).length, runsBeforeCancel, "Cancel must NOT create a new Run");

    // Task B completes naturally and writes b_done.txt
    await waitForStatus(store, taskB.id, ["ready_for_review"], 5000);
    assert.equal(existsSync(join(taskB.worktreePath!, "b_done.txt")), true, "Task B must finish naturally");
    assert.equal(existsSync(join(taskA.worktreePath!, "a_late.txt")), false, "Task A must produce no delayed write");
    assert.equal(isProcessGroupAlive(pidB), false, "Process group B exited cleanly");

    runtime.discardTaskChanges(taskA.id, { confirmDiscard: true });
    runtime.discardTaskChanges(taskB.id, { confirmDiscard: true });
  } finally {
    await runtime.shutdownAll();
    await server.stop();
    store.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("Product Audit Regressions: U01, U02, U03, U04 & U06", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "harness-product-audit-"));
  const gitRepoDir = join(baseDir, "git-repo");
  createRepo(gitRepoDir, "main");
  const plainDir = join(baseDir, "plain-dir");
  mkdirSync(plainDir, { recursive: true });
  const dataDir = join(baseDir, "data");
  mkdirSync(dataDir, { recursive: true });

  const store = new HarnessStore(join(dataDir, "harness.db"));
  const observedRuns: Array<{ taskId: string; executorId: string; permLevel: string; cwd: string }> = [];
  const activeRunResolvers = new Map<string, () => void>();

  const makeControllableAdapter = (id: string): ExecutorAdapter => ({
    id,
    displayName: id,
    defaultModel: `${id}-model`,
    capabilities: {
      streaming: true,
      approvalGate: false,
      cooperativeCancel: true,
      sessionResume: false,
      worktreeWrite: true,
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: "verified",
    },
    async checkHealth() {
      return { available: true };
    },
    async startRun(req) {
      observedRuns.push({
        taskId: req.taskId,
        executorId: id,
        permLevel: req.permLevel,
        cwd: req.cwd,
      });
      let finish!: () => void;
      const done = new Promise<ExecutorRunResult>((resolve) => {
        finish = () => resolve({ stopReason: "completed", summary: `${id} done` });
        activeRunResolvers.set(req.runId, finish);
      });
      return {
        runId: req.runId,
        requestCancel() {
          finish();
        },
        async confirmStop() {
          finish();
          return {
            confirmed: true,
            cancelSent: false,
            method: "already_exited",
            exitCode: 0,
            exitSignal: null,
            confirmedAt: new Date().toISOString(),
          };
        },
        done,
      };
    },
  });

  const registry = new ExecutorRegistry();
  registry.register(makeControllableAdapter("agy-acp"));
  registry.register(makeControllableAdapter("codex-exec"));

  const runtime = new TaskRuntimeEngine({ dataDir, store, registry });
  const router = new CommandRouter(runtime);

  t.after(async () => {
    for (const resolve of activeRunResolvers.values()) resolve();
    await runtime.shutdownAll();
    store.close();
    rmSync(baseDir, { recursive: true, force: true });
  });

  // --- U03: Plain directory defaults to worktree_write; Git repo defaults to worktree_write ---
  const gitProj = runtime.registerProject({
    name: "git-app",
    rootPath: gitRepoDir,
    scopePartition: "work",
    defaultExecutorId: "agy-acp",
  });
  const plainProj = runtime.registerProject({
    name: "plain-folder",
    rootPath: plainDir,
    scopePartition: "work",
    defaultExecutorId: "agy-acp",
  });
  assert.equal(gitProj.isGitRepo, true);
  assert.equal(gitProj.defaultPermLevel, "worktree_write");
  assert.equal(plainProj.isGitRepo, false);
  assert.equal(plainProj.defaultPermLevel, "worktree_write", "U03: non-Git directory MUST default to worktree_write");

  // U03: Unbound project MUST refuse writable task and never fall back to process.cwd()
  await assert.rejects(
    () =>
      runtime.createAndStartTask({
        projectId: null,
        title: "unbound-write",
        goal: "write without project",
        permLevel: "worktree_write",
      }),
    /未绑定本地项目/
  );
  await assert.rejects(() => runtime.createAndStartTask({
    projectId: null,
    title: "unbound-ro",
    goal: "read only question",
    permLevel: "read_only",
  }), /未绑定本地项目/);

  // U03: Non-Git explicit direct-write MUST enforce directory-level write mutex
  const updatedPlain = runtime.updateProject(plainProj.id, { defaultPermLevel: "worktree_write" })!;
  assert.equal(updatedPlain.defaultPermLevel, "worktree_write");
  const plainWrite1 = await runtime.createAndStartTask({
    projectId: plainProj.id,
    title: "plain-w1",
    goal: "first write",
    permLevel: "worktree_write",
  });
  await assert.rejects(
    () =>
      runtime.createAndStartTask({
        projectId: plainProj.id,
        title: "plain-w2",
        goal: "second concurrent write",
        permLevel: "worktree_write",
      }),
    /不支持多任务并发写入/
  );
  await assert.rejects(() => runtime.createAndStartTask({
    projectId: plainProj.id,
    title: "plain-ro",
    goal: "read while writing",
    permLevel: "read_only",
  }), /目录写互斥冲突/);
  activeRunResolvers.get(plainWrite1.run!.id)?.();
  await waitForStatus(store, plainWrite1.task.id, ["ready_for_review"]);

  // --- U06: Recommended pause phrase & control disambiguation contract ---
  assert.equal(detectControlIntent("先暂停当前进行中的子代理"), "pause");
  assert.equal(detectControlIntent("先暂停刚才那个任务"), "pause");
  assert.equal(detectControlIntent("暂停功能怎么实现"), null);

  const runTask1 = await runtime.createAndStartTask({
    projectId: gitProj.id,
    title: "整理登录接口",
    goal: "refactor login",
    permLevel: "worktree_write",
  });
  const runTask2 = await runtime.createAndStartTask({
    projectId: gitProj.id,
    title: "优化图表渲染",
    goal: "optimize chart",
    permLevel: "worktree_write",
  });

  // Two active tasks -> control pause returns disambiguation with kind="control" & allowCreateNew=false
  const pauseDisambig = await router.handleCommand({
    idempotencyKey: "u06-pause-disambig",
    projectId: gitProj.id,
    text: "先暂停当前进行中的子代理",
  });
  assert.equal(pauseDisambig.action, "disambiguation_required");
  assert.equal(pauseDisambig.kind, "control");
  assert.equal(pauseDisambig.allowCreateNew, false);

  // --- U04: Appending from Super Assistant to a running task with queued items MUST queue (not interrupt/wipe) ---
  await runtime.appendInstruction(runTask1.task.id, {
    text: "已有排队要求1",
    mode: "queue",
    addAsConstraint: false,
  });
  assert.equal(runtime.getQueuedSupplements(runTask1.task.id).length, 1);

  const runsBeforeAppend = store.listRunsByTask(runTask1.task.id).length;
  // --- U01: Preserving write access + explicit executor across disambiguation selection ---
  const u01Selected = await router.handleCommand({
    idempotencyKey: "u01-selected-ro",
    projectId: gitProj.id,
    taskId: runTask1.task.id,
    executorId: "codex-exec",
    permLevel: "read_only",
    text: "综合说明两组接口异同",
  });
  assert.equal(u01Selected.action, "task_appended");
  assert.equal(u01Selected.queued, true, "U04: Super Assistant append while running must queue instead of interrupting");
  assert.equal(store.listRunsByTask(runTask1.task.id).length, runsBeforeAppend);
  assert.equal(runtime.getQueuedSupplements(runTask1.task.id).length, 2, "Existing queued supplement must be preserved");

  // Finish initial run of runTask1 -> auto-drains queued supplements and MUST respect write access + codex-exec!
  const beforeDrainCount = observedRuns.length;
  // A writable turn must make a real change before queued work can drain.
  writeFileSync(join(runTask1.task.worktreePath!, "src/unaccepted.ts"), "export const login = 1;\n");
  activeRunResolvers.get(runTask1.run!.id)?.();
  for (let i = 0; i < 100 && observedRuns.length === beforeDrainCount; i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.ok(observedRuns.length > beforeDrainCount, "Queued supplements should auto-start next run");
  const drainedRun = observedRuns[observedRuns.length - 1];
  assert.equal(drainedRun.taskId, runTask1.task.id);
  assert.equal(drainedRun.permLevel, "worktree_write", "U01: worktree_write MUST survive disambiguation & queued drain");
  assert.equal(drainedRun.executorId, "codex-exec", "U01: explicit executorId MUST survive disambiguation & drain");

  // Finish remaining runs
  writeFileSync(join(runTask1.task.worktreePath!, "src/unaccepted.ts"), "export const login = 2;\n");
  for (const resolve of activeRunResolvers.values()) resolve();
  await waitForStatus(store, runTask1.task.id, ["ready_for_review"]);
  await waitForStatus(store, runTask2.task.id, ["ready_for_review"]);

  // --- U02: deleteTask & discardTaskChanges refuse unconfirmed destruction of undelivered files ---
  writeFileSync(join(runTask1.task.worktreePath!, "src/unaccepted.ts"), "export const keep = true;\n");
  const summary = runtime.inspectTaskUndelivered(runTask1.task.id);
  assert.equal(summary.hasAny, true);
  assert.equal(summary.changedFileCount, 1);
  assert.ok(summary.changedFiles.includes("src/unaccepted.ts"));

  assert.throws(() => runtime.deleteTask(runTask1.task.id), /未交付/);
  assert.throws(() => runtime.discardTaskChanges(runTask1.task.id), /未交付/);
  assert.equal(existsSync(join(runTask1.task.worktreePath!, "src/unaccepted.ts")), true, "Unconfirmed delete MUST keep files");

  assert.equal(runtime.deleteTask(runTask1.task.id, { confirmDiscard: true }), true);
  assert.equal(existsSync(runTask1.task.worktreePath!), false);
  assert.equal(runtime.deleteTask(runTask2.task.id), true, "Clean task with zero undelivered work can delete directly");
});

test("AGY silence only asks once, skips approval time and resumes on progress without resending", async t => {
  const dir = mkdtempSync(join(tmpdir(), "acp-silence-"));
  const { HOME, PATH } = process.env;
  process.env.HOME = dir;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(() => {
    process.env.HOME = HOME;
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "agy"), `#!/usr/bin/env node
const lines = require("node:readline").createInterface({input: process.stdin});
const send = msg => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}));
let prompt;
lines.on("line", line => {
  const {id,method} = JSON.parse(line);
  if (method === "session/cancel" || (prompt && method === "session/prompt")) process.exit(2);
  if (method === "session/prompt") {
    prompt = id;
    return send({id:999,method:"session/request_permission",params:{sessionId:"saved",options:[]}});
  }
  if (id === 999) {
    const update = () => send({method:"session/update",params:{sessionId:"saved",update:{sessionUpdate:"tool_call"}}});
    for (let i=1;i<=5;i++) setTimeout(update, i*50);
    setTimeout(update, 1050);
    setTimeout(() => send({id:prompt,result:{stopReason:"end_turn"}}), 1130);
    return;
  }
  send({id,result:{}});
});
`, { mode: 0o755 });
  const events: string[] = [];
  const handle = await new AgyAcpAdapter().startRun({
    taskId: "task", runId: "run", cwd: dir, logFilePath: join(dir, "run.log"),
    resumeSessionId: "saved", prompt: "continue", permLevel: "worktree_write", timeoutMs: 180,
    onStream: () => {},
    onPermissionRequest: async () => {
      await new Promise(r => setTimeout(r, 360));
      events.push("approved");
      return { outcome: "cancelled", reason: "test" };
    },
    onIdleChange: resume => {
      if (!resume) {
        if (events.at(-1) === "idle") events.push("clear");
        return;
      }
      events.push("idle");
      if (events.length === 2) setTimeout(resume, 280);
    },
  });
  try {
    const result = await handle.done;
    assert.equal(result.stopReason, "completed", result.errorMessage);
    assert.deepEqual(events, ["approved", "idle", "clear", "idle", "clear"]);
  } finally {
    await handle.confirmStop();
  }
});

test("idle decisions bind to one reminder and only explicit pause stops the run", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "idle-decisions-"));
  const store = new HarnessStore(join(dataDir, "harness.db"));
  const registry = new ExecutorRegistry();
  const adapter = makeSimpleAdapter("agy-acp");
  let notify!: NonNullable<ExecutorRunRequest["onIdleChange"]>;
  let stops = 0;
  const start = adapter.startRun;
  adapter.startRun = async req => {
    notify = req.onIdleChange!;
    return { ...await start(req), done: new Promise<ExecutorRunResult>(() => {}),
      requestCancel: () => { stops++; } };
  };
  registry.register(adapter);
  const rt = new TaskRuntimeEngine({ dataDir, store, registry });
  t.after(async () => {
    await rt.shutdownAll();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const project = rt.registerProject({name:"test", rootPath:dataDir, scopePartition:"work", defaultExecutorId:"agy-acp"});
  const {task} = await new CommandRouter(rt).handleCommand({
    idempotencyKey:"idle", text:"检查项目文件", projectId:project.id, executorId:"agy-acp",
  });
  notify(() => notify());
  const first = rt.getIdlePrompt(task.id)!;
  assert.equal(store.getTask(task.id)?.status, "needs_input");
  assert.equal(await rt.resolveIdlePrompt(task.id, first.id, first.runId, "continue"), true);
  assert.equal(store.getTask(task.id)?.status, "running");
  notify(() => notify());
  const second = rt.getIdlePrompt(task.id)!;
  assert.equal(await rt.resolveIdlePrompt(task.id, first.id, first.runId, "pause"), false);
  assert.equal(stops, 0);
  assert.equal(store.listRunsByTask(task.id).length, 1);
  assert.equal(await rt.resolveIdlePrompt(task.id, second.id, second.runId, "pause"), true);
  assert.equal(stops, 1);
  assert.equal(store.getTask(task.id)?.status, "paused");
  assert.equal(rt.getIdlePrompt(task.id), null);
});
