import {fileURLToPath} from 'node:url';
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  ExecutorRegistry,
  HarnessStore,
  TaskRuntimeEngine,
} from "../src/index.ts";
import { AgyAcpAdapter } from "../src/executors/agy-acp.ts";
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
  let calls = 0;
  mock.startRun = async (req) => {
    assert.equal(req.permLevel, "worktree_write");
    assert.equal(req.cwd, root);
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
  const first = await rt.createAndStartTask(request);
  const second = await rt.createAndStartTask(request);
  assert.equal(second.task.status, "queued");
  assert.equal(calls, 1);
  rt.updateProject(p.id, { defaultDeliveryMode: "isolated" });
  release();
  for (
    let i = 0;
    i < 60 && store.getTask(second.task.id)?.status !== "ready_for_review";
    i++
  )
    await wait(50);
  assert.equal(readFileSync(page, "utf8"), "v2");
  assert.throws(() => rt.undoDirect(first.task.id));
  rt.completeTask(second.task.id);
  assert.equal(readFileSync(page, "utf8"), "v2");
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
  assert.equal(calls, 3);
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
    const { shadowReview } = await import("../src/router/acceptance.ts");
    let turns = 0;
    await shadowReview(rt, task.id, async (_, data) => {
      assert.ok(!data.includes("SELF_SCORE_PASS"));
      return ++turns === 1
        ? { items: [{ source: "goal", assertion: "截图", manual: true }] }
        : { findings: [{ item: 1, result: "缺证据", reason: "没有截图" }], suggestions: [] };
    });
    assert.equal(turns, 2);
    writeFileSync(join(cwd, "drift.txt"), "same HEAD");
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
