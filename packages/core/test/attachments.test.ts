import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { checkFiles } from "../src/runtime/attachments.ts";
import { AgyAcpAdapter } from "../src/executors/agy-acp.ts";
import { CodexExecAdapter } from "../src/executors/codex-exec.ts";
import {
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
  CommandRouter,
  type ExecutorRunRequest,
} from "../src/index.ts";
const image = {
  name: "image.png",
  mime: "image/png" as const,
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
};
const note = {
  name: "notes.md",
  mime: "text/plain" as const,
  data: Buffer.from("FOLLOW_9876").toString("base64"),
};
test("attachments: reject unsupported content, path names, oversized and unsupported executors", () => {
  checkFiles([image, note], "agy-acp");
  assert.throws(() => checkFiles([image], "direct-llm"));
  assert.throws(() => checkFiles(Array(7).fill(image)));
  assert.throws(() => checkFiles([{ ...image, name: "../a.png" }]));
  assert.throws(() => checkFiles([{ ...image, data: note.data }]));
  assert.throws(() =>
    checkFiles([{ ...note, data: Buffer.alloc(65537, 65).toString("base64") }]),
  );
  assert.throws(() => checkFiles([{ ...note, data: "/w==" }]));
});
test("attachments: queue, handoff, idempotency, isolation and restart", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "attachments-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "db");
  const store = new HarnessStore(path);
  const registry = new ExecutorRegistry();
  const calls: ExecutorRunRequest[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  for (const adapter of [new AgyAcpAdapter(), new CodexExecAdapter()]) {
    adapter.startRun = async (req) => {
      calls.push(req);
      return {
        requestCancel() {},
        done: gate.then(() => ({
          stopReason: "completed" as const,
          summary: "OK",
        })),
        confirmStop: async () => ({
          confirmed: true,
          cancelSent: false,
          method: "already_exited" as const,
          confirmedAt: new Date().toISOString(),
        }),
      };
    };
    registry.register(adapter);
  }
  const rt = new TaskRuntimeEngine({ dataDir: root, store, registry });
  const router = new CommandRouter(rt);
  const input = {
    projectId: rt.registerProject({name:"attachments",rootPath:root,scopePartition:"work",defaultExecutorId:"agy-acp"}).id,
    text: "请分析图片",
    attachments: [image],
    idempotencyKey: "image-1",
    source: "assistant" as const,
  };
  await assert.rejects(
    router.handleCommand({
      ...input,
      idempotencyKey: "none",
      text: "不要派发任务",
    }),
  );
  const agy = store.getExecutorConfig("agy-acp")!;
  const codex = store.getExecutorConfig("codex-exec")!;
  for (const [cfg, modelId, acceptsImages] of [
    [agy, "vision-model", true], [codex, "text-model", false],
  ] as const) {
    store.upsertExecutorConfig({ ...cfg, defaultModel: modelId, config: {
      ...cfg.config, modelCatalog: { models: [{ id: modelId, displayName: modelId, efforts: [], acceptsImages }] },
    } });
  }
  await assert.rejects(router.handleCommand({
    ...input, idempotencyKey: "bug01-explicit-text", executorId: "codex-exec", modelId: "text-model",
  }), /所选模型不支持图片/);
  assert.equal(store.getEventByIdempotencyKey("bug01-explicit-text"), null);
  assert.equal(calls.length, 0);
  const result = await router.handleCommand(input);
  assert.equal(result.action, "task_created");
  const id = result.task.id;
  assert.equal(result.executorId, "agy-acp");
  assert.equal(result.modelId, "vision-model");
  assert.match(result.routingReason!, /图片附件自动分流.*AGY/);
  assert.doesNotMatch(result.routingReason!, /显式指定/);
  const receipt = store.getInitialRouteDecision(id)!;
  assert.equal(receipt.runId, result.runId);
  assert.equal(receipt.payload.executorId, store.getRun(result.runId!)?.executorId);
  assert.equal(receipt.payload.modelId, store.getRun(result.runId!)?.modelId);
  assert.equal(receipt.payload.reason, result.routingReason);
  // Restore original catalogs before testing the existing cross-executor handoff.
  store.upsertExecutorConfig(agy);
  store.upsertExecutorConfig(codex);
  assert.equal(calls[0].permLevel, "worktree_write");
  assert.deepEqual(calls[0].images, [image]);
  await assert.rejects(router.handleCommand({ ...input, attachments: [note] }));
  await rt.appendInstruction(id, {
    text: "继续",
    attachments: [note],
    mode: "queue",
    executorId: "codex-exec",
    addAsConstraint: false,
  });
  assert.equal(store.taskFiles(id).length, 1);
  release();
  for (
    let i = 0;
    i < 60 && (calls.length < 2 || store.getTask(id)?.activeRunId);
    i++
  )
    await wait(30);
  assert.equal(calls.length, 2);
  assert.equal(
    store.listRunsByTask(id).some((r) => r.executorId === "codex-exec"),
    true,
  );
  assert.deepEqual(calls[1].images, [image]);
  assert.match(calls[1].prompt, /FOLLOW_9876/);
  assert.ok(!JSON.stringify(store.listEventsByTask(id)).includes(image.data));
  assert.deepEqual(store.taskFiles("missing"), []);
  const taskCount = store.listTasks({ projectId: input.projectId }).length;
  for (let i = 0; i < 205; i++) {
    store.appendEvent({ taskId: id, eventType: "route_decision", payload: { action: "task_appended" } });
  }
  assert.ok(!store.listEventsByTask(id).some(e => e.seq === receipt.seq));
  store.upsertExecutorConfig({ ...agy, enabled: false, defaultModel: "changed-after-dispatch" });
  store.close();
  const again = new HarnessStore(path);
  const restarted = new TaskRuntimeEngine({ dataDir: root, store: again, registry });
  const replay = await new CommandRouter(restarted).handleCommand(input);
  assert.equal(replay.action, "task_created");
  assert.equal(replay.deduplicated, true);
  assert.equal(replay.task.id, id);
  assert.equal(replay.runId, result.runId);
  assert.equal(replay.executorId, result.executorId);
  assert.equal(replay.modelId, result.modelId);
  assert.equal(replay.routingReason, result.routingReason);
  assert.equal(again.getInitialRouteDecision(id)?.seq, receipt.seq);
  assert.equal(again.listTasks({ projectId: input.projectId }).length, taskCount);
  assert.equal(again.listRunsByTask(id).length, 2);
  assert.equal(calls.length, 2);
  await restarted.shutdownAll();
  assert.deepEqual(again.taskFiles(id), [image, note]);
  again.close();
});
