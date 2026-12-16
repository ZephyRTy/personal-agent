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

// Simulate the request built by GlobalAssistantView on candidate selection.
// No Electron clicks. The first assessment is made by a scripted semantic router.
for (const [action,text] of [
  ["pause","让刚才那个旧单子歇一会儿"],
  ["cancel","帮我把刚才那个旧单子作废掉"],
  ["resume","请接着推进刚才那个任务"]
]) {
  test("C1: candidate selection preserves semantic "+action,async t=>{
    const {store,project,rt,create,calls} = fixture(t,true);
    const {task} = await create(project.id,true);
    if (action==="resume") {
      await rt.appendInstruction(task.id,{text:"QUEUE_MARKER",mode:"queue",permLevelOverride:"read_only",approvalPolicy:"strict"});
      await rt.pauseTask(task.id);
      const preview = rt.previewHandoffBrief(task.id);
      assert.deepEqual([preview.effectivePermLevel,preview.approvalPolicy],["worktree_write","strict"]);
    }
    const router = new CommandRouter(rt,undefined,{
      async decide(){return {intent:"control_task",control:action,targetTaskId:"tsk_deleted",providerLabel:"fixture"}},
      async close(){}
    });
    const first = await router.handleCommand({text,idempotencyKey:"original",projectId:project.id});
    assert.equal(first.action,"disambiguation_required");
    assert.equal(first.kind,"control");
    const c = first.candidates[0];
    assert.equal(c.taskId,task.id);
    const result = await router.handleCommand({text,idempotencyKey:"selection",source:"assistant",scopeLabel:project.name,projectId:c.projectId,taskId:c.taskId});
    const status = store.getTask(task.id).status;
    const pending = rt.getQueuedSupplements(task.id).length;
    t.diagnostic(JSON.stringify({action,status,pending,receipt:result.action,starts:calls.length}));
    if (action==="resume") {
      const req = calls.at(-1).req;
      const actual = [req.permLevel,req.approvalPolicy,req.prompt.includes("QUEUE_MARKER")];
      t.diagnostic(JSON.stringify({actual}));
      assert.deepEqual(actual,["worktree_write","strict",true]);
    }
    assert.deepEqual([result.action,status,pending],["control_executed",
      {pause:"paused",cancel:"cancelled",resume:"running"}[action],0]);
  });
}

test("C2: task creation rejects same key with altered constraints",async t=>{
  const {project,router,calls} = fixture(t,true);
  const send = constraints=>router.handleCommand({text:"更新说明",forceNewTask:true,
    executorId:"agy-acp",idempotencyKey:"same",projectId:project.id,constraints});
  const a = await send(["保留标题"]);
  assert.equal(a.action,"task_created");
  assert.equal((await send(["保留标题"])).deduplicated,true);
  const [b] = await Promise.allSettled([send(["保留标题","保留原有示例"])]);
  t.diagnostic(JSON.stringify({status:b.status,duplicate:b.value?.deduplicated,stored:b.value?.task?.constraints,starts:calls.length}));
  assert.equal(b.status,"rejected");
});

test("C3: SQLite reopen, queued restrictions, new policy and retry",async t=>{
  const {task,calls,rt,reopen,send} = await queued(t,{approvalPolicy:"full_auto"});
  await send("检查日志",{permLevel:"read_only"});
  await rt.changeTaskApprovalPolicy(task.id,"strict","pause_and_apply");
  const next = reopen();
  const preview = next.previewHandoffBrief(task.id);
  const dispatch = ()=>next.handoffOrResumeTask(task.id,{idempotencyKey:"retry",permLevelOverride:"worktree_write"});
  const [a,b] = await Promise.all([dispatch(),dispatch()]);
  assert.equal(a.id,b.id);
  assert.equal(calls.length,2);
  assert.deepEqual([preview.approvalPolicy,preview.effectivePermLevel],["strict","worktree_write"]);
  assert.deepEqual([calls[1].req.approvalPolicy,calls[1].req.permLevel],["strict","worktree_write"]);
  assert.equal(next.getQueuedSupplements(task.id).length,0);
});

test("C1 control: rule-recognized pause survives selection",async t=>{
  const {router,project,create,store} = fixture(t,true);
  const a = await create(project.id,true);
  const b = await create(project.id,true);
  const input = {text:"暂停",projectId:project.id};
  const choice = await router.handleCommand({...input,idempotencyKey:"initial"});
  assert.equal(choice.action,"disambiguation_required");
  const selected = await router.handleCommand({...input,idempotencyKey:"selected",taskId:a.task.id});
  assert.equal(selected.action,"control_executed");
  assert.equal(store.getTask(a.task.id).status,"paused");
  assert.equal(store.getTask(b.task.id).status,"running");
});
