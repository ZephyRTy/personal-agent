import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as tick } from "node:timers/promises";
import { SubmitCommandInputSchema } from "@personal-agent/shared";
import { CommandRouter, ExecutorRegistry, HarnessStore, TaskRuntimeEngine } from "../src/index.ts";
import { dispatchParts, readRunDefaults, snapshotOptions, writeRunDefault } from "../../../apps/desktop/src/lib/run-options.ts";

function fixture(t: test.TestContext, failFirst = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "boot05a-"));
  const file = join(dataDir, "db");
  const store = new HarnessStore(file);
  const registry = new ExecutorRegistry();
  const calls: string[] = [];
  const starts: string[] = [];
  registry.register({
    id: "agy-acp", displayName: "local", defaultModel: "mock",
    capabilities: { worktreeWrite: true, verifiedLevel: "verified" },
    async startRun(req) {
      starts.push(req.taskId);
      if (failFirst && starts.length === 1) throw Error("transient start error");
      req.onStream({ channel: "progress", data: { text: "无法继续，缺少输入" } });
      return {
        done: new Promise(() => {}),
        requestCancel() {},
        async confirmStop() {
          return { confirmed: true, method: "already_exited", confirmedAt: new Date().toISOString(), cancelSent: true };
        },
      };
    },
  });
  const runtime = new TaskRuntimeEngine({ store, registry, dataDir });
  const projectId = runtime.registerProject({
    name: "fixture", rootPath: mkdtempSync(join(dataDir, "project-")),
    scopePartition: "work", defaultExecutorId: "agy-acp",
  }).id;
  const router = new CommandRouter(runtime, undefined, {
    async decide() { return { intent: "direct_reply", reply: "已收到" }; },
    async consult(_, data) {
      calls.push(data);
      return { action: "继续观察", reason: "模拟监督" };
    },
    async close() {},
  });
  const created: unknown[] = [];
  store.onEvent(e => {
    if (e.eventType === "task_created" && e.taskId) {
      created.push({ shadow: !!runtime.shadow.view(e.taskId), kernel: !!store.coordination(e.taskId).kernel });
    }
  });
  let closed = false;
  async function close() {
    if (closed) return;
    await runtime.shutdownAll();
    store.close();
    closed = true;
  }
  t.after(async () => {
    await close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = { projectId, source: "assistant" as const, forceNewTask: true, text: "实现页面搜索", idempotencyKey: "one" };
  return { router, runtime, store, calls, starts, created, file, base, close, dataDir, registry };
}

for (const shadow of [false, true]) for (const kernel of [false, true]) {
  test(`BOOT-05A first progress and first decision shadow=${shadow} kernel=${kernel}`, async t => {
    const { router, runtime, store, calls, starts, created, base, file, close, dataDir, registry } = fixture(t);
    const runOptions = snapshotOptions({ shadow: !shadow, kernel: !kernel }, { shadow, kernel });
    const input = SubmitCommandInputSchema.parse({ ...base, runOptions });
    const result = await router.handleCommand(input);
    assert.equal(result.action, "task_created");
    const id = result.task.id;
    assert.deepEqual(created, [{ shadow, kernel }]);
    await tick();
    assert.equal(calls.length, Number(shadow));
    if (shadow) assert.match(calls[0], /无法继续/);
    assert.throws(() => runtime.switchKernel(id, !kernel));
    assert.equal((await router.handleCommand(input)).deduplicated, true);
    await assert.rejects(router.handleCommand({ ...input, runOptions: { shadow, kernel: !kernel } }), /different/);
    assert.deepEqual(starts, [id]);
    await runtime.pauseTask(id);
    const first = store.listEventsByTask(id).find(e => e.payload.kind === "task_decision");
    assert.equal(first?.payload.owner, kernel ? "kernel" : "baseline");
    await close();
    const reopened = new HarnessStore(file);
    const restored = new TaskRuntimeEngine({ dataDir, registry, store: reopened });
    try {
      assert.equal(!!reopened.coordination(id).kernel, kernel);
      assert.equal(reopened.meta(id, "shadow").enabled, shadow);
      assert.equal(reopened.meta(id, "shadow").calls, Number(shadow));
      const progress = restored.progress(reopened.getTask(id)!);
      assert.equal(progress.kernel, kernel);
      assert.equal(!!progress.shadow, shadow);
      restored.switchKernel(id, !kernel);
      assert.equal(!!reopened.coordination(id).kernel, !kernel);
    } finally {
      await restored.shutdownAll();
      reopened.close();
    }
  });
}

test("BOOT-05A defaults, independent reset, split dispatch and old task", async t => {
  const { router, runtime, store, created, base, calls } = fixture(t);
  const values = new Map<string,string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  assert.deepEqual(readRunDefaults(storage), { shadow: false, kernel: false });
  writeRunDefault(storage, "shadow", true);
  const defaults = readRunDefaults(storage);
  assert.deepEqual(defaults, { shadow: true, kernel: false });
  assert.deepEqual(snapshotOptions(defaults, { shadow: false, kernel: true }), { shadow: false, kernel: true });
  const text = "实现搜索\n---\n增加导出";
  const options = snapshotOptions(defaults, { kernel: true });
  assert.equal(dispatchParts(text, false, options).length, 1);
  const parts = dispatchParts(text, true, options);
  assert.equal(parts.length, 2);
  writeRunDefault(storage, "shadow", false);
  for (const [i, part] of parts.entries()) {
    const result = await router.handleCommand({ ...base, ...part, idempotencyKey: "part" + i });
    assert.equal(result.action, "task_created");
    const taskId = result.task.id;
    const extra = await router.handleCommand({ ...base, taskId, text: "补充测试", forceNewTask: false,
      runOptions: readRunDefaults(storage), idempotencyKey: "extra" + i });
    assert.equal(extra.action, "task_appended");
    assert.equal(runtime.progress(store.getTask(taskId)!).kernel, true);
    assert.equal(runtime.shadow.view(taskId)?.calls, 1);
    await runtime.pauseTask(taskId);
  }
  const reply = await router.handleCommand({ ...base, text: "你好", forceNewTask: false, runOptions: options });
  assert.equal(reply.action, "direct_reply");
  assert.deepEqual(created, [options, options]);
  assert.equal(calls.length, 2);
});

test("BOOT-05A unavailable read-only brain fails before creation and allows adjustment", async t => {
  const { router, runtime, starts, created, base } = fixture(t);
  const input = { ...base, runOptions: { shadow: true, kernel: true } };
  runtime.shadow.available = () => false;
  await assert.rejects(router.handleCommand(input), /只读主脑/);
  runtime.shadow.consult = undefined;
  await assert.rejects(router.handleCommand(input), /只读主脑/);
  assert.deepEqual(starts, []);
  assert.deepEqual(created, []);
  await router.handleCommand({ ...base, runOptions: { shadow: false, kernel: true } });
  assert.deepEqual(created, [{ shadow: false, kernel: true }]);
});

test("BOOT-05A startup retry reuses task, options and idempotency key", async t => {
  const { router, runtime, store, starts, calls, created, base } = fixture(t, true);
  const input = { ...base, runOptions: { shadow: true, kernel: true } };
  await assert.rejects(router.handleCommand(input), /transient start error/);
  const result = await router.handleCommand(input);
  assert.equal(result.action, "task_created");
  const id = result.task.id;
  assert.deepEqual(starts, [id, id]);
  assert.deepEqual(created, [input.runOptions]);
  assert.equal(calls.length, 1);
  await runtime.pauseTask(id);
  assert.equal(store.listEventsByTask(id).find(e => e.payload.kind === "task_decision")?.payload.owner, "kernel");
});

test("BOOT-05A context confirmation is bound to original settings", async t => {
  const { router, store, base, created, calls } = fixture(t);
  store.appendAssistantMessage({
    projectId: base.projectId, id: "source", inputText: "需要调整导航栏颜色", scopeLabel: "fixture",
    result: { action: "direct_reply", executorId: "mock", reply: "收到", deduplicated: false },
  });
  const input = { ...base, forceNewTask: false, text: "先看派发内容，先出一份规划方案",
    runOptions: { shadow: true, kernel: false } };
  const preview = await router.handleCommand(input);
  assert.equal(preview.action, "context_preview");
  const { sourceId, digest, excerpt } = preview.sources[0];
  const contextSelection = { sourceId, digest, excerpt };
  await assert.rejects(router.handleCommand({
    ...input, contextSelection, runOptions: { shadow: false, kernel: true },
  }), /引用来源已失效/);
  assert.deepEqual(created, []);
  await router.handleCommand({ ...input, contextSelection });
  assert.deepEqual(created, [input.runOptions]);
  assert.equal(calls.length, 1);
});

test("BOOT-05A disambiguation preserves the choice in history and on replay", async t => {
  const { runtime, store, base, created } = fixture(t);
  const old = await runtime.createAndStartTask({
    title: "旧任务", goal: "测试", projectId: base.projectId, autoStart: false,
  });
  const router = new CommandRouter(runtime, undefined, {
    async decide() { return { intent: "disambiguate", candidateTaskIds: [old.task.id] }; },
    async close() {},
  });
  const input = { ...base, forceNewTask: false, text: "增加页面测试", runOptions: { shadow: true, kernel: true } };
  const result = await router.handleCommand(input);
  assert.equal(result.action, "disambiguation_required");
  store.appendAssistantMessage({ ...base, id: "message", inputText: input.text, scopeLabel: "fixture", result });
  const saved = store.listAssistantMessages()[0].result;
  assert.equal(saved.action, "disambiguation_required");
  assert.deepEqual(saved.runOptions, input.runOptions);
  const replay = await router.handleCommand(input);
  assert.equal(replay.action, "disambiguation_required");
  assert.deepEqual(replay.runOptions, input.runOptions);
  await router.handleCommand({ ...base, idempotencyKey: "confirmed", runOptions: saved.runOptions });
  assert.deepEqual(created, [{ shadow: false, kernel: false }, input.runOptions]);
});
