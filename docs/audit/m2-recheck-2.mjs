// Run from repository root with Node 24+. Tests assert the required behavior.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { HarnessStore, TaskRuntimeEngine, ExecutorRegistry, CommandRouter } from "../../packages/core/src/index.ts";

function fixture(t, git = false, beforeStart) {
  const dataDir = mkdtempSync(join(tmpdir(), "m2-recheck-"));
  const rootPath = join(dataDir, "project");
  mkdirSync(rootPath);
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  if (git) {
    const run = (...args) => execFileSync("git", args, { cwd: rootPath, stdio: "ignore" });
    run("init", "-b", "main");
    writeFileSync(join(rootPath, "fixture.txt"), "initial");
    run("add", "fixture.txt");
    run("-c", "user.name=review", "-c", "user.email=review@local", "commit", "-m", "init");
  }
  const store = new HarnessStore(join(dataDir, "harness.db"));
  let current = store;
  t.after(() => current.close());
  const registry = new ExecutorRegistry();
  const calls = [];
  registry.register({
    id: "agy-acp", displayName: "mock", defaultModel: "mock",
    capabilities: { worktreeWrite: true, approvalGate: true, sessionResume: false },
    async startRun(req) {
      const {promise: done, resolve} = Promise.withResolvers();
      const evidence = {confirmed: true, method: "already_exited", confirmedAt: new Date().toISOString()};
      calls.push({req, finish: () => resolve({stopReason:"completed", summary:"ok", stopEvidence:evidence})});
      await beforeStart?.();
      return {done, requestCancel() { resolve({stopReason:"cancelled",stopEvidence:evidence}); },
        async confirmStop() { return evidence; }};
    }
  });
  const rt = new TaskRuntimeEngine({dataDir, store, registry});
  const router = new CommandRouter(rt);
  const register = name => rt.registerProject({name, rootPath, defaultExecutorId:"agy-acp", scopePartition:"work"});
  const project = register("A");
  const create = (id, autoStart = false) => rt.createAndStartTask({projectId:id, title:"test", goal:"test",
    permLevel:"worktree_write", approvalPolicy:git ? "full_auto" : "strict", autoStart});
  function reopen() {
    current.close();
    current = new HarnessStore(join(dataDir,"harness.db"));
    const next = new TaskRuntimeEngine({store:current,dataDir,registry});
    next.recoverOnBoot();
    return next;
  }
  return {store, rt, calls, router, register, project, create, reopen};
}
async function queued(t, options) {
  const f = fixture(t,true);
  const {task} = await f.create(f.project.id,true);
  const send = (text,opts) => f.router.handleCommand({
    taskId:task.id,projectId:f.project.id,text,idempotencyKey:text,...opts
  });
  const result = await send("分析本轮变更",options);
  assert.equal(result.queued,true);
  return {...f,task,send};
}

test("S1: a later strict policy must not be reverted by earlier queued full_auto",async t=>{
  const {rt,task,calls,store} = await queued(t,{approvalPolicy:"full_auto"});
  const changed = await rt.changeTaskApprovalPolicy(task.id,"strict","pause_and_apply");
  assert.equal(changed.appliesToNextRun,true);
  assert.equal(store.getTask(task.id).approvalPolicy,"strict");
  const preview = rt.previewHandoffBrief(task.id);
  await rt.handoffOrResumeTask(task.id,{});
  assert.equal(calls.length,2);
  t.diagnostic(JSON.stringify({preview:preview.approvalPolicy,actual:calls[1].req.approvalPolicy,
    saved:store.getTask(task.id).approvalPolicy}));
  assert.equal(calls[1].req.approvalPolicy,"strict");
});

test("S2: queued read-only instruction is preserved when resume supplies task write ceiling",async t=>{
  const {rt,task,calls,send} = await queued(t,{permLevel:"read_only"});
  await rt.pauseTask(task.id);
  await send("继续",{permLevel:"worktree_write"});
  assert.equal(calls.length,2);
  assert.match(calls[1].req.prompt,/分析本轮变更/);
  assert.equal(calls[1].req.permLevel,"read_only");
});

test("S3: handoff preview agrees with queued restrictions",async t=>{
  const {rt,task,calls} = await queued(t,{approvalPolicy:"strict",permLevel:"read_only"});
  await rt.pauseTask(task.id);
  const preview = rt.previewHandoffBrief(task.id);
  await rt.handoffOrResumeTask(task.id,{});
  const actual = calls[1].req;
  assert.deepEqual([actual.permLevel,actual.approvalPolicy],["read_only","strict"]);
  assert.deepEqual([preview.effectivePermLevel,preview.approvalPolicy],[actual.permLevel,actual.approvalPolicy]);
});

test("S4: command key reused for another target must not return the first task's receipt",async t=>{
  const {router,project,create,store} = fixture(t,true);
  const a = await create(project.id,true);
  const b = await create(project.id,true);
  const send = taskId=>router.handleCommand({taskId,projectId:project.id,text:"暂停",idempotencyKey:"same"});
  const first = await send(a.task.id);
  assert.equal(first.taskId,a.task.id);
  const replay = await send(a.task.id);
  assert.equal(replay.deduplicated,true);
  const second = await Promise.allSettled([send(b.task.id)]);
  const reply = second[0].value;
  t.diagnostic(JSON.stringify({receiptForA:reply?.taskId===a.task.id,statusB:store.getTask(b.task.id).status}));
  assert.ok(!reply || reply.action!=="control_executed" || reply.taskId===b.task.id);
});

for (const stale of [false,true]) {
  test(stale ? "S5: missing semantic target cannot resume a different task" : "S2b: semantic resume cannot widen a queued read-only instruction", async t=>{
    const {rt,task,calls,project} = await queued(t,stale ? {} : {permLevel:"read_only"});
    await rt.pauseTask(task.id);
    let consulted = false;
    const router = new CommandRouter(rt,undefined,{
      async decide() {
        consulted = true;
        return {intent:"control_task",control:"resume",targetTaskId:stale?"tsk_missing":task.id,
          permLevel:"worktree_write",providerLabel:"fixture"};
      },
      async close(){}
    });
    const result = await router.handleCommand({idempotencyKey:"resume",projectId:project.id,text:"请接着推进刚才那个任务"});
    assert.equal(consulted,true);
    t.diagnostic(JSON.stringify({action:result.action,started:calls.length-1,level:calls[1]?.req.permLevel}));
    if (stale) assert.equal(calls.length,1);
    else {
      assert.equal(calls.length,2);
      assert.match(calls[1].req.prompt,/分析本轮变更/);
      assert.equal(calls[1].req.permLevel,"read_only");
    }
  });
}

test("Control: mixed queue restrictions survive SQLite close and reopen",async t=>{
  const {rt,task,calls,send,reopen} = await queued(t,{approvalPolicy:"strict"});
  await send("阅读日志",{permLevel:"read_only",approvalPolicy:"on_request"});
  await rt.pauseTask(task.id);
  const next = reopen();
  await next.handoffOrResumeTask(task.id,{});
  assert.equal(calls.length,2);
  assert.deepEqual([calls[1].req.permLevel,calls[1].req.approvalPolicy],["read_only","strict"]);
  assert.equal(next.getQueuedSupplements(task.id).length,0);
});
