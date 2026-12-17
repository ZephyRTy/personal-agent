import {fileURLToPath} from 'node:url';
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  existsSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import * as direct from "../src/runtime/direct.ts";
import {
  CommandRouter,
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
} from "../src/index.ts";
import { AgyAcpAdapter } from "../src/executors/agy-acp.ts";
import {preview,confirmBase} from "../src/worktree/baseline.ts";
import {deliveryChannel} from "../src/runtime/delivery-channel.ts";
import {codexMeter,beginCall,metering,costReport,setBudget,taskUsage} from "../src/runtime/cost.ts";
function fixture(t: test.TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "direct-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "root");
  mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const page = join(root, "page");
  git("init", "-q", "-b", "main");
  writeFileSync(page, "base");
  git("add", ".");
  git(
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=T",
    "commit",
    "-qm",
    "base",
  );
  writeFileSync(page, "staged");
  git("add", ".");
  writeFileSync(page, "user");
  writeFileSync(join(root, "note"), "existing");
  return { root, page, git, temp, file: join(temp, "state.json") };
}
const change = (content: string, path = "page") =>
  JSON.stringify({ summary: "ok", files: [{ path, content }] });
test("direct: multiple edits, restart, preserve staged/unstaged/untracked", (t) => {
  const { root, page, git, file } = fixture(t);
  const base = direct.identity(root);
  direct.baseline(file, base);
  direct.deliver(file, change("one"));
  direct.baseline(file, base);
  direct.deliver(file, change("two"));
  direct.deliver(file, change("new", "new.txt"));
  direct.deliver(file, change("modified", "note"));
  assert.equal(readFileSync(page, "utf8"), "two");
  direct.undo(file);
  assert.equal(readFileSync(page, "utf8"), "user");
  assert.equal(readFileSync(join(root, "note"), "utf8"), "existing");
  assert.equal(existsSync(join(root, "new.txt")), false);
  assert.equal(git("show", ":page"), "staged");
  assert.deepEqual(direct.identity(root), base);
});
test("direct: branch, index, links, late edits and interrupted recovery fail closed", (t) => {
  const { root, page, git, file } = fixture(t);
  symlinkSync(page, join(root, "alias"));
  direct.baseline(file, direct.identity(root));
  for (const path of ["alias", "../x", ".git/config", "/tmp/x"])
    assert.throws(() => direct.deliver(file, change("bad", path)));
  direct.deliver(file, change("agent"));
  git("switch", "-qc", "other");
  assert.throws(() => direct.undo(file));
  git("switch", "-q", "main");
  writeFileSync(page, "human");
  assert.throws(() => direct.deliver(file, change("agent2")));
  assert.throws(() => direct.undo(file));
  assert.equal(readFileSync(page, "utf8"), "human");
  git("add", "page");
  assert.throws(() => direct.deliver(file, change("new", "new.txt")));
});
test("direct: authorization, queue, pinning, undo conflict and archive", async (t) => {
  const { root, page, temp } = fixture(t);
  const registry = new ExecutorRegistry();
  const mock = new AgyAcpAdapter();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wire:unknown[]=[];
  let calls = 0;
  mock.startRun = async (req) => {
    assert.equal(req.permLevel, "worktree_write");
    assert.equal(req.cwd, root);
    wire.push([req.modelId,req.reasoningEffort]);
    const n = ++calls;
    return {
      requestCancel() {},
      done: gate.then(() => ({
        stopReason: "completed" as const,
        summary: change("v" + n),
      })),
      confirmStop: async () => ({
        confirmed: true,
        method: "already_exited" as const,
        cancelSent: false,
        confirmedAt: new Date().toISOString(),
        exitCode: 0,
        exitSignal: null,
      }),
    };
  };
  registry.register(mock);
  const store = new HarnessStore(join(temp, "db"));
  t.after(() => store.close());
  const rt = new TaskRuntimeEngine({ dataDir: temp, store, registry });
  const p = rt.registerProject({
    rootPath: root,
    name: "x",
    scopePartition: "personal",
    defaultExecutorId: mock.id,
  });
  const request = {
    projectId: p.id,
    title: "x",
    goal: "edit",
    deliveryMode: "direct" as const,
  };
  await assert.rejects(rt.createAndStartTask(request), /授权/);
  rt.updateProject(p.id, {
    directAuthorized: true,
    defaultDeliveryMode: "direct",
  });
  const cfg=store.getExecutorConfig(mock.id)!;
  store.upsertExecutorConfig({...cfg,defaultModel:"model-a",config:{defaultEffort:"high"}});
  const first = await rt.createAndStartTask(request);
  rt.shadow.consult = async () => ({action:"继续观察", reason:"本地夹具"});
  const defaults = { shadow: true, kernel: true };
  const second = await rt.createAndStartTask({ ...request, runOptions: defaults });
  defaults.shadow = defaults.kernel = false;
  assert.equal(rt.progress(second.task).kernel, true);
  assert.equal(rt.progress(second.task).shadow?.calls, 0);
  assert.equal(rt.dashboardTasks().find(t => t.id === second.task.id)?.progress.shadow?.calls, 0);
  assert.equal(rt.progress(first.task).kernel, false);
  assert.equal(rt.progress(first.task).shadow, undefined);
  assert.equal(second.task.status, "queued");
  assert.equal(calls, 1);
  store.upsertExecutorConfig({...cfg,defaultModel:"model-b",config:{defaultEffort:"medium"}});
  rt.updateProject(p.id, { defaultDeliveryMode: "isolated" });
  release();
  for (
    let i = 0;
    i < 60 && store.getTask(second.task.id)?.status !== "ready_for_review";
    i++
  )
    await wait(50);
  assert.deepEqual(wire,[["model-a","high"],["model-a","high"]]);
  const id=second.task.id;
  assert.equal(rt.progress(store.getTask(id)!).kernel, true);
  assert.equal(rt.progress(store.getTask(id)!).shadow?.calls, 0);
  metering.run({store,task:id,role:"主脑"},()=>{
    const finish=beginCall("brain");
    finish({totalTokens:15});finish({totalTokens:15});
  });
  setBudget(store,id,10);setBudget(store,id,12,true);
  assert.equal(costReport(store,id).notices.length,2);
  assert.equal(costReport(store,id).notices.length,0);
  assert.deepEqual(taskUsage(store).get(id),{total:15,calls:2,known:1});
  assert.throws(()=>rt.acceptTask(id,"stale"));
  const runId=store.listRunsByTask(id)[0].id;
  assert.equal(rt.acceptTask(id,runId).status,"accepted");
  assert.equal(rt.acceptTask(id,runId).status,"accepted");
  assert.equal(readFileSync(page, "utf8"), "v2");
  assert.throws(() => rt.undoDirect(first.task.id));
  rt.completeTask(second.task.id);
  assert.equal(readFileSync(page, "utf8"), "v2");
  await assert.rejects(rt.handoffOrResumeTask(id,{}),/归档/);
  const childRequest={source:"assistant" as const,forceNewTask:true,parent:id,projectId:p.id,
    contextNote:"验收第一轮",text:"修复后续问题",executorId:mock.id,idempotencyKey:"follow",deliveryMode:"direct" as const};
  const router=new CommandRouter(rt);
  const child=await router.handleCommand(childRequest);
  assert.equal(child.action,"task_created");
  const replay=await router.handleCommand(childRequest);
  assert.equal(replay.action,"task_created");
  assert.equal(replay.task.id,child.task.id);
  assert.deepEqual(store.linked(id),[child.task.id]);
  assert.equal(store.getTask(id)?.status,"archived");
  for(let i=0;i<60 && store.getTask(child.task.id)?.activeRunId;i++)await wait(50);
  assert.equal(rt.restoreTask(id).status,"accepted");
  assert.equal(store.getTask(id)?.activeRunId,null);
  assert.equal(wire.length,3);
  rt.undoDirect(child.task.id);
  assert.equal(readFileSync(page,"utf8"),"v2");
  assert.equal(store.getTask(first.task.id)?.directRoot, root);
  await rt.dispatchRun(first.task.id, { executorId: mock.id, prompt: "retry" });
  for (let i = 0; i < 40 && store.getTask(first.task.id)?.activeRunId; i++)
    await wait(50);
  assert.equal(store.getTask(first.task.id)?.status, "paused");
  assert.equal(
    store.listRunsByTask(first.task.id).find((r) => r.leaseVersion === 2)
      ?.delivery?.status,
    "blocked",
  );
  assert.equal(readFileSync(page, "utf8"), "v2");
  const interrupted = await rt.createAndStartTask({
    ...request,
    autoStart: false,
  });
  const replacement = new TaskRuntimeEngine({ dataDir: temp, store, registry });
  replacement.recoverOnBoot();
  assert.equal(store.getTask(interrupted.task.id)?.status, "paused");
  assert.equal(calls, 4); // two initial runs, one linked follow-up, one explicit retry
});
test("direct: interrupted journal blocks redelivery and undo", (t) => {
  const { root, file, page } = fixture(t);
  const journal = direct.baseline(file, direct.identity(root));
  writeFileSync(
    file,
    JSON.stringify({
      ...journal,
      pending: [{ path: "page", before: "user", after: "agent" }],
    }),
  );
  assert.throws(() => direct.deliver(file, change("bad")), /中断/);
  assert.throws(() => direct.undo(file), /中断/);
  assert.equal(readFileSync(page, "utf8"), "user");
});

for (const mode of ["direct", "isolated"] as const) {
  test(`legacy analysis upgrades on next instruction in ${mode} mode`, async t => {
    const { root, temp, page } = fixture(t);
    const store = new HarnessStore(join(temp, "db"));
    const registry = new ExecutorRegistry();
    const mock = new AgyAcpAdapter();
    registry.register(mock);
    const rt = new TaskRuntimeEngine({ dataDir: temp, store, registry });
    t.after(async () => { await rt.shutdownAll(); store.close(); });
    const project = rt.registerProject({
      rootPath: root, name: "legacy", scopePartition: "personal", defaultExecutorId: mock.id,
    });
    if (mode === "direct") rt.updateProject(project.id, { directAuthorized: true, defaultDeliveryMode: mode });
    const { task } = store.createTaskWithEvent({
      projectId: project.id, title: "分析", goal: "查看代码", permLevel: "read_only",
    });
    const old = store.startRun(task.id, {executorId: mock.id, permLevel: "read_only"}).run;
    store.updateRunRuntimeInfo(old.id, {externalSessionId:"legacy-session"});
    store.confirmRunStopped(old.id, {
      nextTaskStatus: "ready_for_review", resultSummary: "分析完成",
      stopEvidence: {confirmed:true,method:"already_exited",cancelSent:false,confirmedAt:new Date().toISOString()},
    });
    mock.startRun = async req => {
      assert.ok(!req.resumeSessionId);
      assert.equal(req.directProposal, mode === "direct");
      assert.equal(req.permLevel, "worktree_write");
      if (mode === "direct") {
        const command = 'grep -rn "已添加的本地项目" apps/ packages/ 2>/dev/null || true';
        const pending = req.onPermissionRequest({
          externalRequestId:"search", toolName:"run_command", toolSummary:command,
          toolArgs:{CommandLine:command},
          options:[{optionId:"allow",name:"允许",kind:"allow_once"},{optionId:"deny",name:"拒绝",kind:"reject_once"}],
        });
        const approval = store.listApprovals(task.id)[0];
        assert.equal(approval.status,"pending");
        rt.resolveApproval(approval.id,{runId:req.runId,decision:"allow_once"});
        assert.equal((await pending).optionId,"allow");
      }
      if (mode === "isolated") {
        assert.notEqual(req.cwd, root);
        assert.equal(req.permLevel, "worktree_write");
        writeFileSync(join(req.cwd, "page"), "updated");
      }
      return {
        requestCancel() {},
        done: Promise.resolve({stopReason:"completed" as const, summary: mode === "direct" ? change("updated") : "ok"}),
        confirmStop: async () => ({confirmed:true,method:"already_exited" as const,cancelSent:false,confirmedAt:new Date().toISOString()}),
      };
    };
    assert.equal(rt.previewHandoffBrief(task.id).effectivePermLevel, "worktree_write");
    await rt.appendInstruction(task.id, {text:"现在修改 page", mode:"queue", addAsConstraint:false});
    for (let i=0; i<60 && store.getTask(task.id)?.activeRunId; i++) await wait(50);
    const updated = store.getTask(task.id)!;
    assert.equal(updated.status, "ready_for_review");
    assert.equal(updated.permLevel, "worktree_write");
    assert.equal(store.getRun(old.id)?.permLevel, "read_only");
    assert.equal(readFileSync(page,"utf8"),mode === "direct" ? "updated" : "user");
    if (mode === "isolated") assert.equal(readFileSync(join(updated.worktreePath!, "page"),"utf8"),"updated");
  });
}

for (const mode of ["direct", "isolated"] as const) {
  test(`workspace auto approval in ${mode}: real root, ledger, scoped edits and risky actions`, async t => {
    const {root,temp} = fixture(t);
    const store = new HarnessStore(join(temp,"db"));
    const registry = new ExecutorRegistry();
    const mock = new AgyAcpAdapter();
    registry.register(mock);
    const rt = new TaskRuntimeEngine({dataDir:temp,store,registry});
    t.after(async () => {await rt.shutdownAll(); store.close();});
    const project = rt.registerProject({rootPath:root,name:"policy",scopePartition:"personal",defaultExecutorId:mock.id});
    rt.updateProject(project.id,{directAuthorized:true,defaultDeliveryMode:mode,defaultApprovalPolicy:mode === "direct" ? "full_auto" : "auto_workspace"});
    mock.startRun = async req => {
      assert.equal(req.approvalPolicy,"auto_workspace");
      if (mode === "direct") {
        assert.equal(store.getTask(req.taskId)?.approvalPolicy, "auto_workspace");
        rt.updateTaskApprovalPolicy(req.taskId, "on_request");
        assert.equal(rt.updateTaskApprovalPolicy(req.taskId, "full_auto").approvalPolicy, "auto_workspace");
      }
      symlinkSync(temp,join(req.cwd,"outside-link"));
      const check = async (id:string,toolName:string,toolArgs:Record<string,string>,auto:boolean) => {
        const decision = req.onPermissionRequest({
          externalRequestId:id,toolName,toolArgs,toolSummary:id,
          options:[{optionId:"allow",name:"允许",kind:"allow_once"},{optionId:"deny",name:"拒绝",kind:"reject_once"}],
        });
        const entry = store.listApprovals(req.taskId).find(a=>a.externalRequestId===id)!;
        assert.equal(entry.status,auto?"auto_approved_by_policy":"pending",id);
        if (!auto) {
          const event = store.listEventsByTask(req.taskId).find(e => e.payload.approvalId === entry.id);
          assert.ok(event?.payload.reason);
          rt.resolveApproval(entry.id,{runId:req.runId,decision:"reject_once"});
        }
        assert.equal((await decision).optionId,auto?"allow":"deny");
      };
      await check("query","run_command",{CommandLine:"git branch -a && git worktree list"},true);
      await check("log","run_command",{CommandLine:"git log --all -n 15 --oneline --decorate"},true);
      await check("build","commandExecution",{command:"npm run build",cwd:req.cwd},true);
      await check("write","write_to_file",{TargetFile:join(req.cwd,"ok.ts")},true);
      await check("outside","edit_file",{path:"outside-link/new.ts"},false);
      await check("search","run_command",{CommandLine:'rg -n "/plan" src'},true);
      await check("link","run_command",{CommandLine:'rg -n "/plan" outside-link/new.ts'},false);
      await check("remove","delete_file",{path:"page"},false);
      await check("push","run_command",{CommandLine:"git push origin main"},false);
      return {
        requestCancel(){},
        done:Promise.resolve({stopReason:"completed" as const,summary:"ok"}),
        confirmStop: async () => ({confirmed:true,method:"already_exited" as const,cancelSent:false,confirmedAt:new Date().toISOString()}),
      };
    };
    const {task} = await rt.createAndStartTask({projectId:project.id,title:"approval",goal:"verify policy"});
    for(let i=0;i<60 && store.getTask(task.id)?.activeRunId;i++) await wait(50);
    assert.equal(store.listApprovals(task.id).length,9);
    assert.equal(store.getTask(task.id)?.status,"failed");
  });
}

for (const mode of ["direct", "isolated"] as const)
  test("V-01 " + mode + " binds tests to disk after delivery, detects drift and leaves index alone", async (t) => {
    const { root, temp, git } = fixture(t);
    const compiler = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
    const script = `node "${compiler}" --skipLibCheck --outDir generated sample.ts`;
    writeFileSync(join(root, "sample.ts"), "const x:number=1");
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { typecheck: script } }));
    git("add", "package.json", "sample.ts");
    git(
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "-qm",
      "setup",
      "--",
      "package.json",
      "sample.ts",
    );
    const index = git("ls-files", "--stage");
    const mock = new AgyAcpAdapter();
    const registry = new ExecutorRegistry();
    const store = new HarnessStore(join(temp, "sqlite"));
    t.after(() => store.close());
    let content = 'const x:number="broken"';
    mock.startRun = async (req) => {
      if (mode === "isolated") writeFileSync(join(req.cwd, "sample.ts"), content);
      return {
        done: Promise.resolve({
          stopReason: "completed" as const,
          summary: mode === "direct" ? change(content, "sample.ts") : "SELF_SCORE_PASS",
        }),
        requestCancel() {},
        confirmStop: async () => ({
          confirmed: true,
          cancelSent: false,
          method: "already_exited" as const,
          confirmedAt: new Date().toISOString(),
        }),
      };
    };
    registry.register(mock);
    const rt = new TaskRuntimeEngine({ dataDir: temp, store, registry });
    const p = rt.registerProject({
      name: "v",
      rootPath: root,
      scopePartition: "personal",
      defaultExecutorId: mock.id,
    });
    rt.updateProject(p.id, { directAuthorized: true, postVerify: true });
    execFileSync("npm", ["run", "typecheck", "--", "--noEmit"], { cwd: root });
    const { task } = await rt.createAndStartTask({
      projectId: p.id,
      title: "edit",
      goal: "edit",
      deliveryMode: mode,
    });
    const cwd = task.directRoot ?? task.worktreePath!;
    const finish = async (n: number) => {
      for (let i = 0; i < 150; i++) {
        const checks = store.verificationHistory(task.id).filter((e) => e.payload.exitCode !== undefined);
        if (checks.length === n) return checks[0].payload;
        await wait(50);
      }
      assert.fail("missing post-write verification");
    };
    assert.equal((await finish(1)).status, "failed");
    content = "const x:number=2";
    await rt.handoffOrResumeTask(task.id, { additionalInstruction: "fix" });
    assert.equal((await finish(2)).status, "verified_pass");
    assert.equal(store.getTask(task.id)?.status, "ready_for_review");
    assert.equal(git("ls-files", "--stage"), index);
    assert.equal(existsSync(join(cwd, "generated")), false);
    const { shadowReview, currentReview } = await import("../src/router/acceptance.ts");
    let turns = 0;
    await shadowReview(rt, task.id, async (_, data) => {
      assert.ok(!data.includes("SELF_SCORE_PASS"));
      return ++turns === 1
        ? { items: [{ source: "goal", assertion: "截图", manual: true }] }
        : { findings: [{ item: 1, result: "缺证据", reason: "没有截图" }], suggestions: [] };
    });
    assert.equal(turns, 2);
    assert.equal(currentReview(rt, task.id)?.report?.review.findings[0].reason, "没有截图");
    writeFileSync(join(cwd, "drift.txt"), "same HEAD");
    assert.deepEqual(currentReview(rt, task.id), {stale:true});
    assert.equal(rt.checkSummary(store.getTask(task.id)!), "已失效");
    assert.equal(store.getTask(task.id)?.status, "ready_for_review");
  });

for (const action of ["cancel", "pause", "revoke"])
  test("V-01 stop verification: " + action, async (t) => {
    const { root, temp } = fixture(t);
    const store = new HarnessStore(join(temp, "db"));
    t.after(() => store.close());
    const registry = new ExecutorRegistry();
    const adapter = new AgyAcpAdapter();
    registry.register(adapter);
    const rt = new TaskRuntimeEngine({ dataDir: temp, store, registry });
    const p = rt.registerProject({
      name: "v",
      rootPath: root,
      scopePartition: "personal",
      defaultExecutorId: adapter.id,
    });
    const { task } = await rt.createAndStartTask({
      projectId: p.id,
      title: "edit",
      goal: "edit",
      autoStart: false,
    });
    const verifying = rt.verifyTaskSnapshot(task.id, { command: "sleep 60" });
    assert.ok(store.verificationPid(task.id));
    if (action === "revoke") rt.updateProject(p.id, { postVerify: false });
    else if (action === "pause") await rt.pauseTask(task.id);
    else await rt.cancelTask(task.id);
    assert.equal((await verifying).verificationStatus, "unverified");
    assert.equal(store.verificationPid(task.id), null);
    assert.equal(store.verificationHistory(task.id)[0].payload.stop.confirmed, true);
    if (action !== "revoke")
      assert.equal(store.getTask(task.id)?.status, action === "pause" ? "paused" : "cancelled");
  });

for (const mode of ["direct", "isolated"] as const)
  test("P0 " + mode + " 空交付和无变化的重试不能进入验收", async (t) => {
    const { root, temp } = fixture(t);
    const store = new HarnessStore(join(temp, "db"));
    t.after(() => store.close());
    const registry = new ExecutorRegistry(),
      mock = new AgyAcpAdapter();
    let write = false;
    mock.startRun = async (req) => {
      if (write && mode === "isolated") writeFileSync(join(req.cwd, "page"), "fixed");
      return {
        done: Promise.resolve({
          stopReason: "completed" as const,
          summary:
            mode === "direct"
              ? JSON.stringify({ summary: "完成", files: write ? [{ path: "page", content: "fixed" }] : [] })
              : "完成",
        }),
        requestCancel() {},
        confirmStop: async () => ({
          confirmed: true,
          method: "already_exited" as const,
          cancelSent: false,
          confirmedAt: new Date().toISOString(),
        }),
      };
    };
    registry.register(mock);
    const rt = new TaskRuntimeEngine({ dataDir: temp, store, registry });
    const p = rt.registerProject({
      name: "p",
      rootPath: root,
      scopePartition: "personal",
      defaultExecutorId: mock.id,
    });
    rt.updateProject(p.id, { directAuthorized: true, postVerify: false });
    const { task } = await rt.createAndStartTask({
      projectId: p.id,
      title: "修复",
      goal: "重新派发子任务完成分流bug的后续修复",
      deliveryMode: mode,
    });
    const status = async () => {
      for (let i = 0; i < 100 && store.getTask(task.id)?.activeRunId; i++) await wait(20);
      return store.getTask(task.id)?.status;
    };
    assert.equal(await status(), "failed");
    assert.equal(store.listRunsByTask(task.id)[0].delivery?.status, "partial");
    assert.equal(store.verificationHistory(task.id).length, 0);
    write = true;
    await rt.handoffOrResumeTask(task.id, {});
    assert.equal(await status(), "ready_for_review");
    await rt.handoffOrResumeTask(task.id, { additionalInstruction: "继续修复" });
    assert.equal(await status(), "failed");
  });

const batch = (...parts: object[]) =>
  [...parts, { summary: "已修改", apply: parts.length }].map((p) => JSON.stringify(p)).join("\n");
const part = { path: "page", before: "user", after: "agent" };

test("DIR-02 large file, explicit restart reuse, replay and undo", (t) => {
  const { root, page, file } = fixture(t);
  const middle = "x".repeat(67000);
  writeFileSync(page, "user" + middle + "last");
  direct.baseline(file, direct.identity(root));
  const stream = direct.createDraftStream(file, "first");
  const row = JSON.stringify(part);
  assert.equal(stream.push(row.slice(0, 5)), 0);
  assert.equal(stream.push(row.slice(5) + "\n" + row + "\n" + '{"path":'), 1);
  const [draft] = direct.loadJournal(file).drafts!;
  assert.equal(readFileSync(page, "utf8"), "user" + middle + "last");
  const resumed = direct.createDraftStream(file, "second");
  assert.ok(resumed.prompt.includes(draft.id));
  resumed.close();
  const raw = batch(
    { reuse: draft.id },
    { path: "page", before: "last", after: "end" },
    { path: "new.test.ts", content: "test" },
  );
  const expected = "agent" + middle + "end";
  const started = performance.now();
  assert.equal(direct.deliverWithEvidence(file, raw, "second").changed, true);
  t.diagnostic(
    JSON.stringify({
      ms: performance.now() - started,
      incremental: Buffer.byteLength(raw) + Buffer.byteLength(row),
      full: Buffer.byteLength(change(expected)),
    }),
  );
  assert.equal(direct.deliverWithEvidence(file, raw, "second").changed, false);
  assert.throws(() => direct.deliverWithEvidence(file, batch(part), "second"));
  assert.equal(direct.loadJournal(file).history?.length, 1);
  assert.equal(direct.loadJournal(file).history?.[0].protocol, "incremental");
  assert.equal(readFileSync(page, "utf8"), expected);
  assert.equal(readFileSync(join(root, "new.test.ts"), "utf8"), "test");
  direct.undo(file);
  assert.equal(readFileSync(page, "utf8"), "user" + middle + "last");
  assert.ok(!existsSync(join(root, "new.test.ts")));
});

test("DIR-02 reject incomplete, ambiguous, mixed, overlapping and stale changes", (t) => {
  const { root, page, file } = fixture(t);
  direct.baseline(file, direct.identity(root));
  const stream = direct.createDraftStream(file, "one");
  stream.push(JSON.stringify(part) + "\n");
  for (const raw of [
    batch(part).slice(0, -2),
    batch(part).replace('"apply":1', '"apply":2'),
    batch(part, { ...part, before: "ser" }),
    batch({ ...part, path: "note", before: "i" }),
    batch(part, { path: "../escape", content: "bad" }),
    batch(part) + "\n" + change("overwrite"),
    batch({ reuse: "0000000000000000" }),
    batch({ path: "page", content: "overwrite" }),
  ])
    assert.throws(() => direct.deliver(file, raw));
  assert.equal(readFileSync(page, "utf8"), "user");
  writeFileSync(page, "user changed");
  assert.throws(() => direct.deliver(file, batch({ reuse: direct.loadJournal(file).drafts![0].id })), /冲突/);
  assert.equal(readFileSync(page, "utf8"), "user changed");
  direct.deliver(file, batch({ path: "other", content: "test" }));
  assert.equal(readFileSync(page, "utf8"), "user changed");
});

test("DIR-02 second rename staging fails, roll back only this batch", (t) => {
  const { root, page, file } = fixture(t);
  // Name fits on disk, but the atomic replacement's temporary suffix exceeds NAME_MAX.
  const path = "a".repeat(230);
  writeFileSync(join(root, path), "user");
  direct.baseline(file, direct.identity(root));
  direct.deliver(file, change("prior", "note"));
  assert.throws(() => direct.deliver(file, batch(part, { ...part, path })), /已恢复/);
  assert.equal(readFileSync(page, "utf8"), "user");
  assert.equal(readFileSync(join(root, "note"), "utf8"), "prior");
  assert.equal(direct.loadJournal(file).pending, undefined);
  assert.equal(direct.loadJournal(file).history?.length, 1);
});

test("DIR-01 interrupted proposal stays private, tools coalesce, resume uses saved fragment", async (t) => {
  const { root, temp, page } = fixture(t);
  const store = new HarnessStore(join(temp, "db"));
  t.after(() => store.close());
  const registry = new ExecutorRegistry();
  const mock = new AgyAcpAdapter();
  const secret = "private-source-marker";
  const row = JSON.stringify({ ...part, after: secret });
  let attempt = 0;
  mock.startRun = async (req) => {
    let summary: string;
    if (++attempt === 1) {
      for (let i = 0; i < 73; i++) {
        for (const channel of ["tool_call", "tool_update", "tool_update"] as const)
          req.onStream({ channel, data: { toolCallId: String(i), title: secret } });
      }
      for (const channel of ["progress", "terminal", "thought"] as const)
        req.onStream({ channel, data: { text: secret } });
      summary = row + '\n{"summary":"' + secret;
      for (const text of [summary.slice(0, 13), summary.slice(13)])
        req.onStream({ channel: "text", data: { text } });
    } else {
      const id = req.prompt.match(/"id":"([a-f0-9]{16})","change"/)?.[1];
      assert.ok(id);
      const version = rt.directChanges(req.taskId)!.draftVersion!;
      assert.throws(() => rt.discardDirectDrafts(req.taskId, version), /已停止/);
      summary = JSON.stringify({ reuse: id }) + '\n{"summary":"已修正","commit":true}';
    }
    return {
      done: Promise.resolve({ stopReason: "completed" as const, summary }),
      requestCancel() {},
      confirmStop: async () => ({
        confirmed: true,
        method: "already_exited" as const,
        cancelSent: false,
        confirmedAt: new Date().toISOString(),
      }),
    };
  };
  registry.register(mock);
  const rt = new TaskRuntimeEngine({ dataDir: temp, store, registry });
  const publicEvents: unknown[] = [];
  rt.onStreamDelta((e) => publicEvents.push(e));
  const project = rt.registerProject({
    name: "p",
    rootPath: root,
    scopePartition: "personal",
    defaultExecutorId: mock.id,
  });
  rt.updateProject(project.id, { directAuthorized: true, postVerify: false });
  const { task } = await rt.createAndStartTask({
    projectId: project.id,
    title: "修复",
    goal: "修复页面",
    deliveryMode: "direct",
  });
  const status = async () => {
    for (let i = 0; i < 100 && store.getTask(task.id)?.activeRunId; i++) await wait(20);
    return store.getTask(task.id)?.status;
  };
  assert.equal(await status(), "paused");
  const events = store.listEventsByTask(task.id);
  assert.equal(events.filter((e) => e.eventType === "run_progress").length, 75);
  assert.equal(rt.directChanges(task.id)?.draftCount, 1);
  assert.throws(() => rt.discardDirectDrafts(task.id, "old"), /已变化/);
  assert.ok(
    !JSON.stringify([
      publicEvents,
      events,
      store.listRunsByTask(task.id),
      rt.directChanges(task.id),
    ]).includes(secret),
  );
  assert.equal(readFileSync(page, "utf8"), "user");
  await rt.handoffOrResumeTask(task.id, {});
  assert.equal(await status(), "ready_for_review");
  assert.equal(rt.directChanges(task.id)?.draftCount, 0);
  assert.equal(readFileSync(page, "utf8"), secret);
});

test("DIR-02 revoke during generation blocks subsequent drafts and writes", async (t) => {
  const { root, temp, page } = fixture(t);
  const store = new HarnessStore(join(temp, "db"));
  t.after(() => store.close());
  const registry = new ExecutorRegistry();
  const mock = new AgyAcpAdapter();
  registry.register(mock);
  const rt = new TaskRuntimeEngine({ dataDir: temp, store, registry });
  const project = rt.registerProject({
    name: "p", rootPath: root, scopePartition: "personal", defaultExecutorId: mock.id, directAuthorized: true,
  });
  mock.startRun = async (req) => {
    const summary = batch(part);
    rt.updateProject(project.id, { directAuthorized: false });
    req.onStream({ channel: "text", data: { text: summary } });
    return {
      done: Promise.resolve({ stopReason: "completed" as const, summary }),
      requestCancel() {},
      confirmStop: async () => ({
        confirmed: true, method: "already_exited" as const, cancelSent: false, confirmedAt: new Date().toISOString(),
      }),
    };
  };
  const { task } = await rt.createAndStartTask({
    projectId: project.id, title: "修复", goal: "修复页面", deliveryMode: "direct",
  });
  for (let i = 0; i < 100 && store.getTask(task.id)?.activeRunId; i++) await wait(20);
  assert.equal(store.getTask(task.id)?.status, "paused");
  assert.equal(rt.directChanges(task.id)?.draftCount, 0);
  assert.equal(readFileSync(page, "utf8"), "user");
});

test("DIR recovery: 38 fragments, full index, selective read, correction and single application", (t) => {
  const { root, file: journal, page } = fixture(t);
  const originals = Array.from({ length: 37 }, (_, i) => "[slot-" + i + "]");
  writeFileSync(page, originals.join("\n"));
  direct.baseline(journal, direct.identity(root));
  const parts = originals.map((before, i) => ({ path: "page", before, after: String(i) + "x".repeat(2400) }));
  const large = { path: "new.test.ts", content: "private-test-content" + "z".repeat(29223) };
  const raw = batch(...parts, large).replace('"apply":38', '"apply":39');
  assert.throws(() => direct.deliverWithEvidence(journal, raw, "bad-count"), /声明 39.*收到 38/);
  const drafts = direct.loadJournal(journal).drafts!;
  assert.equal(drafts.length, 38);
  assert.equal(readFileSync(page, "utf8"), originals.join("\n"));
  assert.ok(!existsSync(join(root, large.path)));
  const recovery = direct.createDraftStream(journal, "resume");
  const prompt = recovery.prompt;
  assert.ok(drafts.every((d) => prompt.includes(d.id)));
  assert.ok(!prompt.includes("private-test-content"));
  assert.ok(prompt.length < 19000);
  const directory = JSON.parse(prompt.match(/按需只读查看 (".*") 下对应/)![1]);
  assert.ok(!directory.startsWith(root + "/"));
  assert.deepEqual(JSON.parse(readFileSync(join(directory, drafts[37].id + ".json"), "utf8")), large);
  recovery.close();
  assert.ok(!existsSync(directory));
  const confirmed = (...rows: object[]) =>
    [...rows, { summary: "fixed", commit: true }].map((r) => JSON.stringify(r)).join("\n");
  const refs = drafts.map(({ id }) => ({ reuse: id }));
  assert.throws(() => direct.deliver(journal, confirmed(refs[0], refs[0])), /重复/);
  const revised = confirmed(...refs.slice(1), { ...parts[0], after: "corrected" });
  assert.equal(direct.deliverWithEvidence(journal, revised, "resume").changed, true);
  assert.equal(direct.deliverWithEvidence(journal, revised, "resume").changed, false);
  assert.equal(readFileSync(page, "utf8"), ["corrected", ...parts.slice(1).map((p) => p.after)].join("\n"));
  assert.equal(readFileSync(join(root, large.path), "utf8"), large.content);
  assert.equal(direct.loadJournal(journal).drafts, undefined);
});

test("DIR recovery: no implicit commit, preflight detects drift, versioned clear preserves history", (t) => {
  const { root, file, page } = fixture(t);
  direct.baseline(file, direct.identity(root));
  direct.deliver(file, change("prior", "note"));
  const prior = direct.loadJournal(file);
  const line = JSON.stringify(part);
  for (const trailer of [
    "",
    '{"commit":false,"summary":"no"}',
    '{"commit":true,"apply":1,"summary":"bad"}',
    '{"commit":true',
  ]) {
    assert.throws(() => direct.deliverWithEvidence(file, line + "\n" + trailer, "paused"));
  }
  assert.equal(readFileSync(page, "utf8"), "user");
  const old = direct.draftVersion(direct.loadJournal(file).drafts!);
  writeFileSync(page, "external");
  const stream = direct.createDraftStream(file, "new");
  assert.match(stream.prompt, /预检失败/);
  stream.push('{"path":"other","content":"new"}\n');
  stream.close();
  assert.throws(() => direct.discardDrafts(file, old), /已变化/);
  const current = direct.loadJournal(file);
  assert.equal(current.drafts?.length, 2);
  direct.discardDrafts(file, direct.draftVersion(current.drafts!));
  assert.deepEqual(direct.loadJournal(file), prior);
  assert.equal(readFileSync(page, "utf8"), "external");
  assert.equal(readFileSync(join(root, "note"), "utf8"), "prior");
});

test("ISO-01 snapshot includes binary, deletions and real disk, preserves index, excludes secrets and detects drift",t=>{
 const {root,page,git}=fixture(t);
 writeFileSync(join(root,".env"),"secret");
 writeFileSync(join(root,"extra"),"new");git("add","extra");rmSync(join(root,"extra"));
 writeFileSync(join(root,"bin"),Buffer.from([0,1,2]));
 const before=git("status","--porcelain");
 const selection=preview(root,"workspace");
 const result=confirmBase(root,selection);
 assert.equal(git("show",result.commit+":page"),"user");
 assert.equal(git("show",result.commit+":bin"),"\0\x01\x02");
 assert.deepEqual(git("ls-tree","--name-only",result.commit).trim().split("\n"),["bin","note","page"]);
 assert.equal(git("show",":page"),"staged");
 assert.equal(git("status","--porcelain"),before);
 assert.equal(confirmBase(root,preview(root,"main")).commit,git("rev-parse","HEAD").trim());
 rmSync(page);
 assert.throws(()=>confirmBase(root,selection),/已变化/);
 assert.ok(preview(root,"workspace").files.includes("D\tpage"));
});

test("COST-01 resumed cumulative notifications count only the new turn",()=>{
 const meter=codexMeter(true);
 const total={totalTokens:120,inputTokens:100,cachedInputTokens:75,outputTokens:20};
 const last={totalTokens:17,inputTokens:12,cachedInputTokens:7,outputTokens:5};
 assert.equal(meter({total}),undefined);
 assert.equal(meter({total,last})?.inputTokens,5);
 assert.equal(meter({total,last})?.totalTokens,17);
 assert.equal(meter({total:{...total,totalTokens:130,inputTokens:110},last})?.totalTokens,27);
});

test("DIR preflight invalidates old receipt, checkpoint preserves accepted round on undo",async t=>{
 const {root,page,file}=fixture(t);
 direct.baseline(file,direct.identity(root));
 let authorized=true;
 const channel=await deliveryChannel(file,"one",()=>authorized);
 t.after(channel.close);
 const tool=channel.prompt.match(/node "([^"]+)"/)![1];
 const ask=(s:string)=>new Promise<string>((resolve,reject)=>{
   const child=spawn(process.execPath,[tool]);
   let result="";
   child.stdout.on("data",b=>result+=b);
   child.on("error",reject).on("close",code=>code?reject(Error(String(code))):resolve(result));
   child.stdin.end(s);
 });
 const invocation = 'node "' + tool + '" << \'EOF\'\n' + batch(part) + '\nEOF';
 assert.ok(channel.isPreflight("run_command",invocation));
 assert.ok(!channel.isPreflight("run_command",invocation+"\nls"));
 assert.ok(!channel.isPreflight("write_file",invocation));
 const receipt=await ask(batch(part));
 assert.ok(JSON.parse(receipt).receipt);
 assert.ok(JSON.parse(await ask(batch({...part,before:"missing"}))).error);
 assert.throws(()=>channel.resolve(receipt));
 assert.equal(readFileSync(page,"utf8"),"user");
 const expired=await ask(batch(part));
 authorized=false;
 assert.throws(()=>channel.resolve(expired));
 authorized=true;
 const final=await ask(batch(part));
 const other=await deliveryChannel(file,"two",()=>true);
 t.after(other.close);
 assert.throws(()=>other.resolve(final));
 channel.close(); // Executor exit seals the socket before the host consumes the receipt.
 direct.deliverWithEvidence(file,channel.resolve(final),"one");
 assert.throws(()=>channel.resolve(final));
 direct.checkpoint(file,"one");
 direct.deliver(file,change("next"));
 direct.undo(file);
 assert.equal(readFileSync(page,"utf8"),"agent");
});

test("ISO-01 update migrates only task delta, rollback retains old version, rejects target drift",async t=>{
 const {root,page,temp,git}=fixture(t);
 const store=new HarnessStore(join(temp,"db"));
 t.after(()=>store.close());
 const rt=new TaskRuntimeEngine({dataDir:temp,store,registry:new ExecutorRegistry()});
 const p=rt.registerProject({rootPath:root,name:"x",scopePartition:"personal",defaultExecutorId:"agy-acp"});
 const {task}=await rt.createAndStartTask({projectId:p.id,title:"iso",goal:"test",deliveryMode:"isolated",autoStart:false,baseline:preview(root,"workspace")});
 const id=task.id;
 const old=task.worktreePath!;
 assert.equal(readFileSync(join(old,"page"),"utf8"),"user");
 assert.deepEqual(rt.captureTaskSnapshot(id).snapshot.changedFiles,[]);
 writeFileSync(join(old,"page"),"agent");
 const initial=rt.captureTaskSnapshot(id).snapshot;
 assert.deepEqual(initial.changedFiles,["page"]);
 store.transitionTaskStatus(id,"paused",{});
 writeFileSync(page,"human");
 assert.throws(()=>rt.applyTaskSnapshot(id,initial.id),/已变化/);
 assert.throws(()=>rt.updateBaseline(id,preview(root,"workspace")),/冲突/);
 assert.equal(store.getTask(id)?.worktreePath,old);
 writeFileSync(page,"user");
 writeFileSync(join(root,"independent"),"added");
 rt.updateBaseline(id,preview(root,"workspace"));
 const next=store.getTask(id)!.worktreePath!;
 assert.notEqual(next,old);
 assert.equal(readFileSync(join(next,"independent"),"utf8"),"added");
 assert.equal(readFileSync(join(next,"page"),"utf8"),"agent");
 assert.throws(()=>rt.applyTaskSnapshot(id,initial.id),/过期/);
 rt.updateBaseline(id,"rollback");
 assert.equal(store.getTask(id)?.worktreePath,old);
 rt.updateBaseline(id,"rollback");
 assert.equal(store.getTask(id)?.worktreePath,next);
 const migrated=rt.captureTaskSnapshot(id).snapshot;
 assert.deepEqual(migrated.changedFiles,["page"]);
 assert.ok(rt.applyTaskSnapshot(id,migrated.id).applied);
 assert.equal(readFileSync(page,"utf8"),"agent");
 assert.equal(git("show",":page"),"staged");
});

for (const executor of ["agy-acp", "codex-exec"]) {
  test("CTX-03 / DIR-03 " + executor + " pause, resume, fresh model, revoked lease", async t => {
    const {root,temp,page} = fixture(t);
    const store = new HarnessStore(join(temp,"db"));
    const registry = new ExecutorRegistry();
    const mock = executor === "agy-acp" ? new AgyAcpAdapter() :
      new (await import("../src/executors/codex-exec.ts")).CodexExecAdapter();
    const requests: import("../src/executors/types.ts").ExecutorRunRequest[] = [];
    mock.startRun = async req => {
      requests.push(req);
      req.onRuntimeInfo?.({externalSessionId:req.resumeSessionId ?? "session-" + requests.length});
      return {done:new Promise<never>(()=>{}), requestCancel(){},
        confirmStop:async()=>({confirmed:true, method:"already_exited" as const,
          cancelSent:true, confirmedAt:new Date().toISOString()})};
    };
    registry.register(mock);
    const rt = new TaskRuntimeEngine({dataDir:temp,store,registry});
    t.after(async()=>{await rt.shutdownAll(); store.close();});
    const project = rt.registerProject({name:"trial",rootPath:root,scopePartition:"personal",
      defaultExecutorId:mock.id,directAuthorized:true});
    const {task} = await rt.createAndStartTask({projectId:project.id,title:"FEAT-02",goal:"修改页面",
      modelId:"original",deliveryMode:"direct"});
    const id = task.id;
    const consult: string[] = [];
    rt.shadow.consult = async (_,data) => {
      consult.push(data);
      return {action:"查询证据",reason:"请核对要求"};
    };
    rt.shadow.toggle(id,true);
    const signal = {channel:"progress" as const,data:{text:"修改计划与要求冲突"}};
    requests[0].onStream(signal);
    await wait(5);
    assert.match(rt.progress(store.getTask(id)!).shadow!.summary!,/查询证据/);
    await rt.pauseTask(id);
    assert.equal(requests[0].canSend!(),false);
    assert.equal(rt.progress(store.getTask(id)!).shadow!.summary,undefined);
    await rt.handoffOrResumeTask(id,{additionalInstruction:"保留颜色"});
    assert.equal(requests[1].resumeSessionId,"session-1");
    assert.equal(requests[1].prompt.match(/保留颜色/g)?.length,1);
    assert.match(requests[1].freshPrompt!,/修改页面/);
    const tool = (n:number) => requests[n].prompt.match(/node "([^"]+)"/)?.[1];
    assert.ok(tool(0) && tool(1) && tool(0)!==tool(1));
    await rt.pauseTask(id);
    await rt.handoffOrResumeTask(id,{modelId:"other",additionalInstruction:"调整文字"});
    assert.equal(requests[2].resumeSessionId,null);
    assert.ok(store.listEventsByTask(id).some(e=>String(e.payload.text).includes("模型变化")));
    rt.updateProject(project.id,{directAuthorized:false});
    rt.updateProject(project.id,{directAuthorized:true});
    assert.equal(requests[2].canSend!(),false);
    requests[2].onStream(signal);
    assert.equal(consult.length,1);
    assert.equal(requests.length,3);
    assert.equal(readFileSync(page,"utf8"),"user");
  });
}

for (const mode of ["direct","isolated"] as const) {
  test("V-03 " + mode + " clean snapshot rejects stable launch and separates blocked checks", async t => {
    const {root,temp,git} = fixture(t);
    mkdirSync(join(root,"scripts"));
    writeFileSync(join(root,"scripts/launch-candidate.mjs"),
      readFileSync(new URL("../../../scripts/launch-candidate.mjs",import.meta.url)));
    writeFileSync(join(root,"guard.cjs"),`
      const {spawnSync}=require("node:child_process"), assert=require("node:assert/strict");
      const fs=require("node:fs"), path=require("node:path");
      assert(!fs.existsSync("apps/desktop/dist"));
      const stable=path.join(process.cwd(),"Library","Application Support","personal-agent-harness");
      fs.mkdirSync(stable,{recursive:true});
      const db=path.join(stable,"harness.db");
      fs.writeFileSync(db,"unchanged");
      for(const [dir,port,reason] of [[stable,"4790",/Stable default directory/],["candidate","4789",/Stable default port/]]){
        const r=spawnSync(process.execPath,["scripts/launch-candidate.mjs"],{
          env:{...process.env,HOME:process.cwd(),HARNESS_DATA_DIR:dir,HARNESS_PORT:port},encoding:"utf8"});
        assert.equal(r.status,1); assert.match(r.stderr,reason);
        assert.equal(fs.readFileSync(db,"utf8"),"unchanged");
      }`);
    writeFileSync(join(root,"package.json"),JSON.stringify({scripts:{
      typecheck:"node guard.cjs",test:"node -e 'require(\"node:assert\").fail(\"real regression\")'",
      "test:ui":"echo must-not-run"
    }}));
    git("add","scripts","package.json","guard.cjs");
    git("-c","user.email=t@example.com","-c","user.name=T","commit","-qm","fixture");
    const store=new HarnessStore(join(temp,"db"));
    const registry=new ExecutorRegistry();
    const mock=new AgyAcpAdapter();
    mock.startRun=async req=>{
      if(mode==="isolated") writeFileSync(join(req.cwd,"page"),"edited");
      return {done:Promise.resolve({stopReason:"completed" as const,summary:mode==="direct"?change("edited"):"ok"}),
        requestCancel(){},confirmStop:async()=>({confirmed:true,method:"already_exited" as const,
          cancelSent:false,confirmedAt:new Date().toISOString()})};
    };
    registry.register(mock);
    const rt=new TaskRuntimeEngine({dataDir:temp,store,registry});
    t.after(async()=>{await rt.shutdownAll();store.close();});
    const project=rt.registerProject({name:"check",rootPath:root,scopePartition:"personal",defaultExecutorId:mock.id});
    rt.updateProject(project.id,{directAuthorized:true,postVerify:true});
    const {task}=await rt.createAndStartTask({projectId:project.id,title:"edit",goal:"edit",deliveryMode:mode});
    const checks=()=>store.verificationHistory(task.id).filter(e=>e.payload.outcome);
    for(let i=0;i<200 && checks().length<2;i++) await wait(50);
    assert.deepEqual(checks().map(e=>e.payload.outcome),["failed","passed"]);
    assert.match(rt.checkSummary(store.getTask(task.id)!),/test · 失败.*test:ui · 未执行/);
    const again=await rt.verifyTaskSnapshot(task.id,{command:"npm run typecheck",automatic:true});
    assert.equal(again.verificationStatus,"verified_pass");
    assert.match(rt.checkSummary(store.getTask(task.id)!),/test · 失败/);
    await rt.verifyTaskSnapshot(task.id,{command:"node __missing__.cjs",automatic:true});
    assert.equal(checks()[0].payload.outcome,"environment");
    assert.equal(new Set(checks().map(e=>e.payload.hash)).size,1);
    assert.ok(!existsSync(join(root,"Library")));
  });
}

test("DIR-03 denied preflight keeps fragments but cannot commit until explicit resume", async t => {
  const {root,temp,page}=fixture(t);
  const store=new HarnessStore(join(temp,"db"));
  const registry=new ExecutorRegistry();
  const mock=new AgyAcpAdapter();
  registry.register(mock);
  const rt=new TaskRuntimeEngine({dataDir:temp,store,registry});
  t.after(async()=>{await rt.shutdownAll();store.close();});
  const project=rt.registerProject({name:"trial",rootPath:root,scopePartition:"personal",
    defaultExecutorId:mock.id,directAuthorized:true});
  let turns=0;
  mock.startRun=async req=>{
    req.onRuntimeInfo?.({externalSessionId:"agt"});
    const first = ++turns===1;
    if(first) {
      const tool=req.prompt.match(/node "([^"]+)"/)![1];
      const payload={externalRequestId:"one",toolName:"run_command",
        toolSummary:'node "'+tool+'" <<\'EOF\'\n'+batch(part)+'\nEOF',toolArgs:{},
        options:[{optionId:"deny",name:"拒绝",kind:"reject_once" as const}]};
      const pending=req.onPermissionRequest(payload);
      const approval=store.listApprovals(req.taskId)[0];
      rt.resolveApproval(approval.id,{runId:req.runId,decision:"reject_once"});
      await pending;
      const retry=await req.onPermissionRequest({...payload,externalRequestId:"two"});
      assert.equal(retry.outcome,"cancelled");
      assert.equal(store.listApprovals(req.taskId).length,1);
    } else {
      assert.doesNotMatch(req.prompt,/check\.cjs/);
      assert.equal(req.resumeSessionId,"agt");
    }
    return {done:Promise.resolve({stopReason:"completed" as const,summary:first?"":batch(part)}),
      requestCancel(){},confirmStop:async()=>({confirmed:true,method:"already_exited" as const,
        cancelSent:false,confirmedAt:new Date().toISOString()})};
  };
  const {task}=await rt.createAndStartTask({projectId:project.id,title:"edit",goal:"修改页面",deliveryMode:"direct"});
  const stopped=async()=>{
    for(let i=0;i<100 && store.getTask(task.id)?.activeRunId;i++) await wait(20);
    return store.getTask(task.id)?.status;
  };
  assert.equal(await stopped(),"paused");
  assert.equal(rt.directChanges(task.id)?.draftCount,1);
  assert.equal(readFileSync(page,"utf8"),"user");
  await rt.handoffOrResumeTask(task.id,{additionalInstruction:"继续交付"});
  assert.equal(await stopped(),"ready_for_review");
  assert.equal(readFileSync(page,"utf8"),"agent");
  assert.equal(turns,2);
});
