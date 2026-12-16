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
  t.after(() => store.close());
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
  return {store, rt, calls, router, register, project, create};
}

test("R1: queued strict instruction must not inherit full_auto", async t => {
  const {calls,router,project,create} = fixture(t,true);
  const {task} = await create(project.id,true);
  const reply = await router.handleCommand({projectId:project.id,taskId:task.id,text:"补充单元测试",
    approvalPolicy:"strict", idempotencyKey:"q"});
  assert.equal(reply.queued,true);
  calls[0].finish();
  for (let i=0; i<100 && calls.length<2; i++) await wait(10);
  assert.equal(calls.length,2);
  assert.equal(calls[1].req.approvalPolicy,"strict");
});

test("R2: removal and re-registration preserve live directory ownership", async t => {
  const {store,rt,calls,project,register,create} = fixture(t);
  const {task} = await create(project.id);
  const child = spawn("sleep",["20"],{detached:true,stdio:"ignore"});
  await once(child,"spawn");
  t.after(() => child.kill());
  const {run} = store.startRun(task.id,{executorId:"agy-acp"});
  store.updateRunRuntimeInfo(run.id,{pid:child.pid});
  rt.recoverOnBoot();
  assert.equal(rt.getTaskRecoveryInfo(task.id).kind,"stop_unconfirmed");
  await assert.rejects(create(project.id,true),/目录写互斥冲突/);
  if (!store.deleteProject(project.id)) return;
  const b = register("B");
  try { await create(b.id,true); } catch (err) { assert.match(err.message,/目录写互斥冲突/); }
  assert.equal(rt.getTaskRecoveryInfo(task.id).kind,"stop_unconfirmed");
  assert.equal(calls.filter(c=>c.req.permLevel==="worktree_write" && c.req.cwd===b.rootPath).length,0);
});

test("R3: concurrent assistant resume with identical key dispatches once", async t => {
  const {store,rt,calls,router,project,create} = fixture(t);
  const {task} = await create(project.id);
  const {run} = store.startRun(task.id,{executorId:"agy-acp"});
  store.updateRunRuntimeInfo(run.id,{pid:999991});
  rt.recoverOnBoot(()=>false);
  const send = () => router.handleCommand({taskId:task.id,projectId:project.id,text:"继续",idempotencyKey:"same"});
  const results = await Promise.allSettled([send(),send()]);
  t.diagnostic(results.map(x=>x.reason?.message ?? x.status).join(" / "));
  assert.equal(calls.length,1);
  assert.ok(results.every(x=>x.status==="fulfilled"));
});

test("R4: stale project ID does not become a global resume", async t => {
  const {store,rt,calls,router,project,create} = fixture(t);
  const {task} = await create(project.id);
  const {run} = store.startRun(task.id,{executorId:"agy-acp"});
  store.updateRunRuntimeInfo(run.id,{pid:999991});
  rt.recoverOnBoot(()=>false);
  const result = await router.handleCommand({projectId:"prj_removed", text:"继续",idempotencyKey:"stale"});
  t.diagnostic(result.action);
  assert.equal(calls.length,0);
});

test("R5: overlapping same-key handoffs share startup failure", async t => {
  const gate = Promise.withResolvers();
  const {calls,project,create,rt} = fixture(t,false,async () => {
    await gate.promise;
    throw new Error("fixture start failed");
  });
  const {task} = await create(project.id);
  const send = () => rt.handoffOrResumeTask(task.id,{executorId:"agy-acp",idempotencyKey:"same"});
  const results = Promise.allSettled([send(),send()]);
  gate.resolve();
  const responses = await results;
  t.diagnostic(responses.map(x=>x.reason?.message ?? x.status).join(" / "));
  assert.equal(calls.length,1);
  assert.ok(responses.every(x => x.reason?.message === "fixture start failed"));
});
