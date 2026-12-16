import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { ExecutorCapabilities, PermissionOutcome } from "@personal-agent/shared";
import {
  CommandRouter,
  CoreDaemonServer,
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
  type AssistantBrain,
  type ExecutorAdapter,
  type ExecutorRunHandle,
  type ExecutorRunRequest,
  type ExecutorRunResult,
} from "../src/index.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createTempGitRepo(repoDir: string, branch = "feat/m1-test"): void {
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src/index.ts"), 'export const VERSION = "1.0.0";\n');
  git(repoDir, ["init", "-b", branch]);
  git(repoDir, ["config", "user.name", "Test Bot"]);
  git(repoDir, ["config", "user.email", "test@local"]);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "chore: init"]);
}

class DeterministicMockAdapter implements ExecutorAdapter {
  public readonly id = "mock-coder";
  public readonly displayName = "Deterministic Mock Coder";
  public readonly defaultModel = "mock-v1";
  public readonly capabilities: ExecutorCapabilities = {
    streaming: true,
    approvalGate: true,
    cooperativeCancel: true,
    sessionResume: true,
    worktreeWrite: true,
    structuredOutput: false,
    quotaQuery: false,
    verifiedLevel: "verified",
  };
  public runCount = 0;
  public recordedRuns: Array<{ permLevel: string; resumeSessionId: string | null | undefined }> = [];

  async checkHealth() {
    return { executorId: this.id, available: true, version: "1.0.0" };
  }

  async startRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
    this.runCount++;
    this.recordedRuns.push({ permLevel: req.permLevel, resumeSessionId: req.resumeSessionId });
    req.onRuntimeInfo?.({ externalSessionId: `mock-sess-${this.runCount}` });
    let cancelled = false;
    let cancelResolve: (() => void) | null = null;

    const done: Promise<ExecutorRunResult> = (async () => {
      req.onStream({ channel: "thought", data: { text: "starting mock run" } });

      // Permission test hook (only allow_once option to test fail-closed reject)
      if (req.prompt.includes("TRIGGER_MISSING_REJECT_PERM")) {
        const outcome: PermissionOutcome = await req.onPermissionRequest({
          externalRequestId: "ext-req-1",
          toolName: "run_command",
          toolSummary: "rm -rf dangerous",
          toolArgs: { cmd: "rm -rf dangerous" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        });
        if (outcome.outcome === "selected" && outcome.optionId === "allow") {
          writeFileSync(join(req.cwd, "src/unexpected_write.ts"), "bad\n");
        }
        return { stopReason: "completed", summary: `perm outcome=${outcome.outcome}` };
      }

      // Read-only narrowed runs never perform writes or long-running loops
      if (req.permLevel === "read_only") {
        return { stopReason: "completed", summary: "read-only analysis complete" };
      }

      // Long-running task for T03 cancellation test
      if (req.prompt.includes("LONG_RUNNING_TASK")) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 10_000);
          timer.unref();
          cancelResolve = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        if (cancelled) {
          return { stopReason: "cancelled", summary: "cancelled cleanly" };
        }
        writeFileSync(join(req.cwd, "src/should_not_exist.ts"), "late write\n");
        return { stopReason: "completed", summary: "done" };
      }

      if (req.prompt.includes("JWT 过期时间改成 7 天")) {
        writeFileSync(join(req.cwd, "src/auth.ts"), "export const ttlDays = 7;\n");
      } else if (req.prompt.includes("帮我重构登录鉴权") && !req.prompt.includes("不改代码")) {
        writeFileSync(join(req.cwd, "src/auth.ts"), "export const ttlDays = 1;\n");
      }
      // Standard file writer (match Goal line so truncated Task Title never shadows content)
      const m = req.prompt.match(/Goal:\s*WRITE:([^=\s]+)=([^\n]+)/) ?? req.prompt.match(/WRITE:([^=\s]+)=([^\n]+)/);
      if (m) {
        const [, relPath, content] = m;
        await new Promise((r) => setTimeout(r, 40));
        if (cancelled) return { stopReason: "cancelled", summary: "cancelled" };
        writeFileSync(join(req.cwd, relPath), `${content}\n`);
        req.onStream({ channel: "text", data: { text: `Wrote ${relPath}` } });
        return { stopReason: "completed", summary: `Wrote ${relPath}` };
      }

      return { stopReason: "completed", summary: "noop" };
    })();

    return {
      done,
      requestCancel: () => {
        cancelled = true;
        cancelResolve?.();
      },
      confirmStop: async () => {
        cancelled = true;
        cancelResolve?.();
        await done.catch(() => undefined);
        return {
          confirmed: true,
          cancelSent: cancelled,
          method: "already_exited",
          exitCode: 0,
          exitSignal: null,
          confirmedAt: new Date().toISOString(),
        };
      },
    };
  }
}

async function api(server: CoreDaemonServer, method: string, path: string, body?: unknown) {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${server.authToken}`,
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as any;
  return { status: res.status, json };
}

async function waitForTaskStatus(store: HarnessStore, taskId: string, expected: string[], timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = store.getTask(taskId);
    if (t && expected.includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for task ${taskId} to reach ${expected.join("|")}, got ${store.getTask(taskId)?.status}`);
}

test("M1 Integration Suite: T01, T02, T03, T04, T06, T07 & Disambiguation", async () => {
  const baseDir = join(tmpdir(), `harness-m1-test-${Date.now()}`);
  const dataDir = join(baseDir, "data");
  const repoDir = join(baseDir, "repo");
  mkdirSync(dataDir, { recursive: true });
  createTempGitRepo(repoDir, "feat/m1-test");

  const store = new HarnessStore(join(dataDir, "harness.db"));
  const registry = new ExecutorRegistry();
  const mockExec = new DeterministicMockAdapter();
  registry.register(mockExec);

  const runtime = new TaskRuntimeEngine({ dataDir, store, registry });
  const router = new CommandRouter(runtime);
  const server = new CoreDaemonServer({ runtime, router, port: 0 });
  await server.start();

  try {
    // Unauthorized requests must be rejected
    const unauth = await fetch(`${server.baseUrl}/api/tasks`);
    assert.equal(unauth.status, 401);

    // Register Git project (non-main branch feat/m1-test)
    const projRes = await api(server, "POST", "/api/projects", {
      name: "demo-repo",
      rootPath: repoDir,
      defaultExecutorId: "mock-coder",
    });
    assert.equal(projRes.status, 201);
    const projectId = projRes.json.project.id as string;
    assert.equal(projRes.json.project.isGitRepo, true);
    assert.equal(projRes.json.project.defaultBranch, "feat/m1-test");

    // ---------- T01: Idempotent duplicate delivery + parallel isolated writes ----------
    const cmd1 = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-dup-001",
      projectId,
      text: "WRITE:src/a.ts=export_const_a=1;",
      executorId: "mock-coder",
    });
    assert.equal(cmd1.status, 200);
    assert.equal(cmd1.json.action, "task_created");
    assert.equal(cmd1.json.deduplicated, false);

    // Duplicate delivery with same idempotencyKey MUST NOT create second task or run
    const cmd1Dup = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-dup-001",
      projectId,
      text: "WRITE:src/a.ts=export_const_a=1;",
      executorId: "mock-coder",
    });
    assert.equal(cmd1Dup.status, 200);
    assert.equal(cmd1Dup.json.deduplicated, true);
    assert.equal(cmd1Dup.json.task.id, cmd1.json.task.id);

    // Second independent parallel task on same repo
    const cmd2 = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-indep-002",
      projectId,
      text: "WRITE:src/b.ts=export_const_b=2;",
      executorId: "mock-coder",
    });
    assert.equal(cmd2.status, 200);
    assert.notEqual(cmd2.json.task.id, cmd1.json.task.id);

    const taskA = await waitForTaskStatus(store, cmd1.json.task.id, ["ready_for_review"]);
    const taskB = await waitForTaskStatus(store, cmd2.json.task.id, ["ready_for_review"]);
    assert.equal(mockExec.runCount, 2, "Duplicate command must not trigger a 3rd run");
    assert.equal(existsSync(join(taskA.worktreePath!, "src/a.ts")), true);
    assert.equal(existsSync(join(taskB.worktreePath!, "src/b.ts")), true);
    assert.equal(existsSync(join(taskA.worktreePath!, "src/b.ts")), false, "Worktrees must be isolated");

    // ---------- T06 & T07: Snapshot TOCTOU guard, IDE edit detection, conflict preservation, clean merge ----------
    const snapARes = await api(server, "POST", `/api/tasks/${taskA.id}/snapshot`);
    assert.equal(snapARes.status, 200);
    const snapAId = snapARes.json.snapshot.id as string;

    // Simulate IDE edit in Worktree A after preview -> merge must fail with 409 candidate_changed_since_review
    writeFileSync(join(taskA.worktreePath!, "src/a.ts"), "export_const_a=999; // IDE edit\n");
    const staleMerge = await api(server, "POST", `/api/tasks/${taskA.id}/merge`, { snapshotId: snapAId });
    assert.equal(staleMerge.status, 409);
    assert.equal(staleMerge.json.mergeResult.reason, "candidate_changed_since_review");
    assert.equal(existsSync(taskA.worktreePath!), true, "Worktree A must be preserved after stale rejection");

    // Re-capture fresh snapshot and merge cleanly into non-main branch feat/m1-test
    const freshSnapA = await api(server, "POST", `/api/tasks/${taskA.id}/snapshot`);
    const cleanMergeA = await api(server, "POST", `/api/tasks/${taskA.id}/merge`, {
      snapshotId: freshSnapA.json.snapshot.id,
    });
    assert.equal(cleanMergeA.status, 200);
    assert.equal(cleanMergeA.json.mergeResult.merged, true);
    assert.equal(cleanMergeA.json.task.status, "archived");
    assert.equal(existsSync(join(repoDir, "src/a.ts")), true);
    assert.equal(existsSync(taskA.worktreePath!), false, "Worktree A should be cleaned after verified merge");

    // Simulate dirty target repo on Task B -> merge must fail cleanly & preserve both sides
    const snapB = await api(server, "POST", `/api/tasks/${taskB.id}/snapshot`);
    writeFileSync(join(repoDir, "src/index.ts"), 'export const VERSION = "dirty-local";\n');
    const dirtyMergeB = await api(server, "POST", `/api/tasks/${taskB.id}/merge`, {
      snapshotId: snapB.json.snapshot.id,
    });
    assert.equal(dirtyMergeB.status, 409);
    assert.equal(dirtyMergeB.json.mergeResult.reason, "target_repo_dirty");
    assert.equal(readFileSync(join(repoDir, "src/index.ts"), "utf8").includes("dirty-local"), true);
    assert.equal(existsSync(taskB.worktreePath!), true);
    git(repoDir, ["checkout", "--", "src/index.ts"]);

    // Cleanly merge Task B
    const cleanMergeB = await api(server, "POST", `/api/tasks/${taskB.id}/merge`, {
      snapshotId: snapB.json.snapshot.id,
    });
    assert.equal(cleanMergeB.status, 200);
    assert.equal(existsSync(join(repoDir, "src/b.ts")), true);

    // ---------- T02: Fail-closed approval when reject_once option is missing ----------
    const permCmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-perm-003",
      projectId,
      text: "TRIGGER_MISSING_REJECT_PERM",
      executorId: "mock-coder",
    });
    const permTask = await waitForTaskStatus(store, permCmd.json.task.id, ["needs_input"]);
    const approvals = store.listApprovals(permTask.id);
    assert.equal(approvals.length, 1);

    const resolveRes = await api(server, "POST", `/api/approvals/${approvals[0].id}/resolve`, {
      runId: approvals[0].runId,
      decision: "reject_once",
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.json.outcome.outcome, "cancelled");
    assert.equal(resolveRes.json.approval.status, "cancelled_fail_closed");

    await waitForTaskStatus(store, permTask.id, ["ready_for_review"]);
    assert.equal(
      existsSync(join(permTask.worktreePath!, "src/unexpected_write.ts")),
      false,
      "Fail-closed reject must never execute allowed tool"
    );
    await api(server, "POST", `/api/tasks/${permTask.id}/discard`);

    // ---------- T03 + Disambiguation: Two running tasks -> ambiguous pause prompts user; cancel A only, B completes ----------
    const longA = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-long-a",
      projectId,
      text: "LONG_RUNNING_TASK A",
      executorId: "mock-coder",
    });
    const longB = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-long-b",
      projectId,
      text: "LONG_RUNNING_TASK B",
      executorId: "mock-coder",
    });
    await waitForTaskStatus(store, longA.json.task.id, ["running"]);
    await waitForTaskStatus(store, longB.json.task.id, ["running"]);

    // Ambiguous control command MUST trigger disambiguation_required instead of pausing both
    const ambig = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-ambig-pause",
      text: "先暂停",
    });
    assert.equal(ambig.json.action, "disambiguation_required");
    assert.equal(ambig.json.candidates.length, 2);

    // Explicitly cancel A only -> A confirmed stopped, B remains running
    const cancelA = await api(server, "POST", `/api/tasks/${longA.json.task.id}/cancel`);
    assert.equal(cancelA.status, 200);
    assert.equal(cancelA.json.stopEvidence.confirmed, true);
    assert.equal(cancelA.json.stopEvidence.cancelSent, true);
    assert.equal(store.getTask(longA.json.task.id)?.status, "cancelled");
    assert.equal(store.getTask(longB.json.task.id)?.status, "running");

    // Clean up B
    await api(server, "POST", `/api/tasks/${longB.json.task.id}/cancel`);
    await api(server, "POST", `/api/tasks/${longA.json.task.id}/discard`);
    await api(server, "POST", `/api/tasks/${longB.json.task.id}/discard`);

    // ---------- T04: WS reconnect replay via `afterSeq` + Daemon boot recovery ----------
    const replayed: any[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${server.wsUrl}?token=${server.authToken}&afterSeq=0`);
      ws.on("error", reject);
      ws.on("message", (buf) => {
        const msg = JSON.parse(buf.toString());
        replayed.push(msg);
        if (msg.type === "replay_complete") {
          ws.close();
          resolve();
        }
      });
    });
    const replayEvents = replayed.filter((m) => m.type === "event");
    assert.ok(replayEvents.length >= 5, "WS reconnect should replay historical events cleanly");

    // Simulate interrupted run with exited PID left open before daemon crash -> boot recovery pauses without auto-retrying
    const crashedTask = store.createTaskWithEvent({ title: "crashed-task", goal: "test crash recovery" }).task;
    const crashedRun = store.startRun(crashedTask.id, { executorId: "mock-coder" }).run;
    store.updateRunRuntimeInfo(crashedRun.id, { pid: 999999 });
    const recovered = runtime.recoverOnBoot(() => false);
    assert.equal(recovered.length, 1);
    assert.equal(store.getTask(crashedTask.id)?.status, "paused");
    assert.equal(store.getTask(crashedTask.id)?.activeRunId, null);

    // ---------- B03: Permission narrowing + fresh session isolation + ceiling enforcement ----------
    // 1. Register a read-only reviewer adapter (worktreeWrite: false)
    const readOnlyReviewer: ExecutorAdapter = {
      id: "mock-reviewer",
      displayName: "Read-Only Reviewer",
      defaultModel: "rev-v1",
      capabilities: {
        streaming: true,
        approvalGate: false,
        cooperativeCancel: true,
        sessionResume: false,
        worktreeWrite: false,
        structuredOutput: true,
        quotaQuery: false,
        verifiedLevel: "verified",
      },
      async checkHealth() {
        return { executorId: "mock-reviewer", available: true };
      },
      async startRun(req) {
        return {
          done: Promise.resolve({ stopReason: "completed", summary: `reviewed in ${req.permLevel}` }),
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
    registry.register(readOnlyReviewer);
    store.upsertExecutorConfig({
      executorId: readOnlyReviewer.id,
      displayName: readOnlyReviewer.displayName,
      capabilities: readOnlyReviewer.capabilities,
    });

    // 2. Writable task handoff checks executor capabilities
    const b03Cmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-b03-write",
      projectId,
      text: "WRITE:src/b03.ts=export_const_x=1;",
      executorId: "mock-coder",
    });
    const b03Task = await waitForTaskStatus(store, b03Cmd.json.task.id, ["ready_for_review"]);

    // 2a. Same executor with forceFreshSession=true must NOT reuse externalSessionId
    const freshHandoff = await api(server, "POST", `/api/tasks/${b03Task.id}/handoff`, {
      executorId: "mock-coder",
      forceFreshSession: true,
      additionalInstruction: "Independent re-check",
    });
    assert.equal(freshHandoff.status, 200);
    await waitForTaskStatus(store, b03Task.id, ["ready_for_review"]);
    const lastRecorded = mockExec.recordedRuns[mockExec.recordedRuns.length - 1];
    assert.equal(lastRecorded.resumeSessionId, null, "forceFreshSession=true must not reuse prior session");

    // Legacy overrides cannot bypass the executor write capability check.
    const reviewHandoff = await api(server, "POST", `/api/tasks/${b03Task.id}/handoff`, {
      executorId: "mock-reviewer",
      permLevelOverride: "read_only",
      additionalInstruction: "Audit diff strictly read-only",
    });
    assert.equal(reviewHandoff.status, 422);
    await waitForTaskStatus(store, b03Task.id, ["ready_for_review"]);
    await api(server, "POST", `/api/tasks/${b03Task.id}/discard`);

    // A legacy analysis request can continue with a writing step.
    const roCmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-b03-ro",
      projectId,
      text: "Inspect architecture only",
      executorId: "mock-coder",
      permLevel: "read_only",
    });
    const roTask = await waitForTaskStatus(store, roCmd.json.task.id, ["ready_for_review"]);
    const widenAttempt = await api(server, "POST", `/api/tasks/${roTask.id}/handoff`, {
      executorId: "mock-coder",
      permLevelOverride: "worktree_write",
    });
    assert.equal(widenAttempt.status, 200);
    assert.equal(roTask.permLevel, "worktree_write");
    await waitForTaskStatus(store, roTask.id, ["ready_for_review"]);

    // ---------- Project-scoped control routing ----------
    // Create a second Git repo & register Project B
    const repoDirB = join(baseDir, "repo-beta");
    mkdirSync(join(repoDirB, "src"), { recursive: true });
    writeFileSync(join(repoDirB, "src/index.ts"), 'export const BETA = 1;\n');
    git(repoDirB, ["init", "-b", "develop"]);
    git(repoDirB, ["config", "user.email", "test@local"]);
    git(repoDirB, ["config", "user.name", "Test User"]);
    git(repoDirB, ["add", "."]);
    git(repoDirB, ["commit", "-m", "init beta"]);

    const projBRes = await api(server, "POST", "/api/projects", {
      name: "demo-beta",
      rootPath: repoDirB,
      defaultExecutorId: "mock-coder",
    });
    assert.equal(projBRes.status, 201);
    const projectBId = projBRes.json.project.id as string;

    const runA = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-scope-a",
      projectId,
      text: "LONG_RUNNING_TASK scopeA",
      executorId: "mock-coder",
    });
    const runB = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-scope-b",
      projectId: projectBId,
      text: "LONG_RUNNING_TASK scopeB",
      executorId: "mock-coder",
    });
    await waitForTaskStatus(store, runA.json.task.id, ["running"]);
    await waitForTaskStatus(store, runB.json.task.id, ["running"]);

    // Scoped pause with projectId=projectA pauses A directly without touching B
    const scopedPauseA = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-scope-pause-a",
      projectId,
      text: "先暂停",
    });
    assert.equal(scopedPauseA.json.action, "control_executed");
    assert.equal(scopedPauseA.json.taskId, runA.json.task.id);
    assert.equal(store.getTask(runA.json.task.id)?.status, "paused");
    assert.equal(store.getTask(runB.json.task.id)?.status, "running");

    // Explicit @demo-beta anchor overrides ambient projectId=projectA
    const anchoredPauseB = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-scope-pause-b",
      projectId,
      text: "@demo-beta 先暂停",
    });
    assert.equal(anchoredPauseB.json.action, "control_executed");
    assert.equal(anchoredPauseB.json.taskId, runB.json.task.id);
    assert.equal(store.getTask(runB.json.task.id)?.status, "paused");

    await api(server, "POST", `/api/tasks/${runA.json.task.id}/discard`);
    await api(server, "POST", `/api/tasks/${runB.json.task.id}/discard`);

    // ---------- Super Assistant follow-up supplement + subagent append (queue & interrupt) ----------
    // 1. URL analysis request gets a clean readable title & write permission (no ugly truncated URL)
    const wikiCmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-wiki-analyze",
      projectId: projectBId,
      text: "https://xpdvqovuzj7.jp.larksuite.com/wiki/SaQtwf9p1iyloYkSPMYjdhespng 分析一下这个需求",
      executorId: "mock-coder",
    });
    assert.equal(wikiCmd.json.action, "task_created");
    const wikiTaskId = wikiCmd.json.task.id as string;
    assert.equal(wikiCmd.json.task.permLevel, "worktree_write");
    assert.equal(wikiCmd.json.task.title.includes("飞书文档"), true);
    assert.equal(wikiCmd.json.task.title.includes("https://"), false);
    await waitForTaskStatus(store, wikiTaskId, ["ready_for_review"]);

    // 2. Follow-up constraint right after in Super Assistant appends to the SAME subagent (does NOT create a 2nd one)
    const beforeCount = store.listTasks({ projectId: projectBId }).length;
    const followUpCmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-wiki-followup",
      projectId: projectBId,
      text: "先出方案，不要改代码",
    });
    assert.equal(followUpCmd.json.action, "task_appended");
    assert.equal(followUpCmd.json.taskId, wikiTaskId);
    assert.equal(store.listTasks({ projectId: projectBId }).length, beforeCount);
    await waitForTaskStatus(store, wikiTaskId, ["ready_for_review"]);
    assert.equal(store.getTask(wikiTaskId)?.constraints.includes("先出方案，不要改代码"), true);

    // 3. Direct subagent-level append: queue mode while running, then interrupt mode
    const activeSub = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-sub-append",
      projectId: projectBId,
      text: "LONG_RUNNING_TASK subAppend",
      executorId: "mock-coder",
    });
    const subId = activeSub.json.task.id as string;
    await waitForTaskStatus(store, subId, ["running"]);

    const queuedRes = await api(server, "POST", `/api/tasks/${subId}/append`, {
      text: "补充：等这一轮完成后顺便检查日志",
      mode: "queue",
    });
    assert.equal(queuedRes.status, 200);
    assert.equal(queuedRes.json.queued, true);
    assert.equal(queuedRes.json.queuedSupplements.length, 1);

    const detailWithQueue = await api(server, "GET", `/api/tasks/${subId}`);
    assert.equal(detailWithQueue.json.queuedSupplements.length, 1);

    // Interrupt append with read-only constraint stops current run cleanly and applies immediately
    const interruptRes = await api(server, "POST", `/api/tasks/${subId}/append`, {
      text: "先出方案，不要改代码",
      mode: "interrupt",
      executorId: "mock-coder",
    });
    assert.equal(interruptRes.status, 200);
    assert.equal(interruptRes.json.queued, false);
    await waitForTaskStatus(store, subId, ["ready_for_review"]);
    assert.equal(store.getTask(subId)?.constraints.includes("先出方案，不要改代码"), true);
    await api(server, "POST", `/api/tasks/${subId}/discard`);
  } finally {
    await runtime.shutdownAll();
    await server.stop();
    store.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("Super Assistant Semantic Brain Routing, Codex-style Apply Diff, and Daemon Health Fingerprint", async () => {
  const baseDir = join(tmpdir(), `harness-brain-apply-test-${Date.now()}`);
  const dataDir = join(baseDir, "data");
  const repoDir = join(baseDir, "repo");
  mkdirSync(dataDir, { recursive: true });
  createTempGitRepo(repoDir, "feat/apply-test");

  const store = new HarnessStore(join(dataDir, "harness.db"));
  const registry = new ExecutorRegistry();
  registry.register(new DeterministicMockAdapter());

  const mockBrain: AssistantBrain = {
    async decide(ctx) {
      if (ctx.userText.includes("你是什么模型")) {
        return {
          intent: "direct_reply",
          reply: "我是超级助理（AGY 官方订阅常驻主脑），可直接聊天并按需派发子代理。",
          providerLabel: "mock-brain",
        };
      }
      if (ctx.userText.includes("JWT 过期时间")) {
        const authTask = ctx.tasks.find((t) => t.title.includes("鉴权"));
        if (authTask) {
          return {
            intent: "append_task",
            targetTaskId: authTask.id,
            addAsConstraint: true,
            providerLabel: "mock-brain",
          };
        }
      }
      if (ctx.userText.includes("重构登录鉴权")) {
        return {
          intent: "new_task",
          suggestedTitle: "重构登录鉴权模块",
          permLevel: "worktree_write",
          providerLabel: "mock-brain",
        };
      }
      return null;
    },
    async close() {
      return undefined;
    },
  };

  const runtime = new TaskRuntimeEngine({ dataDir, store, registry });
  const router = new CommandRouter(runtime, undefined, mockBrain);
  const server = new CoreDaemonServer({ runtime, router, port: 0 });
  await server.start();

  try {
    // 1. /health reports code fingerprint & activeRunCount
    const healthRes = await fetch(`${server.baseUrl}/health`);
    const health = (await healthRes.json()) as any;
    assert.equal(health.ok, true);
    assert.equal(typeof health.fingerprint, "string");
    assert.ok(health.fingerprint.length >= 8);
    assert.equal(health.activeRunCount, 0);

    const projRes = await api(server, "POST", "/api/projects", {
      name: "brain-repo",
      rootPath: repoDir,
      defaultExecutorId: "mock-coder",
    });
    const projectId = projRes.json.project.id as string;

    // 2. Meta question "你是什么模型" -> direct_reply with ZERO subagents spawned + persisted in assistant_messages
    const metaRes = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-meta-model",
      projectId,
      source: "assistant",
      scopeLabel: "brain-repo",
      text: "你是什么模型",
    });
    assert.equal(metaRes.json.action, "direct_reply");
    assert.equal(store.listTasks({ projectId }).length, 0, "Meta chat must never spawn a subagent");

    const savedFeed = await api(server, "GET", `/api/assistant/messages?projectId=${projectId}`);
    assert.equal(savedFeed.status, 200);
    assert.equal(savedFeed.json.messages.length, 1);
    assert.equal(savedFeed.json.messages[0].inputText, "你是什么模型");

    const clearedFeed = await api(server, "DELETE", `/api/assistant/messages?projectId=${projectId}`);
    assert.equal(clearedFeed.status, 200);
    assert.equal(clearedFeed.json.deleted, 1);

    // 3. Semantic new_task + semantic append_task ("JWT 过期时间改成 7 天" without any keyword prefix!)
    const authRes = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-auth-start",
      projectId,
      text: "帮我重构登录鉴权",
    });
    assert.equal(authRes.json.action, "task_created");
    assert.equal(authRes.json.task.title, "重构登录鉴权模块");
    const authTaskId = authRes.json.task.id as string;
    await waitForTaskStatus(store, authTaskId, ["ready_for_review"]);

    const jwtFollowUp = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-auth-jwt",
      projectId,
      text: "JWT 过期时间改成 7 天",
    });
    assert.equal(jwtFollowUp.json.action, "task_appended");
    assert.equal(jwtFollowUp.json.taskId, authTaskId);
    assert.equal(store.listTasks({ projectId }).length, 1, "Semantic follow-up must not spawn a 2nd subagent");
    await waitForTaskStatus(store, authTaskId, ["ready_for_review"]);

    // 4. Typo fallback ("支出方案，不改代码") also appends to existing task instead of creating a new one
    const typoFollowUp = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-auth-typo",
      projectId,
      text: "支出方案，不改代码",
    });
    assert.equal(typoFollowUp.json.action, "task_appended");
    assert.equal(typoFollowUp.json.taskId, authTaskId);
    assert.equal(store.listTasks({ projectId }).length, 1);
    await waitForTaskStatus(store, authTaskId, ["ready_for_review"]);
    await api(server, "POST", `/api/tasks/${authTaskId}/discard`);

    // 5. Codex-style Apply Diff to working tree (NO auto-commit!)
    const headBefore = git(repoDir, ["rev-parse", "HEAD"]);
    const applyTaskCmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-apply-write",
      projectId,
      text: "WRITE:src/applied_only.ts=export_const_applied=true;",
      executorId: "mock-coder",
      forceNewTask: true,
    });
    const applyTaskId = applyTaskCmd.json.task.id as string;
    const applyTask = await waitForTaskStatus(store, applyTaskId, ["ready_for_review"]);
    const snap = await api(server, "POST", `/api/tasks/${applyTaskId}/snapshot`);
    assert.equal(snap.status, 200);

    const applyRes = await api(server, "POST", `/api/tasks/${applyTaskId}/apply`, {
      snapshotId: snap.json.snapshot.id,
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.applyResult.applied, true);
    assert.equal(existsSync(join(repoDir, "src/applied_only.ts")), true);
    assert.equal(git(repoDir, ["rev-parse", "HEAD"]), headBefore, "Apply must NOT auto-create a git commit");
    assert.equal(git(repoDir, ["status", "--porcelain"]).includes("src/applied_only.ts"), true);
    assert.equal(existsSync(applyTask.worktreePath!), false, "Worktree cleaned after clean apply");
    assert.equal(store.getTask(applyTaskId)?.status, "archived");

    // 6. Apply conflict safety: conflicting local edit on same file aborts cleanly with 409 and preserves local file
    git(repoDir, ["add", "src/applied_only.ts"]);
    git(repoDir, ["commit", "-m", "user manually commits applied file"]);
    const conflictCmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-apply-conflict",
      projectId,
      text: "WRITE:src/applied_only.ts=export_const_applied=agent_version;",
      executorId: "mock-coder",
      forceNewTask: true,
    });
    const conflictTaskId = conflictCmd.json.task.id as string;
    await waitForTaskStatus(store, conflictTaskId, ["ready_for_review"]);
    const conflictSnap = await api(server, "POST", `/api/tasks/${conflictTaskId}/snapshot`);

    // User locally edits same line in repoDir -> apply MUST fail with 409 apply_conflict and leave local edit intact
    writeFileSync(join(repoDir, "src/applied_only.ts"), "export_const_applied=user_local_edit;\n");
    const conflictApply = await api(server, "POST", `/api/tasks/${conflictTaskId}/apply`, {
      snapshotId: conflictSnap.json.snapshot.id,
    });
    assert.equal(conflictApply.status, 409);
    assert.equal(conflictApply.json.applyResult.reason, "apply_conflict");
    assert.equal(readFileSync(join(repoDir, "src/applied_only.ts"), "utf8"), "export_const_applied=user_local_edit;\n");
    git(repoDir, ["checkout", "--", "src/applied_only.ts"]);

    // 7. T06: External edit inside worktree after preview MUST invalidate old snapshot (409 candidate_changed_since_review)
    const conflictTask = store.getTask(conflictTaskId)!;
    writeFileSync(join(conflictTask.worktreePath!, "src/ide_edit.ts"), "export const ide = 1;\n");
    const staleApply = await api(server, "POST", `/api/tasks/${conflictTaskId}/apply`, {
      snapshotId: conflictSnap.json.snapshot.id,
    });
    assert.equal(staleApply.status, 409);
    assert.equal(staleApply.json.applyResult.reason, "candidate_changed_since_review");

    // 8. T08: Verification runner records honest failed -> verified_pass on live snapshot
    const failVerify = await api(server, "POST", `/api/tasks/${conflictTaskId}/verify`, {
      command: "echo 'boom' >&2; exit 1",
    });
    assert.equal(failVerify.status, 200);
    assert.equal(failVerify.json.verificationStatus, "failed");
    assert.equal(failVerify.json.snapshot.verificationStatus, "failed");

    const passVerify = await api(server, "POST", `/api/tasks/${conflictTaskId}/verify`, {
      command: "echo 'all-green-ok'",
    });
    assert.equal(passVerify.status, 200);
    assert.equal(passVerify.json.verificationStatus, "verified_pass");
    assert.equal(passVerify.json.snapshot.verificationStatus, "verified_pass");
    assert.equal(passVerify.json.snapshot.verificationEvidence.includes("all-green-ok"), true);

    // 9. M1-01 + U02: Complete AND unconfirmed DELETE MUST refuse while undelivered changes exist; confirmed DELETE cleans worktree & DB
    const completeRefused = await api(server, "POST", `/api/tasks/${conflictTaskId}/complete`);
    assert.equal(completeRefused.status, 422);
    assert.match(String(completeRefused.json.error), /未交付/);
    assert.equal(existsSync(conflictTask.worktreePath!), true);

    const delRefused = await api(server, "DELETE", `/api/tasks/${conflictTaskId}`);
    assert.equal(delRefused.status, 422);
    assert.match(String(delRefused.json.error), /未交付/);
    assert.equal(existsSync(conflictTask.worktreePath!), true);

    const delRes = await api(server, "DELETE", `/api/tasks/${conflictTaskId}?confirmDiscard=true`);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.deleted, true);
    assert.equal(store.getTask(conflictTaskId), null);
    assert.equal(existsSync(conflictTask.worktreePath!), false);
  } finally {
    await mockBrain.close();
    await runtime.shutdownAll();
    await server.stop();
    store.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
