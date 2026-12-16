import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRouter, ExecutorRegistry, HarnessStore, TaskRuntimeEngine } from "../src/index.ts";

async function fixture(t, owner = "baseline") {
  const base = mkdtempSync(join(tmpdir(), "m23-"));
  const store = new HarnessStore(join(base, "db")),
    registry = new ExecutorRegistry();
  const finishes = [];
  const requests = [];
  const gate = Promise.withResolvers<void>(),
    starts: string[] = [];
  let stops = 0;
  const evidence = {
    confirmed: true,
    method: "already_exited",
    cancelSent: true,
    confirmedAt: new Date().toISOString(),
  };
  for (const id of ["agy-acp", "codex-exec"])
    registry.register({
      id,
      displayName: id,
      defaultModel: "mock",
      capabilities: { worktreeWrite: true, verifiedLevel: "verified" },
      async startRun(req) {
        requests.push(req);
        starts.push(req.prompt);
        const d = Promise.withResolvers();
        finishes.push(() => d.resolve({ stopReason: "completed", summary: "OK" }));
        return {
          done: d.promise,
          requestCancel() {
            stops++;
          },
          async confirmStop() {
            await gate.promise;
            return evidence;
          },
        };
      },
    });
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  t.after(() => {
    store.close();
    rmSync(base, { recursive: true, force: true });
  });
  const p = rt.registerProject({
    rootPath: mkdtempSync(join(base, "project")),
    name: "test",
    scopePartition: "work",
    defaultExecutorId: "agy-acp",
  });
  const { task } = await rt.createAndStartTask({
    projectId: p.id,
    title: "sample",
    goal: "sample",
    autoStart: false,
  });
  if (owner !== "baseline") {
    store.transitionTaskStatus(task.id, "paused");
    rt.switchKernel(task.id, true);
    if (owner === "rollback") rt.switchKernel(task.id, false);
  }
  await rt.dispatchRun(task.id, { executorId: "agy-acp", prompt: "sample" });
  return { rt, store, requests, finishes, base, id: task.id, gate, starts, stops: () => stops, root: p.rootPath };
}
const queue = { mode: "queue", text: "再补一个空状态", addAsConstraint: true, supplementId: "one" };
for (const owner of ["baseline", "kernel", "rollback"]) {
  for (const first of ["pause", "cancel"])
    test(owner + " TK-01 " + first, async (t) => {
      const { rt, store, id, gate, stops } = await fixture(t, owner);
      const actions =
        first === "pause" ? [rt.pauseTask(id), rt.cancelTask(id)] : [rt.cancelTask(id), rt.pauseTask(id)];
      gate.resolve();
      await Promise.all(actions);
      assert.equal(stops(), 1);
      assert.equal(store.getTask(id).status, "cancelled");
    });
  for (const action of ["pauseTask", "cancelTask"])
    test(owner + " TK-02 " + action, async (t) => {
      const { rt, store, id, gate, starts } = await fixture(t, owner);
      const switched = rt.handoffOrResumeTask(id, { executorId: "codex-exec" });
      const stop = rt[action](id);
      gate.resolve();
      await stop;
      await assert.rejects(switched);
      assert.equal(starts.length, 1);
      assert.equal(store.getTask(id).status, action === "pauseTask" ? "paused" : "cancelled");
    });
  test(owner + " TK-03/04 first queued, retry and resume", async (t) => {
    const { rt, store, id, gate, starts } = await fixture(t, owner);
    gate.resolve();
    await rt.pauseTask(id);
    for (const supplementId of ["one", "one", "two"])
      assert.ok((await rt.appendInstruction(id, { ...queue, supplementId })).queued);
    assert.equal(starts.length, 1);
    assert.equal(store.listPendingSupplements(id).length, 2);
    await rt.handoffOrResumeTask(id, {});
    assert.equal(starts.length, 2);
    assert.equal(store.listPendingSupplements(id).length, 0);
  });
  test(owner + " TK-04 rollback", async (t) => {
    const { rt, store, id } = await fixture(t, owner);
    const events = [];
    store.onEvent((e) => events.push(e));
    store.enqueueSupplement = () => {
      throw Error("fault");
    };
    await assert.rejects(rt.appendInstruction(id, queue), /fault/);
    assert.deepEqual(store.getTask(id).constraints, []);
    assert.equal(events.length, 0);
    assert.ok(!store.listEventsByTask(id).some((e) => e.eventType === "task_supplemented"));
  });
}
test("TK-01 restart retains cancellation and lease until safe exit", async (t) => {
  const { rt, store, id, base } = await fixture(t);
  const run = store.getTask(id).activeRunId;
  store.updateRunRuntimeInfo(run, { pid: 123456 });
  void rt.cancelTask(id);
  const recovered = new HarnessStore(join(base, "db"));
  recovered.recoverInterruptedRunsOnBoot(() => true);
  assert.equal(recovered.getTask(id).activeRunId, run);
  assert.equal(recovered.coordination(id).intent, "cancelled");
  recovered.recoverInterruptedRunsOnBoot(() => false);
  assert.equal(recovered.getTask(id).activeRunId, null);
  assert.equal(recovered.getTask(id).status, "cancelled");
  recovered.close();
});
test("CTX-01 partial receipt, no inferred adoption, late events fenced", async (t) => {
  const { rt, store, id, gate, requests } = await fixture(t, "kernel");
  await rt.appendInstruction(id, queue);
  await rt.appendInstruction(id, { ...queue, supplementId: "two", text: "移动端" });
  gate.resolve();
  await rt.handoffOrResumeTask(id, { executorId: "codex-exec" });
  const [old, current] = requests;
  old.onStream({ channel: "progress", data: { text: "OBSOLETE" } });
  current.onStream({ channel: "progress", data: { text: "检查布局" } });
  current.onAdopted([current.supplementIds[0]], "receipt-1");
  old.onAdopted(current.supplementIds, "stale");
  current.onAdopted([current.supplementIds[0]], "receipt-1");
  assert.deepEqual(
    store.receipts(id).map((r) => r.state),
    ["已采用", "已送达"],
  );
  assert.equal(store.listEventsByTask(id).filter((e) => e.payload.kind === "adoption").length, 1);
  const router = new CommandRouter(rt, undefined, {
    decide() {
      throw Error("brain must stay idle");
    },
  });
  for (const text of ["进度如何？", "移动端要求采用了吗", "哪个任务需要我处理"]) {
    const out = await router.handleCommand({ text, source: "assistant", idempotencyKey: text });
    assert.equal(out.action, "direct_reply");
    if (!text.startsWith("哪个")) {
      assert.match(out.reply, /检查布局/);
      assert.match(out.reply, /无采用回执/);
      assert.ok(!out.reply.includes("OBSOLETE"));
      assert.equal(out.evidence[0].taskId, id);
    }
  }
  assert.equal(requests.length, 2);
  assert.equal(store.coordination(id).requirements, 3);
});
test("CTX-01 lost acknowledgement requires reconciliation before resuming", async (t) => {
  const { rt, store, id, gate, base } = await fixture(t);
  const pause = rt.pauseTask(id);
  await rt.appendInstruction(id, queue);
  gate.resolve();
  await pause;
  const item = store.listPendingSupplements(id)[0];
  const reopened = new HarnessStore(join(base, "db"));
  const engine = new TaskRuntimeEngine({ dataDir: base, store: reopened, registry: rt.registry });
  await engine.appendInstruction(id, queue);
  assert.equal(reopened.listPendingSupplements(id).length, 1);
  reopened.startRun(id, { executorId: "agy-acp", claims: [item.id] });
  reopened.recoverInterruptedRunsOnBoot(
    () => false,
    () => false,
  );
  assert.equal(reopened.receipts(id)[0].state, "未知");
  await assert.rejects(engine.handoffOrResumeTask(id, {}), /未知/);
  assert.throws(() => engine.switchKernel(id, true));
  reopened.reconcile(id, item.id, true);
  await engine.handoffOrResumeTask(id, {});
  assert.equal(reopened.receipts(id)[0].state, "已送达");
  reopened.close();
});
for (const owner of ["baseline", "kernel", "rollback"])
  for (const revoke of [true, false])
    test(owner + " single completion path with revoke=" + revoke, async (t) => {
      const { rt, store, id, gate, starts, finishes } = await fixture(t, owner);
      await rt.appendInstruction(id, queue);
      if (revoke) rt.revokeTaskAllowPatterns(id);
      gate.resolve();
      finishes[0]();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(starts.length, revoke ? 1 : 2);
      assert.equal(store.listPendingSupplements(id).length, revoke ? 1 : 0);
      const events = store
        .listEventsByTask(id)
        .filter((e) => e.payload.kind === "task_decision" && e.payload.input.request === "continue");
      assert.equal(events.length, 1);
      assert.equal(events[0].payload.owner, owner === "kernel" ? "kernel" : "baseline");
      assert.equal(events[0].payload.diverged, false);
    });

test("P0 任务详情与主脑的进度追问不会打断、排队或改写需求", async (t) => {
  const { rt, store, id, gate, starts, requests, stops } = await fixture(t);
  gate.resolve();
  requests[0].onStream({ channel: "progress", data: { text: "复验图片路由" } });
  const before = store.coordination(id);
  const router = new CommandRouter(rt);
  for (const text of ["你现在在干嘛", "现在在做什么？", "进度怎么样"]) {
    const result = await rt.appendInstruction(id, {
      ...queue,
      addAsConstraint: false,
      mode: "interrupt",
      text,
      supplementId: text,
    });
    assert.match(result.progressReply, /复验图片路由/);
    const reply = await router.handleCommand({ taskId: id, source: "assistant", text, idempotencyKey: text });
    assert.equal(reply.action, "direct_reply");
    assert.match(reply.reply, /复验图片路由/);
  }
  assert.deepEqual(store.coordination(id), before);
  assert.equal(starts.length, 1);
  assert.equal(stops(), 0);
  await rt.pauseTask(id);
  const out = await rt.appendInstruction(id, { ...queue, addAsConstraint: false, text: "你在干什么" });
  assert.match(out.progressReply, /暂停/);
  assert.equal(store.receipts(id).length, 0);
  await rt.appendInstruction(id, { ...queue, text: "汇报进度，然后修复图片路由" });
  assert.equal(store.receipts(id).length, 1);
  await rt.handoffOrResumeTask(id, { forceFreshSession: true });
  assert.match(starts.at(-1), /复验图片路由/);
  assert.match(starts.at(-1), /然后修复图片路由/);
});

test("P0 重派绑定同项目原需求和验收反馈，取消的旧任务不作为完成结果", async (t) => {
  const { rt, store, id, gate, starts } = await fixture(t);
  gate.resolve();
  const projectId = store.getTask(id).projectId;
  await rt.cancelTask(id);
  const old = await rt.createAndStartTask({ projectId, title: "分流问题", goal: "分流说明与实际模型不一致" });
  await rt.appendInstruction(old.task.id, {
    ...queue,
    mode: "interrupt",
    text: "验收发现图片回归，请补齐幂等测试",
  });
  await rt.cancelTask(old.task.id);
  const router = new CommandRouter(rt);
  const result = await router.handleCommand({
    projectId,
    source: "assistant",
    text: "重新派发子任务完成分流bug的后续修复",
    permLevel: "worktree_write",
    idempotencyKey: "redispatch",
  });
  assert.equal(result.action, "task_created");
  assert.match(store.getTask(result.task.id).dispatchContext.excerpt, /验收发现图片回归/);
  assert.match(starts.at(-1), /分流说明与实际模型不一致/);
  assert.doesNotMatch(starts.at(-1), /sample/);
  assert.equal(store.getTask(old.task.id).status, "cancelled");
});

test("P0 多个分流任务须选择来源，跨项目及过期确认不得派发", async (t) => {
  const { rt, store, id, gate, starts, base } = await fixture(t);
  gate.resolve();
  const projectId = store.getTask(id).projectId;
  await rt.cancelTask(id);
  const original = await rt.createAndStartTask({
    projectId,
    title: "分流问题",
    goal: "分流说明不符",
    autoStart: false,
  });
  await rt.createAndStartTask({ projectId, title: "分流回归", goal: "分流模型不符", autoStart: false });
  const other = rt.registerProject({
    rootPath: mkdtempSync(join(base, "repo-")),
    name: "other",
    scopePartition: "work",
    defaultExecutorId: "agy-acp",
  });
  await rt.createAndStartTask({ projectId: other.id, title: "分流", goal: "其他项目", autoStart: false });
  const router = new CommandRouter(rt);
  const command = {
    projectId,
    text: "重新派发子任务完成分流bug的后续修复",
    source: "assistant",
    idempotencyKey: "choose",
    permLevel: "worktree_write",
  };
  const preview = await router.handleCommand(command);
  assert.equal(preview.action, "context_preview");
  assert.equal(preview.sources.length, 2);
  const contextSelection = preview.sources.find((s) => s.sourceId === "task:" + original.task.id);
  assert.ok(contextSelection);
  store.recordTaskSupplement(original.task.id, {
    text: "补测图片",
    mode: "interrupt",
    queued: false,
    addAsConstraint: false,
  });
  await assert.rejects(router.handleCommand({ ...command, contextSelection }), /失效/);
  assert.equal(starts.length, 1);
  const next = { ...command, idempotencyKey: "confirm", taskId: original.task.id, permLevel: undefined };
  const selected = await router.handleCommand(next);
  assert.equal(selected.action, "context_preview");
  const res = await router.handleCommand({ ...next, contextSelection: selected.sources[0] });
  assert.equal(res.action, "task_created");
  assert.match(starts.at(-1), /补测图片/);
  assert.doesNotMatch(starts.at(-1), /其他项目|分流模型不符/);
});

test("P0 暂停后跨会话恢复保留已送达补充及进度，忽略工具噪声", async (t) => {
  const { rt, store, id, gate, requests, starts } = await fixture(t);
  gate.resolve();
  await rt.appendInstruction(id, { ...queue, addAsConstraint: false, text: "保留中文搜索" });
  await rt.handoffOrResumeTask(id, {});
  requests.at(-1).onStream({ channel: "progress", data: { text: "已定位搜索入口 token=sensitive" } });
  for (let i = 0; i < 210; i++)
    store.appendEvent({
      taskId: id,
      eventType: "run_progress",
      payload: { text: "噪声", channel: "tool_update" },
    });
  await rt.pauseTask(id);
  await rt.handoffOrResumeTask(id, { forceFreshSession: true });
  assert.match(starts.at(-1), /已定位搜索入口/);
  assert.match(starts.at(-1), /保留中文搜索/);
  assert.doesNotMatch(starts.at(-1), /噪声|sensitive/);
  assert.equal(store.listPendingSupplements(id).length, 0);
});
