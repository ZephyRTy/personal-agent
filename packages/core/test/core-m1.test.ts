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

      // Standard file writer
      const m = req.prompt.match(/WRITE:([^=\s]+)=([^\n]+)/);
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

    // Simulate interrupted run left open before daemon crash -> boot recovery pauses without auto-retrying
    const crashedTask = store.createTaskWithEvent({ title: "crashed-task", goal: "test crash recovery" }).task;
    store.startRun(crashedTask.id, { executorId: "mock-coder" });
    const recovered = runtime.recoverOnBoot();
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

    // 2. Writable task hands off a read_only review step to a read-only executor -> succeeds!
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

    // 2b. Narrowing worktree_write -> read_only allows running on a read-only reviewer adapter
    const reviewHandoff = await api(server, "POST", `/api/tasks/${b03Task.id}/handoff`, {
      executorId: "mock-reviewer",
      permLevelOverride: "read_only",
      additionalInstruction: "Audit diff strictly read-only",
    });
    assert.equal(reviewHandoff.status, 200);
    await waitForTaskStatus(store, b03Task.id, ["ready_for_review"]);
    await api(server, "POST", `/api/tasks/${b03Task.id}/discard`);

    // 3. Read-only task attempting to widen to worktree_write MUST be rejected (422)
    const roCmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-b03-ro",
      projectId,
      text: "Inspect architecture only",
      executorId: "mock-reviewer",
      permLevel: "read_only",
    });
    const roTask = await waitForTaskStatus(store, roCmd.json.task.id, ["ready_for_review"]);
    const widenAttempt = await api(server, "POST", `/api/tasks/${roTask.id}/handoff`, {
      executorId: "mock-coder",
      permLevelOverride: "worktree_write",
    });
    assert.equal(widenAttempt.status, 422);
    assert.match(String(widenAttempt.json.error), /Permission ceiling violation/);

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
    // 1. URL analysis request gets a clean readable title & read_only permission (no ugly truncated URL)
    const wikiCmd = await api(server, "POST", "/api/commands", {
      idempotencyKey: "cmd-wiki-analyze",
      projectId: projectBId,
      text: "https://xpdvqovuzj7.jp.larksuite.com/wiki/SaQtwf9p1iyloYkSPMYjdhespng 分析一下这个需求",
      executorId: "mock-coder",
    });
    assert.equal(wikiCmd.json.action, "task_created");
    const wikiTaskId = wikiCmd.json.task.id as string;
    assert.equal(wikiCmd.json.task.permLevel, "read_only");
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
