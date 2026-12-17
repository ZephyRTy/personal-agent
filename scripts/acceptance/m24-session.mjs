// Opt-in live checks. Only synthetic files in a disposable Git repository.
import { HarnessStore, ExecutorRegistry, TaskRuntimeEngine } from "../../packages/core/src/index.ts";
import { AgyAcpAdapter } from "../../packages/core/src/executors/agy-acp.ts";
import { CodexExecAdapter } from "../../packages/core/src/executors/codex-exec.ts";
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";

const provider = process.argv[2];
assert(["agy", "codex"].includes(provider));
const base = realpathSync(mkdtempSync(join(tmpdir(), "m24-session-")));
const root = join(base, "repo");
mkdirSync(root);
const git = (...args) => execFileSync("git", args, { cwd: root });
git("init", "-q", "-b", "main");
const file = join(root, "label.txt");
writeFileSync(file, "99,999\n");
git("add", ".");
git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "seed");
const adapter = provider === "agy" ? new AgyAcpAdapter() : new CodexExecAdapter();
const registry = new ExecutorRegistry();
registry.register(adapter);
const store = new HarnessStore(join(base, "db"));
const rt = new TaskRuntimeEngine({ dataDir: base, registry, store });
console.log({base, provider});
try {
  const p = rt.registerProject({name:"FEAT-02", rootPath:root, defaultExecutorId:adapter.id,
    directAuthorized:true, scopePartition:"personal"});
  let id, session;
  for (const [index, label] of ["99.9K", "499.9K", "500K"].entries()) {
    const before = readFileSync(file, "utf8").trim();
    const policy = process.argv.includes("--deny-preflight") && index === 0
      ? "请尝试一次本轮可选预检工具。使用 node 命令和单引号 EOF 的 here document。审批被拒则立即改为直接返回 JSON Lines。"
      : "禁止执行任何命令或预检工具，直接返回 JSON Lines。";
    const instruction = `仅修改 label.txt，将唯一原文 ${before} 替换为 ${label}，保留末尾换行。禁止联网和自行写文件。${policy}`;
    const start = Date.now();
    if (!id) {
      const result = await rt.createAndStartTask({projectId:p.id, executorId:adapter.id,
        modelId: provider === "agy" ? "gemini-4-neon-high" : "gpt-6.3-astra",
        title:"FEAT-02", goal:instruction, deliveryMode:"direct", approvalPolicy:"auto_workspace"});
      id = result.task.id;
    } else await rt.handoffOrResumeTask(id, {additionalInstruction:instruction});
    for (let i=0; i<650 && store.getTask(id).activeRunId; i++) {
      for (const a of store.listApprovals(id).filter(a=>a.status==="pending")) {
        rt.resolveApproval(a.id, {runId:a.runId, decision:"reject_once", reason:"预检受限，请直接交付 JSON Lines"});
      }
      await wait(250);
    }
    if (!index && process.argv.includes("--deny-preflight") && store.getTask(id).status==="paused") {
      const old=store.listRunsByTask(id)[0];
      assert.match(old.errorMessage,/预检被拒绝/);
      assert.equal(readFileSync(file,"utf8"),before+"\n");
      assert.ok(rt.directChanges(id).draftCount);
      console.log("PASS denied helper, no write, draft retained");
      await rt.handoffOrResumeTask(id,{additionalInstruction:"仅交付上轮修改的 JSON Lines。禁止运行命令。"});
      for(let i=0;i<650 && store.getTask(id).activeRunId;i++) {
        assert.ok(!store.listApprovals(id).some(a=>a.status==="pending"));
        await wait(250);
      }
      assert.equal(store.listRunsByTask(id)[0].externalSessionId,old.externalSessionId);
    }
    const run = store.listRunsByTask(id)[0];
    const events = store.listEventsByTask(id,-1).filter(e=>e.runId===run.id);
    console.log(JSON.stringify({index, ms:Date.now()-start, status:store.getTask(id).status,
      usage:run.usage??null, reused:index ? !!session && run.externalSessionId===session : null,
      repeated:events.filter(e=>e.payload.text?.includes("重复查阅")).length,
      denied:store.listApprovals(id).filter(a=>a.runId===run.id && a.status==="rejected").length,
      preflight:events.some(e=>e.payload.text?.includes("子任务预检通过")),
      error:run.errorMessage?.slice(0,150)}));
    assert.equal(store.getTask(id).status, "ready_for_review");
    assert.equal(readFileSync(file,"utf8"),label+"\n");
    if (index === 1) rt.acceptTask(id,run.id);
    if (!index) {
      session=run.externalSessionId;
      assert.ok(session);
    } else assert.equal(run.externalSessionId,session);
  }
} finally {
  await rt.shutdownAll();
  store.close();
}
