import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexMessageSchema, type CodexMessage } from "@personal-agent/shared";
import { mergeCodexMessages } from "../../../apps/desktop/src/lib/codex-messages.ts";
import { codexMessages } from "../src/executors/codex-messages.ts";
import { CodexExecAdapter, CommandRouter, ExecutorRegistry, HarnessStore, TaskRuntimeEngine } from "../src/index.ts";

test("Codex item identity survives interleaving, anonymous boundaries and a delta-only answer", () => {
  let live: CodexMessage[] = [];
  const messages = codexMessages(event => {
    live = mergeCodexMessages(live, [event.codexMessage!]);
  });
  messages.start("a", "commentary");
  messages.delta("a", "第一");
  const stale = live;
  messages.finish("b", "commentary", "相同");
  messages.finish("a", "commentary", "更正");
  messages.finish("a", "commentary", "更正");
  messages.finish("c", "commentary", "相同");
  assert.equal(messages.summary(), "");
  messages.delta(undefined, "匿名");
  messages.boundary();
  messages.delta(undefined, "继续");
  messages.start("answer", "final_answer");
  messages.delta("answer", "最终");
  messages.delta("answer", "答复");
  assert.equal(messages.summary(), "最终答复");
  assert.deepEqual(mergeCodexMessages(live, stale).map(m => m.text),
    ["更正", "相同", "相同", "匿名", "继续", "最终答复"]);
});

test("Codex preserves anonymous commentary and completion-only answers separately", () => {
  let live: CodexMessage[] = [];
  const messages = codexMessages(event => {
    live = mergeCodexMessages(live, [event.codexMessage!]);
  });
  for (const text of ["核对记录", "整理结果"]) {
    messages.delta(undefined, text);
    messages.finish(undefined, "commentary", text);
  }
  assert.equal(messages.summary(), "");
  messages.finish("final", "final_answer", "完整回答");
  messages.finish("final", "final_answer", "完整回答");
  assert.equal(messages.summary(), "完整回答");
  assert.deepEqual(live.map(m => m.text), ["核对记录", "整理结果", "完整回答"]);
});

test("Codex dialogue matches live, refreshed and persisted task detail beyond the event window", async t => {
  const dir = mkdtempSync(join(tmpdir(), "codex-dialogue-"));
  const oldPath = process.env.PATH;
  process.env.PATH = dir + ":" + oldPath;
  const db = join(dir, "test.db");
  const store = new HarnessStore(db);
  const registry = new ExecutorRegistry();
  registry.register(new CodexExecAdapter());
  const runtime = new TaskRuntimeEngine({ dataDir: dir, store, registry });
  t.after(async () => {
    process.env.PATH = oldPath;
    await runtime.shutdownAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const first = "检查 `src`。\n\n- a\n- b";
  const second = "不切分。".repeat(600);
  const final = "完成\n\n```ts\nconst x = 1;\n```";
  writeFileSync(join(dir, "codex"), `#!/usr/bin/env node
const send = msg => console.log(JSON.stringify(msg));
const notify = (method, params) => send({method, params:{threadId:"thread",turnId:"turn",...params}});
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id, method} = JSON.parse(line);
  if (method === "initialize") return send({id,result:{}});
  if (method === "thread/start") return send({id,result:{thread:{id:"thread"}}});
  if (method !== "turn/start") return;
  send({id,result:{turn:{id:"turn"}}});
  const first = ${JSON.stringify(first)};
  for (const delta of [first.slice(0,4),first.slice(4)]) notify("item/agentMessage/delta",{itemId:"p",delta});
  const item = {type:"agentMessage",id:"p",phase:"commentary",text:first};
  notify("item/completed",{item});
  notify("item/completed",{item:{type:"reasoning",text:"private"}});
  notify("item/completed",{item:{type:"commandExecution",aggregatedOutput:"log"}});
  notify("item/completed",{item:{...item,id:"q",text:${JSON.stringify(second)}}});
  notify("item/agentMessage/delta",{itemId:"f",delta:"完成"});
  const answer = {...item,id:"f",phase:"final_answer",text:${JSON.stringify(final)}};
  notify("item/completed",{item:answer});
  notify("turn/completed",{turn:{id:"turn",status:"completed",items:[item,answer]}});
});`, { mode: 0o755 });

  let live: CodexMessage[] = [];
  const refreshed: string[][] = [];
  runtime.onStreamDelta(ev => {
    if (ev.channel !== "text") return;
    live = mergeCodexMessages(live, [CodexMessageSchema.parse(ev.data.codexMessage)]);
    refreshed.push(runtime.dialogueRuns(ev.taskId)[0].codexMessages!.map(m => m.text));
  });
  const project = runtime.registerProject({
    name: "test", rootPath: dir, scopePartition: "work", defaultExecutorId: "codex-exec", defaultPermLevel: "read_only",
  });
  const router = new CommandRouter(runtime);
  const result = await router.handleCommand({
    idempotencyKey: "dialogue", text: "让codex分析当前项目的结构", projectId: project.id,
  });
  assert.equal(result.action, "task_created");
  const taskId = result.task.id;
  for (let i = 0; i < 150 && !store.getRun(result.runId!)?.endedAt; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(store.getRun(result.runId!)?.endedAt);
  const expected = [first, second, final];
  assert.deepEqual(live.map(m => m.text), expected);
  assert.deepEqual(refreshed[0], [first.slice(0, 4)]);
  assert.deepEqual(refreshed.at(-1), expected);
  assert.equal(store.getRun(result.runId!)?.resultSummary, final);
  for (let i = 0; i < 205; i++) store.appendEvent({ taskId, eventType: "run_progress", payload: {text:"工具执行"} });
  const reopened = new HarnessStore(db);
  try {
    const reader = new TaskRuntimeEngine({ dataDir: dir, store: reopened, registry });
    assert.deepEqual(reader.dialogueRuns(taskId)[0].codexMessages, live);
    assert.equal(reopened.listRunsByTask(taskId)[0].codexMessages, undefined);
    const next = reopened.startRun(taskId, {executorId: "codex-exec"});
    const history = reader.dialogueRuns(taskId);
    assert.equal(history.find(r => r.id === next.run.id)?.codexMessages, undefined);
    assert.deepEqual(history.find(r => r.id === result.runId)?.codexMessages, live);
  } finally {
    reopened.close();
  }
});
