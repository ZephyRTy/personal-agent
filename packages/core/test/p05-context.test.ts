import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CommandRouter,
  DirectLlmAdapter,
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
function fixture(t: TestContext, beforeDone?: (req: ExecutorRunRequest) => Promise<void>) {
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
        if (beforeDone) await beforeDone(req);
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
  rt.reviewAnswer = async (_goal,answer) => ({complete:true,answer});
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
    text: "先看派发内容，先出一份规划方案",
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
  assert.equal(calls[0].permLevel, "worktree_write");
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
    text: "@codex 先看派发内容，针对刚才四点出方案",
    forceNewTask: true,
  };
  const contextSelection = await selection(fallback, request);
  await fallback.handleCommand({ ...request, contextSelection });
  assert.match(calls[0].prompt, /默认模型与思考强度/);
  assert.equal(calls[0].permLevel, "worktree_write");
  assert.equal(
    rt.store.listRunsByTask(calls[0].taskId)[0].executorId,
    "codex-exec",
  );
});

test("P05 only referenced numbers, malformed numbers and over-budget excerpts", async (t) => {
  const { router, seed, cmd, calls } = fixture(t);
  await seed();
  const missing = await selection(router, { ...cmd, text: "先看派发内容，先做第九项" });
  assert.equal(missing.excerpt, "");
  const req = { ...cmd, text: "先看派发内容，就按第二、四点做" };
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
    assert.equal(req.permLevel, "worktree_write");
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

test("P05 previously restricted source keeps current task writable", async (t) => {
  const { router, seed, cmd, calls } = fixture(t);
  await seed("自举讨论，仅只读。引用示例：请修改代码并提交");
  const req = {
    ...cmd,
    text: "先看派发内容，按刚才的需求实现",
    permLevel: "worktree_write" as const,
  };
  const s = await selection(router, req);
  await router.handleCommand({
    ...req,
    contextSelection: { ...s, excerpt: "请修改代码并提交" },
  });
  assert.equal(calls[0].permLevel, "worktree_write");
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
  const semantic = await router.handleCommand({...cmd, idempotencyKey:"semantic", text:"拆成可验收的清单"});
  assert.equal(semantic.action, "direct_reply");
  const req = { ...cmd, text: "先看派发内容，拆成可验收的清单" };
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
  assert.equal(new Set(keys).size, 5);
});

test("B 禁止派发优先于手选、自动、任务锚点、强制新建和语义派发", async t => {
  const { router, rt, cmd, calls, store } = fixture(t);
  const text = feedback + "\n5. 模型列表应该在应用启动时自动拉取\n先帮我分析一下，不要派发任务。";
  for (const route of [router, new CommandRouter(rt)]) {
    for (const [index, opts] of [{}, { executorId: "codex-exec" }, { taskId: "missing" }, { forceNewTask: true }].entries()) {
      const res = await route.handleCommand({ ...cmd, ...opts, text, idempotencyKey: "guard-" + index });
      assert.equal(res.action, "direct_reply");
    }
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(store.listTasks(), []);
});

test("B 查看对话日志留在本地，明确派发查看请求时保留写权限", async t => {
  const { router, cmd, calls } = fixture(t);
  for (const executorId of [undefined, "codex-exec"]) {
    const res = await router.handleCommand({ ...cmd, executorId, text: "你查看一下当前候选版的对话日志，你觉得有什么问题", idempotencyKey: "inspect-" + executorId });
    assert.equal(res.action, "direct_reply");
    assert.match(res.reply, /仅检查本地/);
  }
  assert.equal(calls.length, 0);
  for (const text of ["查看一下项目日志", "请派一个子代理只读分析日志"]) {
    const res = await router.handleCommand({ ...cmd, text, executorId: "codex-exec", idempotencyKey: text });
    assert.equal(res.action, "task_created");
    assert.equal(res.task.permLevel, "worktree_write");
    assert.equal(res.task.worktreePath, null);
  }
  assert.equal(calls.length, 2);
});

test("B 引用已结束的实际回答，确认前不派发，清除对话使引用失效", async t => {
  const { router, cmd, store, calls } = fixture(t);
  const text = "查看项目日志";
  const result = await router.handleCommand({ ...cmd, text, idempotencyKey: "read" });
  assert.equal(result.action, "task_created");
  store.appendAssistantMessage({ id: "read", projectId: cmd.projectId!, inputText: text, scopeLabel: "P05", result });
  await new Promise(resolve => setImmediate(resolve));
  const latest = store.listTasksWithResults()[0].latestResult!;
  assert.equal(latest.summary, "ok");
  assert.equal(store.getRun(latest.runId)?.logFilePath, null);
  const request = { ...cmd, text: "先看派发内容，根据刚才的结论出一个分析文档", referenceRunId: latest.runId };
  const contextSelection = await selection(router, request, "run:" + latest.runId);
  assert.equal(contextSelection.excerpt, "ok");
  assert.equal(calls.length, 1);
  store.clearAssistantMessages(cmd.projectId);
  await assert.rejects(router.handleCommand({ ...request, contextSelection }), /引用来源已失效/);
  assert.equal(calls.length, 1);
});

test("B 写入拒绝优先于执行器的 completed 自报", async t => {
  const { router, cmd, store, rt } = fixture(t, async req => {
    const pending = req.onPermissionRequest({
      externalRequestId: "blocked", toolName: "write_file", toolSummary: "write file",
      toolArgs: {}, options: [{ optionId: "deny", kind: "reject_once", name: "拒绝" }],
    });
    rt.resolveApproval(store.listApprovals(req.taskId)[0].id,{runId:req.runId,decision:"reject_once"});
    await pending;
  });
  const result = await router.handleCommand({ ...cmd, text: "请派一个子代理只读分析日志" });
  assert.equal(result.action, "task_created");
  await new Promise(resolve => setImmediate(resolve));
  const task = store.listTasksWithResults()[0];
  assert.equal(task.status, "failed");
  assert.match(task.latestResult!.error!, /写入被拒绝/);
});

test("B 同步模型不覆盖并发设置，接口失败保留已获取的目录", async t => {
  const { rt, store } = fixture(t);
  const id = "codex-exec";
  const adapter = rt.registry.get(id)!;
  adapter.fetchModels = async () => ({
    source: "official_live", models: [{ id: "next", displayName: "Next", efforts: [] }],
  });
  const fetching = rt.refreshExecutorModels(id);
  const current = store.getExecutorConfig(id)!;
  store.upsertExecutorConfig({ ...current, defaultModel: "next", config: { ...current.config, defaultEffort: "high" } });
  const refreshed = await fetching;
  assert.equal(refreshed.executor.defaultModel, "next");
  assert.equal(refreshed.executor.config.defaultEffort, "high");
  adapter.fetchModels = async () => ({ source: "fallback", models: [] });
  const cached = await rt.refreshExecutorModels(id);
  assert.deepEqual(cached.catalog, refreshed.catalog);
});

test("普通追问不预览，明确只读派发合并连续补充且只创建一次", async t => {
  const {router, seed, store, cmd, calls} = fixture(t);
  await seed();
  store.appendAssistantMessage({id:"extra",projectId:cmd.projectId!,scopeLabel:"P05",
    inputText:"还有，主对话需要停止按钮",result:{action:"direct_reply",reply:"已记录",executorId:"brain",deduplicated:false}});
  for (const text of ["分析一下","刚才说的是什么？","第二个问题呢","这些问题怎么修复？","先出一份规划方案"]) {
    const reply = await router.handleCommand({...cmd,text,executorId:"codex-exec",idempotencyKey:text});
    assert.equal(reply.action,"direct_reply");
  }
  assert.equal(calls.length,0);
  const request = {...cmd,text:"请派一个子代理只读分析刚才这些问题"};
  const result = await router.handleCommand(request);
  assert.equal(result.action,"task_created");
  await router.handleCommand(request);
  assert.equal(calls.length,1);
  assert.equal(calls[0].permLevel,"worktree_write");
  for (const issue of [...issues,"主对话需要停止按钮"]) assert.ok(calls[0].prompt.includes(issue));
});

test("主对话中止后忽略迟到的建任务决定，支持下一轮", async t => {
  const {rt,cmd,calls} = fixture(t);
  let release!: () => void;
  const wait = new Promise<void>(resolve => {release=resolve});
  const router = new CommandRouter(rt,undefined,{
    async decide(ctx) {
      if (ctx.userText === "解释目录") return {intent:"direct_reply",reply:"OK"};
      await wait;
      assert.ok(ctx.signal?.aborted);
      return {intent:"new_task"};
    },
    async close(){}
  });
  const pending = router.handleCommand({...cmd,text:"排查项目结构"});
  assert.equal(router.cancelAssistant(cmd.idempotencyKey),true);
  release();
  const res = await pending;
  assert.equal(res.action,"direct_reply");
  assert.match(res.reply,/已中止/);
  assert.equal(calls.length,0);
  assert.equal(router.cancelAssistant(cmd.idempotencyKey),false);
  assert.equal((await router.handleCommand({...cmd,idempotencyKey:"later",text:"解释目录"})).action,"direct_reply");
});

test("主脑判为部分完成时保留报告，禁止直接转开发", async t => {
  const {rt,router,store,cmd,calls} = fixture(t);
  rt.reviewAnswer = async () => ({complete:false,answer:"已找到兜底列表，尚未确认失败原因。"});
  const result = await router.handleCommand({...cmd,text:"查看模型列表"});
  assert.equal(result.action,"task_created");
  store.appendAssistantMessage({id:"analysis",projectId:cmd.projectId!,inputText:"查看模型列表",scopeLabel:"P05",result});
  await new Promise(resolve => setImmediate(resolve));
  const task = store.listTasksWithResults()[0];
  assert.equal(task.status,"failed");
  assert.equal(task.latestResult?.delivery?.status,"partial");
  assert.equal(store.getArtifact(task.latestResult!.delivery!.artifactId!)?.runId, result.runId);
  const next = await router.handleCommand({...cmd,text:"基于此结果开发",idempotencyKey:"reuse",referenceRunId:result.runId!});
  assert.equal(next.action,"direct_reply");
  assert.equal(calls.length,1);
});

test("无最终回答的分析执行不能标为完成", async t => {
  const {rt,cmd,store,router} = fixture(t);
  const adapter = rt.registry.get("agy-acp")!;
  const start = adapter.startRun.bind(adapter);
  adapter.startRun = async req => ({...await start(req),done:Promise.resolve({stopReason:"completed",summary:" "})});
  await router.handleCommand({...cmd,text:"查看模型列表",executorId:"agy-acp"});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.listTasksWithResults()[0]?.latestResult?.delivery?.status,"unverified");
});

test("模型目录区分缺少凭证、空响应和接口错误，不泄露返回正文", async t => {
  const adapter = new DirectLlmAdapter({apiKey:""});
  assert.equal((await adapter.fetchModels()).failure,"未配置 API Key");
  adapter.updateConfig({apiKey:"fixture"});
  const fetch = t.mock.method(globalThis,"fetch",async () => Response.json({data:[]}));
  assert.match((await adapter.fetchModels()).failure!, /有效模型/);
  fetch.mock.mockImplementation(async () => new Response("private",{status:403}));
  assert.equal((await adapter.fetchModels()).failure,"HTTP 403");
  fetch.mock.mockImplementation(async () => Response.json({data:[{id:"next"}]}));
  const success = await adapter.fetchModels();
  assert.equal(success.failure,undefined);
  assert.deepEqual(success.models.map(m=>m.id),["next"]);
});

test("取消预览幂等，取消后同一请求不可再派发", async t => {
  const {router,seed,cmd,calls} = fixture(t);
  await seed();
  const contextSelection = await selection(router,cmd);
  assert.equal(router.cancelPreview(cmd.idempotencyKey),true);
  assert.equal(router.cancelPreview(cmd.idempotencyKey),true);
  await assert.rejects(router.handleCommand({...cmd,contextSelection}),/已取消/);
  assert.equal(calls.length,0);
});

test("工具边界前的候选正文只有核验后可复用，拒绝后不能用进度替代结论",async t => {
  for (const rejected of [false,true]) {
    const {rt,cmd,store,router} = fixture(t,async req => {
      if (rejected) { const pending = req.onPermissionRequest({
        externalRequestId:"reject",toolName:"run_command",toolSummary:"ls > output",
        toolArgs:{command:"ls > output"},options:[{kind:"reject_once",optionId:"deny",name:"拒绝"}],
      });
      rt.resolveApproval(store.listApprovals(req.taskId)[0].id,{runId:req.runId,decision:"reject_once"});
      await pending;
      }
    });
    const adapter = rt.registry.get("agy-acp")!;
    const start = adapter.startRun.bind(adapter);
    adapter.startRun = async req => ({...await start(req),done:Promise.resolve({
      stopReason:"completed",summary:"",reviewCandidate:"目录为兜底配置",upstreamReason:"end_turn"
    })});
    let reviews=0;
    rt.reviewAnswer = async (_goal,answer) => {reviews++;return {complete:true,answer}};
    await router.handleCommand({...cmd,text:"查看模型列表",executorId:"agy-acp"});
    await new Promise(resolve => setImmediate(resolve));
    const latest = store.listTasksWithResults()[0].latestResult!;
    assert.equal(latest.delivery?.status,rejected?"blocked":"complete");
    assert.equal(reviews,rejected?0:1);
  }
});

test("核验只使用完整原目标和约束，排除自动截断的标题与重复目标", async t => {
  const {rt,router,cmd,store} = fixture(t);
  const text = "请派一个子代理只读分析以下题面，目录中只有 ALPHA，默认值为 BETA。不要扩大范围，判断两者是否匹配。";
  let goal = "";
  rt.reviewAnswer = async (question,answer) => {
    goal=question;
    return {complete:true,answer};
  };
  await router.handleCommand({...cmd,text,constraints:["只依据题面"]});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(store.listTasksWithResults()[0].latestResult?.delivery?.status,"complete");
  assert.deepEqual(JSON.parse(goal),{goal:text,constraints:["只依据题面"]});
});
