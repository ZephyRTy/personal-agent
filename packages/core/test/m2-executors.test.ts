import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CodexExecAdapter,
  CommandRouter,
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
  type ExecutorAdapter,
  type ExecutorRunResult,
} from "../src/index.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createRepo(repoDir: string, branch = "main"): void {
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src/index.ts"), 'export const VERSION = 1;\n');
  git(repoDir, ["init", "-b", branch]);
  git(repoDir, ["config", "user.email", "m2@local"]);
  git(repoDir, ["config", "user.name", "M2 Test"]);
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
}

async function waitForStatus(store: HarnessStore, taskId: string, expected: string[], timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = store.getTask(taskId);
    if (task && expected.includes(task.status)) return task;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${taskId} to reach ${expected.join("|")}, got ${store.getTask(taskId)?.status}`);
}

test("M2 WP1: Codex app-server duplex protocol (model/list, streaming, approvals, interrupt, resume)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "harness-codex-appserver-"));
  const { PATH } = process.env;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  });

  const stateLog = join(dir, "codex-requests.jsonl");
  writeFileSync(
    join(dir, "codex"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const log = (obj) => fs.appendFileSync(${JSON.stringify(stateLog)}, JSON.stringify(obj) + "\\n");

let threadId = "thr_mock_1";
let turnId = "turn_mock_1";
let awaitingApproval = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/1.0" } });
    return;
  }
  if (msg.method === "model/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [
          {
            id: "gpt-6.2-sol",
            model: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            hidden: false,
            defaultReasoningEffort: "medium",
            isDefault: true,
            supportedReasoningEfforts: [
              { reasoningEffort: "low" },
              { reasoningEffort: "medium" },
              { reasoningEffort: "high" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    threadId = msg.params.threadId || "thr_mock_1";
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
    return;
  }
  if (msg.method === "turn/start") {
    turnId = "turn_" + Date.now();
    const promptText = msg.params.input?.[0]?.text || "";
    if (promptText.includes("WAIT_INTERRUPT_DURING_START")) {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m0", delta: "starting" } });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });

    if (promptText.includes("REQUIRE_CMD_APPROVAL")) {
      awaitingApproval = "cmd";
      send({
        jsonrpc: "2.0",
        id: 901,
        method: "item/commandExecution/requestApproval",
        params: { kind: "command", threadId, turnId, itemId: "item_cmd_1", startedAtMs: Date.now(), command: "npm test", cwd: msg.params.cwd },
      });
      return;
    }
    if (promptText.includes("TRY_FILE_CHANGE")) {
      awaitingApproval = "file";
      send({
        jsonrpc: "2.0",
        id: 902,
        method: "item/fileChange/requestApproval",
        params: { threadId, turnId, itemId: "item_file_1", startedAtMs: Date.now(), reason: "Write file" },
      });
      return;
    }
    if (promptText.includes("WAIT_INTERRUPT")) {
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "working..." } });
      return;
    }

    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "Hello " } });
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "Codex!" } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } });
    return;
  }
  if (msg.method === "turn/interrupt") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted", error: null } } });
    return;
  }
  if (msg.id === 901 && awaitingApproval === "cmd") {
    awaitingApproval = null;
    const dec = msg.result?.decision;
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "cmd_decision=" + dec } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } });
    return;
  }
  if (msg.id === 902 && awaitingApproval === "file") {
    awaitingApproval = null;
    const dec = msg.result?.decision;
    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "file_decision=" + dec } });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null } } });
    return;
  }
});
`,
    { mode: 0o755 }
  );

  const adapter = new CodexExecAdapter();
  assert.equal(adapter.capabilities.approvalGate, true);
  assert.equal(adapter.capabilities.cooperativeCancel, true);
  assert.equal(adapter.capabilities.sessionResume, true);

  // 1. Official model/list fetch
  const fetched = await adapter.fetchModels();
  assert.equal(fetched.source, "official_live");
  assert.equal(fetched.models[0].id, "gpt-6.2-sol");
  assert.deepEqual(
    fetched.models[0].efforts.map((e) => e.id),
    ["low", "medium", "high"]
  );

  // 2. Streaming + effort + session capture
  let capturedThreadId = "";
  const chunks: string[] = [];
  const h1 = await adapter.startRun({
    taskId: "t1",
    runId: "r1",
    cwd: dir,
    prompt: "say hi",
    modelId: "gpt-6.2-sol",
    reasoningEffort: "high",
    permLevel: "worktree_write",
    approvalPolicy: "on_request",
    logFilePath: join(dir, "r1.log"),
    onRuntimeInfo: (info) => {
      if (info.externalSessionId) capturedThreadId = info.externalSessionId;
    },
    onStream: (ev) => {
      if (ev.channel === "text") chunks.push(String(ev.data.text));
    },
    onPermissionRequest: async () => ({ outcome: "cancelled", reason: "unexpected" }),
  });
  const r1 = await h1.done;
  await h1.confirmStop();
  assert.equal(r1.stopReason, "completed");
  assert.equal(r1.summary, "Hello Codex!");
  assert.deepEqual(chunks, ["Hello ", "Codex!"]);
  assert.equal(capturedThreadId, "thr_mock_1");

  // 3. Command approval allow_once -> decision=accept
  const h2 = await adapter.startRun({
    taskId: "t2",
    runId: "r2",
    cwd: dir,
    prompt: "REQUIRE_CMD_APPROVAL",
    permLevel: "worktree_write",
    approvalPolicy: "on_request",
    resumeSessionId: capturedThreadId,
    logFilePath: join(dir, "r2.log"),
    onStream: () => undefined,
    onPermissionRequest: async (payload) => {
      assert.equal(payload.toolName, "commandExecution");
      assert.equal(payload.toolSummary, "npm test");
      return { outcome: "selected", optionId: "accept", matchedKind: "allow_once" };
    },
  });
  const r2 = await h2.done;
  await h2.confirmStop();
  assert.equal(r2.summary, "cmd_decision=accept");

  // 4. File change approval under read_only -> fail-closed decline without invoking user
  const h3 = await adapter.startRun({
    taskId: "t3",
    runId: "r3",
    cwd: dir,
    prompt: "TRY_FILE_CHANGE",
    permLevel: "read_only",
    approvalPolicy: "auto_workspace",
    logFilePath: join(dir, "r3.log"),
    onStream: () => undefined,
    onPermissionRequest: async () => {
      assert.fail("read_only fileChange MUST be fail-closed declined before reaching callback");
    },
  });
  const r3 = await h3.done;
  await h3.confirmStop();
  assert.equal(r3.summary, "file_decision=decline");

  // 5. Cooperative cancel via turn/interrupt
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const h4 = await adapter.startRun({
    taskId: "t4",
    runId: "r4",
    cwd: dir,
    prompt: "WAIT_INTERRUPT",
    permLevel: "worktree_write",
    logFilePath: join(dir, "r4.log"),
    timeoutMs: 5000,
    onStream: ev => { if (ev.data.text === "working...") markStarted(); },
    onPermissionRequest: async () => ({ outcome: "cancelled", reason: "none" }),
  });
  await Promise.race([started, h4.done.then(() => { throw new Error("turn ended before progress"); })]);
  h4.requestCancel();
  const r4 = await h4.done;
  const stopEv = await h4.confirmStop();
  assert.equal(r4.stopReason, "cancelled");
  assert.equal(stopEv.confirmed, true);

  const early = await adapter.startRun({
    taskId: "t5", runId: "r5", cwd: dir, prompt: "MUST_NOT_START", permLevel: "read_only",
    logFilePath: join(dir, "r5.log"), timeoutMs: 5000, onStream: () => undefined,
    onPermissionRequest: async () => ({ outcome: "cancelled", reason: "none" }),
  });
  early.requestCancel();
  const earlyResult = await early.done;
  assert.equal((await early.confirmStop()).confirmed, true);
  assert.equal(earlyResult.stopReason, "cancelled");

  const starting = await adapter.startRun({
    taskId: "t6", runId: "r6", cwd: dir, prompt: "WAIT_INTERRUPT_DURING_START", permLevel: "read_only",
    logFilePath: join(dir, "r6.log"), timeoutMs: 5000,
    onStream: ev => { if (ev.data.text === "starting") starting.requestCancel(); },
    onPermissionRequest: async () => ({ outcome: "cancelled", reason: "none" }),
  });
  const duringStart = await starting.done;
  assert.equal((await starting.confirmStop()).confirmed, true);
  assert.equal(duringStart.stopReason, "cancelled");

  // Verify thread/resume & effort were actually sent over JSON-RPC
  const logged = readFileSync(stateLog, "utf8");
  assert.doesNotMatch(logged, /MUST_NOT_START/);
  assert.equal(logged.match(/"method":"turn\/interrupt"/g)?.length, 2);
  assert.match(logged, /"effort":"high"/);
  assert.match(logged, /"method":"thread\/resume"/);
});

test("M2 WP2+WP3+Policy: auto_workspace blacklist, allow_for_task isolation, bidirectional AGY<->Codex handoff, and multi-model routing", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "harness-m2-flow-"));
  const repoDir = join(baseDir, "repo");
  createRepo(repoDir, "main");
  const dataDir = join(baseDir, "data");
  mkdirSync(dataDir, { recursive: true });

  const store = new HarnessStore(join(dataDir, "harness.db"));
  const receivedPrompts: Array<{ executorId: string; prompt: string; cwd: string }> = [];
  let simulatedRateLimitOnce = false;

  const makeScriptedAdapter = (id: string): ExecutorAdapter => ({
    id,
    displayName: id,
    defaultModel: `${id}-default`,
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
      return { executorId: id, available: true };
    },
    async startRun(req) {
      receivedPrompts.push({ executorId: id, prompt: req.prompt, cwd: req.cwd });
      const done: Promise<ExecutorRunResult> = (async () => {
        if (req.prompt.includes("SIMULATE_RATE_LIMIT") && id === "agy-acp" && !simulatedRateLimitOnce) {
          simulatedRateLimitOnce = true;
          writeFileSync(join(req.cwd, "src/from-agy.ts"), "export const fromAgy = true;\n");
          req.onDiagnostic?.({ code: 429, kind: "rate_limited", rawLine: "Error 429 rate limit" });
          return { stopReason: "rate_limited", summary: "partial work done", errorMessage: "HTTP 429 rate limited" };
        }
        if (req.prompt.includes("TEST_APPROVAL_POLICY")) {
          const safeOut = await req.onPermissionRequest({
            externalRequestId: `safe_${Date.now()}`,
            toolName: "commandExecution",
            toolSummary: "npm test",
            toolArgs: { command: "npm test", cwd: req.cwd },
            options: [
              { optionId: "allow_1", name: "Allow", kind: "allow_once" },
              { optionId: "reject_1", name: "Reject", kind: "reject_once" },
            ],
          });
          const pushOut = await req.onPermissionRequest({
            externalRequestId: `push_${Date.now()}`,
            toolName: "commandExecution",
            toolSummary: "git push origin main",
            toolArgs: { command: "git push origin main", cwd: req.cwd },
            options: [
              { optionId: "allow_1", name: "Allow", kind: "allow_once" },
              { optionId: "reject_1", name: "Reject", kind: "reject_once" },
            ],
          });
          return {
            stopReason: "completed",
            summary: `safe=${safeOut.outcome},push=${pushOut.outcome}:${pushOut.outcome === "selected" ? pushOut.optionId : ""}`,
          };
        }
        if (id === "codex-exec") {
          writeFileSync(join(req.cwd, "src/from-codex.ts"), "export const fromCodex = true;\n");
        }
        return { stopReason: "completed", summary: `${id} finished cleanly` };
      })();

      return {
        done,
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
  });

  const registry = new ExecutorRegistry();
  registry.register(makeScriptedAdapter("agy-acp"));
  registry.register(makeScriptedAdapter("codex-exec"));

  const runtime = new TaskRuntimeEngine({ dataDir, store, registry });
  const router = new CommandRouter(runtime);

  t.after(async () => {
    await runtime.shutdownAll();
    store.close();
    rmSync(baseDir, { recursive: true, force: true });
  });

  const project = runtime.registerProject({
    name: "demo",
    rootPath: repoDir,
    scopePartition: "work",
    defaultExecutorId: "agy-acp",
  });

  // 1. Multi-model auto routing: backend/debug -> codex-exec; frontend -> agy-acp
  const rBackend = await router.handleCommand({
    idempotencyKey: "m2-route-backend",
    projectId: project.id,
    text: "排查后端数据库并发死锁并补回归测试",
  });
  assert.equal(rBackend.action, "task_created");
  assert.equal(store.getRun(rBackend.runId!)?.executorId, "codex-exec");
  await waitForStatus(store, rBackend.task.id, ["ready_for_review"]);

  const rFrontend = await router.handleCommand({
    idempotencyKey: "m2-route-frontend",
    projectId: project.id,
    text: "优化前端组件布局和交互体验",
  });
  assert.equal(rFrontend.action, "task_created");
  assert.equal(store.getRun(rFrontend.runId!)?.executorId, "agy-acp");
  await waitForStatus(store, rFrontend.task.id, ["ready_for_review"]);

  // BUG-01: the brain can override keywords in either direction without inventing a category.
  let suggestion = "agy-acp";
  const brainRouter = new CommandRouter(runtime, undefined, {
    async decide() { return { intent: "new_task", suggestedExecutorId: suggestion }; },
    async close() {},
  });
  for (const [executorId, text, expected, rejected] of [
    ["agy-acp", "优化前端布局，保留后端接口并补回归测试", "AGY", "Codex"],
    ["codex-exec", "优化前端组件布局", "Codex", "AGY"],
  ]) {
    suggestion = executorId;
    const result = await brainRouter.handleCommand({
      idempotencyKey: `bug01-brain-${executorId}`, projectId: project.id, text, source: "assistant",
    });
    assert.equal(result.action, "task_created");
    assert.equal(result.executorId, executorId);
    assert.match(result.routingReason!, /主脑建议/);
    assert.ok(result.routingReason!.includes(expected));
    assert.ok(!result.routingReason!.includes(rejected));
    const run = store.getRun(result.runId!)!;
    const receipt = store.getInitialRouteDecision(result.task.id)!;
    assert.equal(receipt.runId, run.id);
    assert.equal(receipt.payload.executorId, run.executorId);
    assert.equal(receipt.payload.modelId, run.modelId);
    assert.equal(result.modelId, run.modelId);
    assert.equal(receipt.payload.reason, result.routingReason);
    assert.equal(receipt.payload.category, "brain_suggestion");
    await waitForStatus(store, result.task.id, ["ready_for_review"]);
  }

  const explicit = await router.handleCommand({
    idempotencyKey: "bug01-explicit", projectId: project.id, text: "@agy 优化后端接口", forceNewTask: true,
  });
  assert.equal(explicit.action, "task_created");
  assert.equal(explicit.executorId, "agy-acp");
  assert.match(explicit.routingReason!, /显式指定.*agy-acp.*消息/);
  assert.equal(store.getInitialRouteDecision(explicit.task.id)?.payload.reason, explicit.routingReason);
  await waitForStatus(store, explicit.task.id, ["ready_for_review"]);

  store.setExecutorCooldown("codex-exec", new Date(Date.now() + 60000).toISOString());
  const limited = await router.handleCommand({
    idempotencyKey: "bug01-limited", projectId: project.id, text: "后端回归测试", forceNewTask: true,
  });
  assert.equal(limited.action, "task_created");
  assert.equal(limited.executorId, "agy-acp");
  assert.match(limited.routingReason!, /Codex.*限流.*AGY/);
  assert.equal(store.getInitialRouteDecision(limited.task.id)?.payload.fallbackUsed, true);
  store.setExecutorCooldown("codex-exec", null);
  await waitForStatus(store, limited.task.id, ["ready_for_review"]);

  // Turning off project autoRouteEnabled locks routing to project.defaultExecutorId
  runtime.updateProject(project.id, { autoRouteEnabled: false });
  const rFixed = await router.handleCommand({
    idempotencyKey: "m2-route-fixed",
    projectId: project.id,
    text: "排查后端数据库并发死锁并补回归测试",
  });
  assert.equal(rFixed.action, "task_created");
  assert.equal(store.getRun(rFixed.runId!)?.executorId, "agy-acp");
  assert.match(rFixed.routingReason!, /关闭自动分流.*agy-acp/);
  assert.doesNotMatch(rFixed.routingReason!, /显式指定|Codex/);
  await waitForStatus(store, rFixed.task.id, ["ready_for_review"]);
  runtime.updateProject(project.id, { autoRouteEnabled: true });

  // 2. auto_workspace policy: safe command auto-approved with audit record, git push intercepted for user
  const policyTask = await runtime.createAndStartTask({
    projectId: project.id,
    title: "policy-test",
    goal: "TEST_APPROVAL_POLICY",
    executorId: "agy-acp",
    approvalPolicy: "auto_workspace",
  });
  await waitForStatus(store, policyTask.task.id, ["needs_input"]);
  const aprs = store.listApprovals(policyTask.task.id);
  const autoApr = aprs.find((a) => a.toolSummary === "npm test");
  const pushApr = aprs.find((a) => a.toolSummary === "git push origin main");
  assert.equal(autoApr?.status, "auto_approved_by_policy", "Safe workspace command must be auto-approved & logged");
  assert.equal(pushApr?.status, "pending", "High-risk git push MUST be intercepted even in auto_workspace");

  // Reject git push with reason -> task finishes cleanly
  runtime.resolveApproval(pushApr!.id, {
    runId: pushApr!.runId,
    decision: "reject_once",
    reason: "Never push directly",
  });
  await waitForStatus(store, policyTask.task.id, ["ready_for_review"]);
  assert.equal(store.listRunsByTask(policyTask.task.id)[0].resultSummary, "safe=selected,push=selected:reject_1");

  // 3. T05 Bidirectional Handoff: AGY hits rate limit -> handoff to Codex -> reverse handoff back to AGY
  const handoffTask = await runtime.createAndStartTask({
    projectId: project.id,
    title: "t05-bidirectional",
    goal: "SIMULATE_RATE_LIMIT implement feature",
    constraints: ["保持 API 向后兼容"],
    executorId: "agy-acp",
  });
  await waitForStatus(store, handoffTask.task.id, ["rate_limited"]);
  assert.equal(existsSync(join(handoffTask.task.worktreePath!, "src/from-agy.ts")), true);

  // Handoff AGY -> Codex (preserves constraints, observed diff files, error context)
  await runtime.handoffOrResumeTask(handoffTask.task.id, {
    executorId: "codex-exec",
    forceFreshSession: true,
  });
  await waitForStatus(store, handoffTask.task.id, ["ready_for_review"]);
  const codexPrompt = receivedPrompts[receivedPrompts.length - 1];
  assert.equal(codexPrompt.executorId, "codex-exec");
  assert.match(codexPrompt.prompt, /保持 API 向后兼容/);
  assert.match(codexPrompt.prompt, /src\/from-agy\.ts/);
  assert.match(codexPrompt.prompt, /HTTP 429 rate limited/);
  assert.equal(existsSync(join(handoffTask.task.worktreePath!, "src/from-codex.ts")), true);

  // Clear AGY cooldown and test reverse handoff Codex -> AGY
  store.setExecutorCooldown("agy-acp", null);
  // M2-P03: Preview handoff brief before invoking reverse handoff
  const preview = runtime.previewHandoffBrief(handoffTask.task.id, { targetExecutorId: "agy-acp" });
  assert.equal(preview.targetExecutorId, "agy-acp");
  assert.ok(preview.changedFiles.includes("src/from-agy.ts"));
  assert.ok(preview.changedFiles.includes("src/from-codex.ts"));
  assert.ok(preview.constraints.includes("保持 API 向后兼容"));

  const revRun1 = await runtime.handoffOrResumeTask(handoffTask.task.id, {
    idempotencyKey: "t05-rev-dedup",
    executorId: "agy-acp",
    additionalInstruction: "复核 Codex 写的代码并整理总结",
    forceFreshSession: true,
  });
  // Duplicate click with same idempotencyKey MUST return same run without spawning a second run
  const revRunDup = await runtime.handoffOrResumeTask(handoffTask.task.id, {
    idempotencyKey: "t05-rev-dedup",
    executorId: "agy-acp",
    additionalInstruction: "复核 Codex 写的代码并整理总结",
    forceFreshSession: true,
  });
  assert.equal(revRunDup.id, revRun1.id);
  await waitForStatus(store, handoffTask.task.id, ["ready_for_review"]);
  const reverseAgyPrompt = receivedPrompts[receivedPrompts.length - 1];
  assert.equal(reverseAgyPrompt.executorId, "agy-acp");
  assert.match(reverseAgyPrompt.prompt, /src\/from-agy\.ts/);
  assert.match(reverseAgyPrompt.prompt, /src\/from-codex\.ts/);
  assert.match(reverseAgyPrompt.prompt, /保持 API 向后兼容/);

  // --- P1-1: routingReason returned on task_created ---
  assert.ok(rBackend.routingReason && rBackend.routingReason.includes("Codex"));
  assert.equal(rBackend.executorId, "codex-exec");

  // --- M2-P04: allow_for_task pattern visibility & immediate revocation ---
  const patternTask = (
    await runtime.createAndStartTask({
      projectId: project.id,
      title: "allow-pattern-revoke",
      goal: "test revoke",
      autoStart: false,
    })
  ).task;
  const startedPatRun = store.startRun(patternTask.id, { executorId: "agy-acp" }).run;
  const patApr = store.createApproval({
    taskId: patternTask.id,
    runId: startedPatRun.id,
    externalRequestId: "pat_1",
    toolName: "commandExecution",
    toolSummary: "npm test",
    toolArgs: { command: "npm test" },
    options: [{ optionId: "a1", name: "Allow", kind: "allow_once" }],
  }).approval;
  runtime.resolveApproval(patApr.id, { runId: startedPatRun.id, decision: "allow_for_task" });
  assert.deepEqual(runtime.getTaskAllowPatterns(patternTask.id), ["cmd:npm test"]);
  assert.deepEqual(runtime.revokeTaskAllowPatterns(patternTask.id, "cmd:npm test"), []);
  store.confirmRunStopped(startedPatRun.id, {
    stopEvidence: {
      confirmed: true,
      cancelSent: false,
      method: "already_exited",
      exitCode: 0,
      exitSignal: null,
      confirmedAt: new Date().toISOString(),
    },
    nextTaskStatus: "paused",
  });

  // --- M2-P01: Stop unconfirmed recovery classification & recheckUnconfirmedStop ---
  const recTask = (
    await runtime.createAndStartTask({
      projectId: project.id,
      title: "restart-unconfirmed",
      goal: "simulate crash with live pid",
      autoStart: false,
    })
  ).task;
  const recRun = store.startRun(recTask.id, { executorId: "codex-exec" }).run;
  store.updateRunRuntimeInfo(recRun.id, { pid: 999991 });
  runtime.recoverOnBoot(() => true);
  assert.equal(runtime.getTaskRecoveryInfo(recTask.id).kind, "stop_unconfirmed");
  const stillAlive = runtime.recheckUnconfirmedStop(recTask.id, () => true);
  assert.equal(stillAlive.confirmed, false);
  assert.equal(stillAlive.alive, true);
  assert.equal(runtime.getTaskRecoveryInfo(recTask.id).kind, "stop_unconfirmed");

  const nowExited = runtime.recheckUnconfirmedStop(recTask.id, () => false);
  assert.equal(nowExited.confirmed, true);
  assert.equal(nowExited.alive, false);
  assert.equal(runtime.getTaskRecoveryInfo(recTask.id).kind, "interrupted_resumable");

  // --- P1-3: Stale snapshot detection after external file edits ---
  const staleTask = (
    await runtime.createAndStartTask({
      projectId: project.id,
      title: "stale-verify-check",
      goal: "verify then edit",
      autoStart: false,
    })
  ).task;
  writeFileSync(join(staleTask.worktreePath!, "src/v.ts"), "export const v = 1;\n");
  await runtime.verifyTaskSnapshot(staleTask.id, { command: "node -e 'process.exit(0)'" });
  assert.equal(runtime.isLatestSnapshotStale(staleTask.id), false);
  writeFileSync(join(staleTask.worktreePath!, "src/v.ts"), "export const v = 2;\n");
  assert.equal(runtime.isLatestSnapshotStale(staleTask.id), true, "Editing after verify MUST mark snapshot stale");
});

function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

async function waitForDaemonJson(filePath: string, timeoutMs = 5000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        const info = JSON.parse(readFileSync(filePath, "utf8"));
        const res = await fetch(`${info.baseUrl}/health`, { signal: AbortSignal.timeout(800) });
        if (res.ok) return info;
      } catch {
        // retry
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for daemon at ${filePath}`);
}

test("M2 S0: Dual-instance CLI isolation, explicit port-conflict failure, and independent shutdown", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "harness-s0-dual-"));
  const dirA = join(baseDir, "stable-a");
  const dirB = join(baseDir, "candidate-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const portA = await allocateFreePort();
  const portB = await allocateFreePort();
  const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");

  const procA = spawn("node", ["--no-warnings=ExperimentalWarning", cliEntry], {
    env: { ...process.env, HARNESS_DATA_DIR: dirA, HARNESS_PORT: String(portA) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let procB: ReturnType<typeof spawn> | null = null;

  t.after(async () => {
    for (const p of [procB, procA]) {
      if (p && p.exitCode === null) {
        p.kill("SIGTERM");
        await new Promise((r) => p.once("exit", r));
      }
    }
    rmSync(baseDir, { recursive: true, force: true });
  });

  const infoA = await waitForDaemonJson(join(dirA, "daemon.json"));
  assert.equal(infoA.pid, procA.pid);
  assert.equal(infoA.baseUrl, `http://127.0.0.1:${portA}`);

  // 1. Deliberate port conflict: Candidate B tries to bind Stable A's port -> MUST fail explicitly & leave A untouched
  let conflictStderr = "";
  const conflictProc = spawn("node", ["--no-warnings=ExperimentalWarning", cliEntry], {
    env: { ...process.env, HARNESS_DATA_DIR: dirB, HARNESS_PORT: String(portA) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  conflictProc.stderr.on("data", (d) => {
    conflictStderr += d.toString();
  });
  const conflictExitCode = await new Promise<number | null>((resolveExit) => {
    conflictProc.once("exit", (code) => resolveExit(code));
  });
  assert.notEqual(conflictExitCode, 0, "Port conflict MUST exit with non-zero code");
  assert.match(conflictStderr, /EADDRINUSE/i, "Port conflict stderr MUST surface EADDRINUSE");
  assert.equal(existsSync(join(dirB, "daemon.json")), false, "Failed candidate MUST NOT write daemon.json");

  // Stable A MUST remain healthy with the exact same PID
  const healthA1 = await fetch(`${infoA.baseUrl}/health`).then((r) => r.json());
  assert.equal(healthA1.ok, true);
  assert.equal(procA.exitCode, null);

  // 2. Start Candidate B on its own portB + dirB -> both run independently
  procB = spawn("node", ["--no-warnings=ExperimentalWarning", cliEntry], {
    env: { ...process.env, HARNESS_DATA_DIR: dirB, HARNESS_PORT: String(portB) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const infoB = await waitForDaemonJson(join(dirB, "daemon.json"));
  assert.notEqual(infoB.pid, infoA.pid);
  assert.notEqual(infoB.authToken, infoA.authToken);
  assert.equal(infoB.baseUrl, `http://127.0.0.1:${portB}`);

  // 3. Shut down Candidate B via its own HTTP endpoint -> Stable A stays completely unaffected
  const shutdownB = await fetch(`${infoB.baseUrl}/api/system/shutdown`, {
    method: "POST",
    headers: { Authorization: `Bearer ${infoB.authToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(shutdownB.status, 200);
  await new Promise((r) => procB!.once("exit", r));

  const healthA2 = await fetch(`${infoA.baseUrl}/health`).then((r) => r.json());
  assert.equal(healthA2.ok, true);
  assert.equal(procA.exitCode, null);
});

test("AGY cancellation with a pending approval drops late replies without a stream error", {timeout:10000}, async () => {
  const {AcpTransport} = await import("../src/executors/acp-transport.ts");
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const errors:string[] = [];
  const transport = new AcpTransport({
    command:process.execPath,
    args:["-e",`
      process.on("SIGTERM",()=>setTimeout(()=>process.exit(0),80));
      process.stdin.resume();
      console.log(JSON.stringify({id:1,method:"session/request_permission",params:{sessionId:"test",options:[]}}));
    `],
    onStderr:message=>errors.push(message),
    onPermissionRequest: async () => {
      requested.resolve();
      await release.promise;
      return {outcome:"cancelled",reason:"task_cancelled"};
    },
  });
  transport.start();
  try {
    await requested.promise;
    release.resolve();
    transport.cancel("test");
    const result = await transport.confirmStop();
    assert.equal(result.confirmed,true);
    assert.equal(result.cancelSent,true);
    assert.deepEqual(errors,[]);
    await assert.rejects(transport.initialize(),/not running/);
  } finally {
    if (!transport.exited) await transport.confirmStop();
  }
});
