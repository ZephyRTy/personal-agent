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
  const adapter = {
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
  };
  registry.register(adapter);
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
  return {adapter, registry, dataDir, store, rt, calls, router, register, project, create, reopen};
}

import {CoreDaemonServer,createHarnessCore} from "../../packages/core/src/index.ts";
import {existsSync,readFileSync} from "node:fs";
import {pickHandoffCandidates} from "../../packages/shared/src/index.ts";

function approval(req, id) {
  return req.onPermissionRequest({externalRequestId:id,toolName:"commandExecution",toolArgs:{command:"npm test"},
    toolSummary:"npm test",options:[{optionId:"yes",kind:"allow_once",name:"yes"},{optionId:"no",kind:"reject_once",name:"no"}]});
}
test("A1 revoked grant stays revoked on duplicate response",async t=>{
  const {rt,create,project,store,calls}=fixture(t);
  const {task,run}=await create(project.id,true);
  const req=calls[0].req;
  const first=approval(req,"a");
  const id=store.listApprovals(task.id)[0].id;
  const allow=()=>rt.resolveApproval(id,{runId:run.id,decision:"allow_for_task"});
  allow(); await first;
  assert.equal(rt.getTaskAllowPatterns(task.id).length,1);
  rt.revokeTaskAllowPatterns(task.id);
  assert.equal(rt.getTaskAllowPatterns(task.id).length,0);
  const duplicate=allow();
  const next=approval(req,"b");
  const pending=store.listApprovals(task.id).find(a=>a.status==="pending");
  if(pending) rt.resolveApproval(pending.id,{runId:run.id,decision:"reject_once"});
  const outcome=await next;
  t.diagnostic(JSON.stringify({duplicate:duplicate.outcome.outcome,patterns:rt.getTaskAllowPatterns(task.id).length,next:outcome.optionId}));
  assert.ok(pending);
});
test("A2 two approvals remain needs_input until both resolve",async t=>{
  const {rt,create,project,store,calls}=fixture(t);
  const {task,run}=await create(project.id,true);
  const both=["a","b"].map(id=>approval(calls[0].req,id));
  const pending=store.listApprovals(task.id);
  assert.equal(pending.length,2);
  const reject=i=>rt.resolveApproval(pending[i].id,{runId:run.id,decision:"reject_once"});
  reject(0);
  const status=store.getTask(task.id).status;
  reject(1); await Promise.all(both);
  assert.equal(status,"needs_input");
});
test("B1 ordinary resume repeated concurrently starts once",async t=>{
  const {create,rt,project,calls}=fixture(t);
  const {task}=await create(project.id,true);
  await rt.pauseTask(task.id);
  const start=()=>rt.handoffOrResumeTask(task.id,{});
  const results=await Promise.allSettled([start(),start()]);
  t.diagnostic(JSON.stringify({newRuns:calls.length-1,replies:results.map(r=>r.status)}));
  assert.equal(calls.length-1,1);
});
test("B2 paused command must not reopen cancelled task",async t=>{
  const {router,create,rt,project,store}=fixture(t);
  const {task}=await create(project.id,true);
  await rt.cancelTask(task.id);
  assert.equal(store.getTask(task.id).status,"cancelled");
  await router.handleCommand({projectId:project.id,taskId:task.id,text:"暂停",idempotencyKey:"late"}).catch(()=>{});
  assert.equal(store.getTask(task.id).status,"cancelled");
});
test("B3 failed target selection leaves original active",async t=>{
  const {create,rt,store,project}=fixture(t);
  const {task}=await create(project.id,true);
  await assert.rejects(rt.handoffOrResumeTask(task.id,{executorId:"unavailable"}));
  assert.equal(store.getTask(task.id).status,"running");
});
test("B4 a duplicate handoff with new restrictions is not reported as the same run",async t=>{
  const {create,rt,project}=fixture(t,true);
  const {task}=await create(project.id);
  const args={executorId:"agy-acp",idempotencyKey:"one"};
  await rt.handoffOrResumeTask(task.id,args);
  await assert.rejects(rt.handoffOrResumeTask(task.id,{...args,permLevelOverride:"read_only",approvalPolicy:"strict"}));
});
test("B5 fast subsequent command cannot supersede a paused queue without explicit interrupt",async t=>{
  const {create,rt,project,router,calls}=fixture(t,true);
  const {task}=await create(project.id,true);
  const send=(text,opts={})=>router.handleCommand({projectId:project.id,taskId:task.id,text,idempotencyKey:text,...opts});
  await send("Q_ORIGINAL",{permLevel:"read_only",approvalPolicy:"strict"});
  await rt.pauseTask(task.id);
  await send("Q_NEW");
  const firstStillQueued=rt.getQueuedSupplements(task.id).some(x=>x.text==="Q_ORIGINAL");
  const req=calls.at(-1).req;
  assert.ok(firstStillQueued || (req.prompt.includes("Q_ORIGINAL")&&req.permLevel==="read_only"&&req.approvalPolicy==="strict"));
});
test("D1 unbinding a project with pending work must preserve delivery visibility",async t=>{
  const {create,rt,project,store}=fixture(t,true);
  const {task}=await create(project.id);
  const path=join(task.worktreePath,"pending.txt");
  writeFileSync(path,"unaccepted");
  assert.equal(rt.inspectTaskUndelivered(task.id).hasAny,true);
  try { if(!rt.deleteProject(project.id))return; } catch {return;}
  const seen=rt.inspectTaskUndelivered(task.id).hasAny;
  t.diagnostic(JSON.stringify({seen,exists:existsSync(path),project:store.getTask(task.id).projectId}));
  assert.equal(seen,true);
});
test("D2 review must exclude execution in same directory while verification is live",async t=>{
  const {create,rt,project,calls}=fixture(t,true);
  const {task}=await create(project.id);
  const verifying=rt.verifyTaskSnapshot(task.id,{command:"sleep 0.5"});
  const result=await Promise.allSettled([rt.handoffOrResumeTask(task.id,{}),verifying]);
  t.diagnostic(JSON.stringify({results:result.map(x=>x.status),starts:calls.length}));
  assert.equal(result[1].status,"fulfilled");
  assert.equal(calls.length,0);
});
test("D3 isolated Git workspace branch change must block resumed writing",async t=>{
  const {create,rt,project,calls}=fixture(t,true);
  const {task}=await create(project.id);
  execFileSync("git",["switch","-c","other"],{cwd:task.worktreePath,stdio:"ignore"});
  await rt.handoffOrResumeTask(task.id,{}).catch(()=>{});
  assert.equal(calls.length,0);
});
test("D4 pending changes survive a stale apply",async t=>{
  const {create,rt,project}=fixture(t,true);
  const {task}=await create(project.id);
  const path=join(task.worktreePath,"fixture.txt");
  writeFileSync(path,"first");
  const snap=rt.captureTaskSnapshot(task.id).snapshot;
  writeFileSync(path,"second");
  assert.equal(rt.applyTaskSnapshot(task.id,snap.id).applied,false);
  assert.equal(readFileSync(path,"utf8"),"second");
  assert.equal(readFileSync(join(project.rootPath,"fixture.txt"),"utf8"),"initial");
});
test("E1 restart event after 200 task events remains visible",async t=>{
  const {store,create,rt,project}=fixture(t);
  const {task}=await create(project.id);
  const {run}=store.startRun(task.id,{executorId:"agy-acp"});
  store.updateRunRuntimeInfo(run.id,{pid:999999});
  for(let i=0;i<205;i++) store.appendEvent({taskId:task.id,runId:run.id,eventType:"upstream_diagnostic",payload:{i}});
  rt.recoverOnBoot(()=>false);
  assert.equal(rt.getTaskRecoveryInfo(task.id).kind,"interrupted_resumable");
});
test("E2 cooling subscriptions must not auto-select an unverified writing adapter",async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),"m2-routing-"));
  const core=createHarnessCore({dataDir,brain:null});
  t.after(()=>{core.store.close();rmSync(dataDir,{recursive:true,force:true})});
  const {store,router,registry,rt}= {...core,rt:core.runtime};
  for(const id of ["agy-acp","codex-exec"])store.setExecutorCooldown(id,new Date(Date.now()+60000).toISOString());
  const picked=[];
  for(const a of registry.list()) a.startRun=async ()=>{picked.push(a.id);throw new Error("fixture only")};
  const rootPath=join(dataDir,"plain"); mkdirSync(rootPath);
  const project=rt.registerProject({name:"test",rootPath,scopePartition:"work",defaultExecutorId:"agy-acp"});
  const candidates=pickHandoffCandidates({currentExecutorId:"agy-acp",permLevel:"worktree_write",executors:store.listExecutorConfigs()});
  await router.handleCommand({projectId:project.id,forceNewTask:true,text:"修复后端数据库问题",permLevel:"worktree_write",idempotencyKey:"new"}).catch(()=>{});
  t.diagnostic(JSON.stringify({picked,candidates:candidates.map(x=>x.executorId)}));
  assert.ok(!picked.includes("opencode-acp")&&!candidates.some(x=>x.executorId==="opencode-acp"));
});

test("A3 : explicit read-only text takes precedence over new-task inference",async t=>{
  const {rt,create,project,calls}=fixture(t,true);
  const router=new CommandRouter(rt,undefined,{async decide(){return {intent:"new_task",permLevel:"worktree_write",providerLabel:"fixture"}},async close(){}});
  const r=await router.handleCommand({idempotencyKey:"new",projectId:project.id,text:"只分析这个模块，不要改代码"});
  assert.equal(r.action,"task_created");
  t.diagnostic(JSON.stringify({stored:r.task.constraints,level:calls[0].req.permLevel}));
  assert.equal(calls[0].req.permLevel,"read_only");
});
test("A4 : explicit read-only switch takes precedence over semantic inference",async t=>{
  const {rt,project,calls}=fixture(t,true);
  const router=new CommandRouter(rt,undefined,{async decide(){return {intent:"new_task",permLevel:"worktree_write",providerLabel:"fixture"}},async close(){}});
  await router.handleCommand({idempotencyKey:"new",projectId:project.id,text:"分析模块",permLevel:"read_only"});
  assert.equal(calls[0].req.permLevel,"read_only");
});
test("B6 : same-key startup failure then retry creates an active run or explicit error",async t=>{
  let fail=true;
  const {router,project,calls}=fixture(t,true,async()=>{if(fail)throw new Error("fixture start")});
  const send=()=>router.handleCommand({projectId:project.id,text:"更新文件",idempotencyKey:"create",forceNewTask:true});
  await assert.rejects(send(),/fixture start/);
  fail=false;
  const retry=await send().catch(()=>null);
  t.diagnostic(JSON.stringify({status:retry?.task?.status,run:!!retry?.runId,attempts:calls.length}));
  if(retry)assert.ok(retry.runId || retry.task.status==="failed");
});
test("E3 : preflight cooldown after handoff retains the blocked target in evidence",async t=>{
  const {store,rt,project,create,registry,adapter}=fixture(t);
  registry.register({...adapter,id:"codex-exec"});
  store.upsertExecutorConfig({...store.getExecutorConfig("agy-acp"),executorId:"codex-exec"});
  const {task}=await create(project.id,true);
  await rt.pauseTask(task.id);
  store.setExecutorCooldown("codex-exec",new Date(Date.now()+60000).toISOString());
  await assert.rejects(rt.handoffOrResumeTask(task.id,{executorId:"codex-exec"}),/cooldown/);
  const events=store.listEventsByTask(task.id);
  const rate=events.findLast(e=>e.payload.to==="rate_limited");
  t.diagnostic(JSON.stringify({blocked:rate?.payload.executorId,latest:store.listRunsByTask(task.id)[0]?.executorId}));
  assert.equal(rate?.payload.executorId,"codex-exec");
});
test("E4 : running model and executor follow the same family on explicit switch",async t=>{
  const {store,project,router,registry,adapter,calls,rt}=fixture(t,true);
  registry.register({...adapter,id:"codex-exec",defaultModel:"gpt-fixture"});
  store.upsertExecutorConfig({...store.getExecutorConfig("agy-acp"),executorId:"codex-exec",defaultModel:"gpt-fixture"});
  rt.updateProject(project.id,{defaultModel:"gemini-fixture"});
  await router.handleCommand({text:"修复单元测试",projectId:project.id,executorId:"codex-exec",idempotencyKey:"model"});
  assert.equal(calls[0].req.modelId,"gpt-fixture");
});
test("D5 : nonempty git task cannot complete or be discarded by default",async t=>{
  const {rt,project,create}=fixture(t,true);
  const {task}=await create(project.id);
  const file=join(task.worktreePath,"kept"); writeFileSync(file,"keep");
  for(const action of ["completeTask","discardTaskChanges","deleteTask"])assert.throws(()=>rt[action](task.id));
  assert.equal(readFileSync(file,"utf8"),"keep");
});
test("D6 : persistent cancelled task never starts directly",async t=>{
  const {rt,project,create,calls}=fixture(t);
  const {task}=await create(project.id,true);
  await rt.cancelTask(task.id);
  await assert.rejects(rt.handoffOrResumeTask(task.id,{}));
  assert.equal(calls.length,1);
});

test("A5 approval matrix: 4 task policies x 4 queue policies x 2 permission modes",async t=>{
  const {rt,create,calls,store,project}=fixture(t,true);
  const {task}=await create(project.id);
  const levels=["strict","on_request","auto_workspace","full_auto"];
  for(const base of levels) for(const queued of levels) for(const permission of ["worktree_write","read_only"]){
    rt.updateTaskApprovalPolicy(task.id,base);
    store.enqueueSupplement({taskId:task.id,text:"MATRIX_ITEM",approvalPolicy:queued,permLevelOverride:permission});
    const preview=rt.previewHandoffBrief(task.id);
    await rt.handoffOrResumeTask(task.id,{});
    const actual=calls.at(-1).req;
    const expected=[permission,levels[Math.min(levels.indexOf(base),levels.indexOf(queued))]];
    assert.deepEqual([preview.effectivePermLevel,preview.approvalPolicy],expected);
    assert.deepEqual([actual.permLevel,actual.approvalPolicy],expected);
    assert.ok(actual.prompt.includes("MATRIX_ITEM"));
    await rt.pauseTask(task.id);
  }
  assert.equal(calls.length,32);
});
test("E5 disabled assistant must not receive explicit direct requests",async t=>{
  const {rt,store,project,adapter,registry}=fixture(t);
  const mock={...adapter,id:"direct-llm",isConfigured:()=>true};
  let starts=0;
  mock.startRun=async ()=>{ starts++;return {done:Promise.resolve({summary:"test"})}; };
  registry.register(mock);
  store.upsertExecutorConfig({...store.getExecutorConfig("agy-acp"),executorId:mock.id,enabled:false});
  const router=new CommandRouter(rt,mock);
  await router.handleCommand({idempotencyKey:"direct",projectId:project.id,text:"整理周报",executorId:mock.id}).catch(()=>{});
  assert.equal(starts,0);
});
test("B7 cancelled then paused task does not regain writable execution",async t=>{
  const {rt,router,create,calls,project}=fixture(t);
  const {task}=await create(project.id,true);
  await rt.cancelTask(task.id);
  for(const text of ["暂停","继续"]){
    await router.handleCommand({projectId:project.id,taskId:task.id,text,idempotencyKey:text}).catch(()=>{});
  }
  assert.equal(calls.length,1);
});
test("B8 repeated resume with different keys while already running does not implicitly cancel",async t=>{
  const {rt,router,create,calls,project}=fixture(t);
  const {task}=await create(project.id,true);
  await rt.pauseTask(task.id);
  for(const idempotencyKey of ["click1","click2"]){
    await router.handleCommand({projectId:project.id,taskId:task.id,text:"继续",idempotencyKey}).catch(()=>{});
  }
  assert.equal(calls.length,2);
});
test("D7 verify with in-flight file change stays unverified",async t=>{
  // Keep checkout and same-length edit in one wall-clock second.
  await wait(1020-Date.now()%1000);
  const {create,rt,project}=fixture(t,true);
  const {task}=await create(project.id);
  const verification=rt.verifyTaskSnapshot(task.id,{command:"sleep 1.1"});
  writeFileSync(join(task.worktreePath,"fixture.txt"),"changed");
  const result=await verification;
  t.diagnostic(JSON.stringify({status:result.verificationStatus,detected:result.changedDuringVerify,content:readFileSync(join(task.worktreePath,"fixture.txt"),"utf8"),visible:rt.captureTaskSnapshot(task.id).snapshot.changedFiles}));
  assert.equal(result.changedDuringVerify,true);
  assert.equal(result.verificationStatus,"unverified");
});
test("D8 same-size post-review edit must survive apply in isolated Git fixture",async t=>{
  // Keep checkout and same-length edit in one wall-clock second.
  await wait(1020-Date.now()%1000);
  const {create,rt,project}=fixture(t,true);
  const {task}=await create(project.id);
  writeFileSync(join(task.worktreePath,"other.txt"),"reviewed");
  const snap=rt.captureTaskSnapshot(task.id).snapshot;
  const path=join(task.worktreePath,"fixture.txt");
  writeFileSync(path,"changed");
  assert.equal(readFileSync(path,"utf8"),"changed");
  await wait(1100);
  const res=rt.applyTaskSnapshot(task.id,snap.id);
  t.diagnostic(JSON.stringify({applied:res.applied,reason:res.reason,retained:existsSync(path),target:readFileSync(join(project.rootPath,"fixture.txt"),"utf8")}));
  assert.equal(res.applied,false);
  assert.equal(readFileSync(path,"utf8"),"changed");
});
test("D9 same-size post-review edit must survive merge in isolated Git fixture",async t=>{
  await wait(1020-Date.now()%1000);
  const {create,rt,project}=fixture(t,true);
  const git=(...args)=>execFileSync("git",args,{cwd:project.rootPath,stdio:"ignore"});
  git("config","user.name","M2 Fixture");git("config","user.email","m2@local");
  const {task}=await create(project.id);
  writeFileSync(join(task.worktreePath,"other.txt"),"reviewed");
  const snap=rt.captureTaskSnapshot(task.id).snapshot;
  const path=join(task.worktreePath,"fixture.txt");
  writeFileSync(path,"changed");
  await wait(1100);
  const res=rt.mergeTaskSnapshot(task.id,snap.id);
  t.diagnostic(JSON.stringify({merged:res.merged,reason:res.reason,retained:existsSync(path),target:readFileSync(join(project.rootPath,"fixture.txt"),"utf8")}));
  assert.equal(res.merged,false);
  assert.equal(readFileSync(path,"utf8"),"changed");
  assert.equal(existsSync(join(project.rootPath,"other.txt")),false);
});
test("D10 registration as plain folder must not silently write into newly initialized Git root",async t=>{
  const {create,project,calls}=fixture(t);
  const git=(...args)=>execFileSync("git",args,{cwd:project.rootPath,stdio:"ignore"});
  git("init","-b","main");
  git("-c","user.name=fixture","-c","user.email=test@local","commit","--allow-empty","-m","test");
  const result=await Promise.allSettled([create(project.id,true)]);
  if(result[0].status==="fulfilled")assert.notEqual(calls[0].req.cwd,project.rootPath);
});
