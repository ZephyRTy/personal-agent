import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CommandRouter,
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
  type ExecutorRunRequest,
} from "../src/index.ts";
import type { SubmitCommandInput } from "@personal-agent/shared";

const issues = [
  "分析成果无法复用",
  "缺少终止入口",
  "只读写入被拒却显示待验收",
  "默认模型与思考强度不好设置",
];
const feedback =
  "自举过程中遇到的问题\n" + issues.map((s, i) => i + 1 + ". " + s).join("\n");
function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "p05-"));
  const store = new HarnessStore(join(dataDir, "db"));
  const registry = new ExecutorRegistry();
  const calls: ExecutorRunRequest[] = [];
  for (const id of ["agy-acp", "codex-exec"])
    registry.register({
      id,
      displayName: id,
      defaultModel: "test",
      capabilities: {
        streaming: true,
        approvalGate: true,
        cooperativeCancel: true,
        sessionResume: false,
        worktreeWrite: true,
        structuredOutput: false,
        quotaQuery: false,
        verifiedLevel: "verified",
      },
      async checkHealth() {
        return { available: true, authenticated: true };
      },
      async startRun(req) {
        calls.push(req);
        const stopEvidence = {
          confirmed: true,
          method: "already_exited" as const,
          confirmedAt: new Date().toISOString(),
          cancelSent: false,
        };
        return {
          done: Promise.resolve({
            stopReason: "completed" as const,
            summary: "ok",
            stopEvidence,
          }),
          requestCancel() {},
          async confirmStop() {
            return stopEvidence;
          },
        };
      },
    });
  const rt = new TaskRuntimeEngine({ store, registry, dataDir });
  t.after(async () => {
    await rt.shutdownAll();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const projectId = rt.registerProject({
    name: "P05",
    rootPath: dataDir,
    scopePartition: "work",
    defaultExecutorId: "agy-acp",
  }).id;
  const router = new CommandRouter(rt, undefined, {
    async decide({ userText }) {
      return userText.startsWith("自举")
        ? { intent: "direct_reply", reply: "四点已收到。建议改代码并推送。" }
        : { intent: "new_task", permLevel: "worktree_write" };
    },
    async close() {},
  });
  async function seed(inputText = feedback, id = "first") {
    const result = await router.handleCommand({
      text: inputText,
      idempotencyKey: id,
      projectId,
      source: "assistant",
    });
    assert.equal(result.action, "direct_reply");
    store.appendAssistantMessage({
      id,
      projectId,
      inputText,
      scopeLabel: "P05",
      result,
    });
  }
  const cmd: SubmitCommandInput = {
    text: "先出一份规划方案",
    projectId,
    source: "assistant",
    idempotencyKey: "plan",
  };
  return { rt, router, store, seed, cmd, calls };
}
test("P05 user feedback reaches the actual executor only after confirmation", async (t) => {
  const { router, seed, cmd, calls } = fixture(t);
  await seed();
  const preview = await router.handleCommand(cmd);
  if (preview.action === "context_preview") {
    assert.equal(calls.length, 0);
    const { sourceId, digest, excerpt } = preview.sources[0];
    await router.handleCommand({
      ...cmd,
      contextSelection: { sourceId, digest, excerpt },
    });
  }
  assert.equal(calls.length, 1);
  for (const issue of issues)
    assert.ok(calls[0].prompt.includes(issue), calls[0].prompt);
  assert.equal(calls[0].permLevel, "read_only");
  assert.ok(!calls[0].prompt.includes("建议改代码并推送"));
  assert.equal(preview.action, "context_preview");
});

async function selection(
  router: CommandRouter,
  cmd: SubmitCommandInput,
  id = "first",
) {
  const preview = await router.handleCommand(cmd);
  assert.equal(preview.action, "context_preview");
  const s = preview.sources.find((x) => x.sourceId === id)!;
  assert.ok(s);
  return { sourceId: s.sourceId, digest: s.digest, excerpt: s.excerpt };
}

test("P05 long input, explicit executor, forced new and provider fallback", async (t) => {
  const { rt, seed, cmd, calls } = fixture(t);
  await seed(feedback.replace("1.", "1." + "字".repeat(360)));
  const fallback = new CommandRouter(rt);
  const request = {
    ...cmd,
    text: "@codex 针对刚才四点出方案",
    forceNewTask: true,
  };
  const contextSelection = await selection(fallback, request);
  await fallback.handleCommand({ ...request, contextSelection });
  assert.match(calls[0].prompt, /默认模型与思考强度/);
  assert.equal(calls[0].permLevel, "read_only");
  assert.equal(
    rt.store.listRunsByTask(calls[0].taskId)[0].executorId,
    "codex-exec",
  );
});

test("P05 only referenced numbers, malformed numbers and over-budget excerpts", async (t) => {
  const { router, seed, cmd, calls } = fixture(t);
  await seed();
  const missing = await selection(router, { ...cmd, text: "先做第九项" });
  assert.equal(missing.excerpt, "");
  const req = { ...cmd, text: "就按第二、四点做" };
  const s = await selection(router, req);
  await assert.rejects(
    router.handleCommand({
      ...req,
      contextSelection: { ...s, excerpt: "长".repeat(6001) },
    }),
  );
  await router.handleCommand({ ...req, contextSelection: s });
  assert.deepEqual(
    issues.map((k) => calls[0].prompt.includes(k)),
    [false, true, false, true],
  );
});

test("P05 deliberate selection between topics, user edits, replay and handoff", async (t) => {
  const { rt, router, seed, store, cmd, calls } = fixture(t);
  await seed();
  await seed("自举第二个主题 独立事项", "other");
  const preview = await router.handleCommand(cmd);
  assert.equal(preview.action, "context_preview");
  assert.equal(preview.sources.length, 2);
  assert.equal(calls.length, 0);
  const contextSelection = await selection(router, cmd);
  contextSelection.excerpt += "\n需要逐项说明验收条件";
  const request = { ...cmd, contextSelection };
  const [one, two] = await Promise.all([
    router.handleCommand(request),
    router.handleCommand(request),
  ]);
  assert.equal(one.action, "task_created");
  assert.equal(two.action, "task_created");
  assert.equal(one.task.id, two.task.id);
  assert.equal((await router.handleCommand(request)).deduplicated, true);
  await assert.rejects(
    router.handleCommand({
      ...request,
      contextSelection: { ...contextSelection, excerpt: "其他内容" },
    }),
  );
  assert.equal(calls.length, 1);
  store.clearAssistantMessages(cmd.projectId);
  router.clearScopeHistory(cmd.projectId);
  for (const executorId of ["codex-exec", "agy-acp"]) {
    await rt.handoffOrResumeTask(one.task.id, {
      executorId,
      forceFreshSession: true,
    });
  }
  assert.equal(calls.length, 3);
  for (const req of calls) {
    assert.ok(issues.every((k) => req.prompt.includes(k)));
    assert.match(req.prompt, /逐项说明验收条件/);
    assert.doesNotMatch(req.prompt, /独立事项/);
    assert.equal(req.permLevel, "read_only");
  }
});

test("P05 reject stale, cleared, forged and cross-scope confirmations", async (t) => {
  const { router, store, seed, cmd, calls, rt } = fixture(t);
  await seed();
  const s = await selection(router, cmd);
  const foreign = rt.registerProject({
    name: "Foreign",
    rootPath: join(rt.artifactsDir),
    scopePartition: "work",
    defaultExecutorId: "agy-acp",
  });
  for (const projectId of [foreign.id, undefined]) {
    const res = await router.handleCommand({ ...cmd, projectId });
    assert.equal(res.action, "direct_reply");
    assert.ok(!JSON.stringify(res).includes(issues[0]));
    await assert.rejects(
      router.handleCommand({ ...cmd, projectId, contextSelection: s }),
    );
  }
  await assert.rejects(
    router.handleCommand({
      ...cmd,
      contextSelection: { ...s, sourceId: "other" },
    }),
  );
  await assert.rejects(
    router.handleCommand({
      ...cmd,
      idempotencyKey: "swapped",
      contextSelection: s,
    }),
  );
  await assert.rejects(
    router.handleCommand({ ...cmd, text: "终止任务", contextSelection: s }),
  );
  store.clearAssistantMessages(cmd.projectId);
  router.clearScopeHistory(cmd.projectId);
  await assert.rejects(router.handleCommand({ ...cmd, contextSelection: s }));
  assert.equal(calls.length, 0);
});

test("P05 persisted sources survive reopening and stale preview cannot auto-dispatch", async (t) => {
  const { rt, store, router, seed, cmd } = fixture(t);
  await seed();
  const old = await selection(router, cmd);
  const reopened = new HarnessStore(join(rt.artifactsDir, "..", "db"));
  t.after(() => reopened.close());
  const next = new CommandRouter(
    new TaskRuntimeEngine({
      dataDir: join(rt.artifactsDir, ".."),
      store: reopened,
      registry: rt.registry,
    }),
  );
  await assert.rejects(next.handleCommand({ ...cmd, contextSelection: old }));
  const s = await selection(next, cmd);
  const result = await next.handleCommand({ ...cmd, contextSelection: s });
  assert.equal(result.action, "task_created");
  assert.equal(
    store.getTask(result.task.id)?.dispatchContext?.excerpt,
    feedback,
  );
  assert.ok(
    issues.every((x) =>
      rt.previewHandoffBrief(result.task.id).briefText.includes(x),
    ),
  );
});

test("P05 unrelated new request does not inherit context", async (t) => {
  const { router, seed, cmd, calls } = fixture(t);
  await seed();
  await router.handleCommand({
    ...cmd,
    text: "换个话题，不引用前文，分析本地目录结构",
    permLevel: "read_only",
  });
  assert.equal(calls.length, 1);
  assert.ok(issues.every((k) => !calls[0].prompt.includes(k)));
});

test("P05 previously restricted source cannot grant new write access", async (t) => {
  const { router, seed, cmd, calls } = fixture(t);
  await seed("自举讨论，仅只读。引用示例：请修改代码并提交");
  const req = {
    ...cmd,
    text: "按刚才的需求实现",
    permLevel: "worktree_write" as const,
  };
  const s = await selection(router, req);
  await router.handleCommand({
    ...req,
    contextSelection: { ...s, excerpt: "请修改代码并提交" },
  });
  assert.equal(calls[0].permLevel, "read_only");
});

test("P05 semantic reference requires confirmation and separates provider history across scopes", async (t) => {
  const { rt, seed, cmd, calls } = fixture(t);
  await seed();
  const keys: string[] = [];
  const router = new CommandRouter(rt, undefined, {
    async decide(ctx) {
      keys.push(ctx.historyKey!);
      if (ctx.userText.startsWith("换个话题")) {
        assert.deepEqual(ctx.recentTurns, []);
        assert.deepEqual(ctx.tasks, []);
      }
      if (ctx.userText === "拆成可验收的清单")
        return { intent: "new_task", needsContext: true };
      return { intent: "direct_reply", reply: "OK" };
    },
    async close() {},
  });
  const req = { ...cmd, text: "拆成可验收的清单" };
  const contextSelection = await selection(router, req);
  assert.equal(calls.length, 0);
  await router.handleCommand({ ...req, contextSelection });
  assert.equal(calls.length, 1);
  assert.ok(issues.every((k) => calls[0].prompt.includes(k)));
  await router.handleCommand({
    ...cmd,
    idempotencyKey: "reset",
    text: "换个话题，解释类型推断",
  });
  router.clearScopeHistory(cmd.projectId);
  await router.handleCommand({
    ...cmd,
    idempotencyKey: "cleared",
    text: "解释类型推断",
  });
  await router.handleCommand({
    ...cmd,
    idempotencyKey: "global",
    projectId: undefined,
    text: "解释类型推断",
  });
  assert.equal(new Set(keys).size, 4);
});
