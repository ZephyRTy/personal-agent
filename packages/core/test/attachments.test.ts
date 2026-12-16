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
  const result = await router.handleCommand(input);
  assert.equal(result.action, "task_created");
  const id = result.task.id;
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
  store.close();
  const again = new HarnessStore(path);
  assert.deepEqual(again.taskFiles(id), [image, note]);
  again.close();
});
