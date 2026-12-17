import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SubmitCommandInputSchema } from "@personal-agent/shared";
import { CommandRouter, ExecutorRegistry, HarnessStore, TaskRuntimeEngine } from "../src/index.ts";
import { createAssistantRecovery } from "../../../apps/desktop/src/lib/assistant-recovery.ts";

const original = { shadow: false, kernel: true };
const changed = { shadow: true, kernel: false };
const text = "实现页面搜索";
const draft = {
  text,
  scopeLabel: "private-label",
  remainingDraft: text,
  composerOverrides: {},
  deliveryMode: "isolated" as const,
};

function profile() {
  let data: unknown;
  return {
    restart: () =>
      createAssistantRecovery(async (change) => {
        data = structuredClone(change(structuredClone(data)));
      }),
    read: () => structuredClone(data) as Record<string, unknown>[],
    corrupt: (value: unknown) => {
      data = value;
    },
  };
}

for (const accepted of [true, false]) {
  test(`BOOT-11 restart after ${accepted ? "lost receipt" : "request never reaching router"}`, async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), "boot11-"));
    const store = new HarnessStore(join(dataDir, "db"));
    const registry = new ExecutorRegistry();
    const starts: string[] = [];
    registry.register({
      id: "agy-acp",
      displayName: "offline",
      defaultModel: "mock",
      capabilities: { worktreeWrite: true, verifiedLevel: "verified" },
      async startRun(req) {
        starts.push(req.taskId);
        return {
          done: new Promise(() => {}),
          requestCancel() {},
          async confirmStop() {
            return {
              confirmed: true,
              method: "already_exited",
              confirmedAt: new Date().toISOString(),
              cancelSent: true,
            };
          },
        };
      },
    });
    const runtime = new TaskRuntimeEngine({ store, registry, dataDir });
    t.after(async () => {
      await runtime.shutdownAll();
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    });
    const projectId = runtime.registerProject({
      name: "fixture",
      rootPath: mkdtempSync(join(dataDir, "project-")),
      scopePartition: "work",
      defaultExecutorId: "agy-acp",
    }).id;
    const router = new CommandRouter(runtime, undefined, {
      async decide() {
        return { intent: "new_task", suggestedTitle: text, providerLabel: "mock" };
      },
      async close() {},
    });
    const disk = profile();
    const request = { ...draft, projectId };
    const prepare = async (defaults: typeof original) => {
      const { key, meta, runOptions, acknowledgeOnSuccess } = await disk.restart().prepare(request, defaults);
      assert.equal(acknowledgeOnSuccess, true);
      assert.deepEqual(meta, { projectId, deliveryMode: "isolated" });
      return SubmitCommandInputSchema.parse({
        ...meta,
        runOptions,
        idempotencyKey: key,
        source: "assistant",
        text,
      });
    };
    const first = await prepare(original);
    assert.equal(disk.read()[0].key, first.idempotencyKey);
    if (accepted) assert.equal((await router.handleCommand(first)).action, "task_created");
    // Discard the renderer without running a catch or an unload handler.
    const retry = await prepare(changed);
    assert.deepEqual(retry, first);
    assert.equal(starts.length, Number(accepted));
    const receipt = await router.handleCommand(retry);
    assert.equal(receipt.action, "task_created");
    assert.equal(receipt.deduplicated, accepted);
    assert.equal(store.listTasks().length, 1);
    assert.equal(starts.length, 1);
    assert.ok(store.coordination(starts[0]).kernel);
    await disk.restart().acknowledge(retry.idempotencyKey);
    assert.deepEqual(disk.read(), []);
    await runtime.pauseTask(starts[0]);
    const fresh = await prepare(original);
    assert.notEqual(fresh.idempotencyKey, first.idempotencyKey);
    assert.equal((await router.handleCommand(fresh)).action, "task_created");
    assert.equal(store.listTasks().length, 2);
  });
}

test("BOOT-11 isolates scopes, clears one scope, honors explicit options and excludes plaintext", async () => {
  const disk = profile();
  const input = { ...draft, projectId: "private-project", targetPaths: ["secret/path"], modelId: "private-model" };
  const first = await disk.restart().prepare(input, original);
  const saved = disk.read()[0];
  assert.deepEqual(Object.keys(saved).sort(), ["createdAt", "digest", "kernel", "key", "scope", "shadow"]);
  for (const value of [text, input.scopeLabel, input.projectId, input.targetPaths[0], input.modelId]) {
    assert.ok(!JSON.stringify(saved).includes(value));
  }
  const other = await disk.restart().prepare({ ...input, projectId: "other" }, changed);
  const all = await disk.restart().prepare({ ...input, projectId: undefined }, changed);
  assert.equal(new Set([first.key, other.key, all.key]).size, 3);
  assert.equal((await disk.restart().prepare(input, original)).key, first.key);
  assert.notEqual((await disk.restart().prepare({ ...input, text: text + "!" }, original)).key, first.key);
  assert.notEqual((await disk.restart().prepare({ ...input, modelId: "other" }, original)).key, first.key);
  const overridden = await disk.restart().prepare({ ...input, composerOverrides: { shadow: true } }, changed);
  assert.notEqual(overridden.key, first.key);
  assert.deepEqual(overridden.runOptions, changed);
  await disk.restart().acknowledge(first.key);
  assert.equal((await disk.restart().prepare(input, original)).key, overridden.key);
  await disk.restart().clear(input.projectId);
  assert.deepEqual(
    disk.read().map((r) => r.key),
    [other.key, all.key],
  );
  await disk.restart().clear(null);
  assert.deepEqual(
    disk.read().map((r) => r.key),
    [other.key],
  );
});

test("BOOT-11 expiry, malformed storage and unavailable storage", async () => {
  const disk = profile();
  const first = await disk.restart().prepare(draft, original);
  const [row] = disk.read();
  disk.corrupt([
    null,
    {},
    { ...row, key: "not-a-key" },
    { ...row, shadow: 1 },
    { ...row, createdAt: Date.now() - 86_400_000 },
    { ...row, createdAt: Date.now() + 60_000 },
  ]);
  await disk.restart().prune();
  assert.deepEqual(disk.read(), []);
  disk.corrupt("invalid");
  assert.notEqual((await disk.restart().prepare(draft, original)).key, first.key);
  const session = createAssistantRecovery(async () => {
    throw Error("denied");
  });
  const pending = await session.prepare(draft, original);
  assert.deepEqual(await session.prepare(draft, changed), pending);
  await session.acknowledge(pending.key);
  assert.notEqual((await session.prepare(draft, original)).key, pending.key);
});

test("BOOT-11 excluded paths and retry of final failed segment stay session-only", async () => {
  let accesses = 0;
  const session = createAssistantRecovery(async () => {
    accesses++;
  });
  for (const extra of [
    { unknownProtocolField: true },
    { baseline: { ref: "a", digest: "b", extra: 1 } },
    { taskId: "old" },
    { text: "@tsk_old append" },
    { attachments: [] },
    { contextSelection: {} },
    { referenceRunId: "run" },
    { parent: "parent" },
    { previewKey: "retry" },
  ]) {
    const result = await session.prepare({ ...draft, ...extra } as typeof draft, original);
    assert.ok(result.signature);
  }
  const failed = await session.prepare({ ...draft, composerOverrides: undefined }, original);
  const resent = await session.prepare(draft, original, { key: failed.key, signature: failed.signature! });
  assert.equal(resent.key, failed.key);
  assert.equal(resent.acknowledgeOnSuccess, false);
  assert.equal(accesses, 0);
});

test("BOOT-11 retries preserve original per-send options through another loss and explicit retry", async () => {
  const disk = profile();
  const first = await disk.restart().prepare(
    {
      ...draft,
      runOptions: original,
      composerOverrides: { kernel: true },
    },
    { shadow: false, kernel: false },
  );
  const retry = await disk.restart().prepare({ ...draft, runOptions: changed }, changed);
  assert.equal(retry.key, first.key);
  assert.deepEqual(retry.runOptions, original);
  const session = disk.restart();
  const again = await session.prepare({ ...draft, composerOverrides: original, runOptions: original }, changed);
  assert.equal(again.key, first.key);
  const exact = await session.prepare(
    {
      text,
      scopeLabel: draft.scopeLabel,
      previewKey: first.key,
      runOptions: again.runOptions,
    },
    changed,
  );
  assert.equal(exact.acknowledgeOnSuccess, true);
  await session.acknowledge(exact.key);
  assert.notEqual((await disk.restart().prepare(draft, original)).key, first.key);
});

test("BOOT-11 a failed storage commit still retains the key for same-session retries", async () => {
  const session = createAssistantRecovery(async (change) => {
    change([]);
    throw Error("quota exceeded");
  });
  const sent = await session.prepare(draft, original);
  assert.deepEqual(await session.prepare(draft, changed), sent);
  await session.clear(null);
  assert.notEqual((await session.prepare(draft, original)).key, sent.key);
});
