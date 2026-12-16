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
