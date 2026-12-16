// Temporary, synthetic fixture only. No application instance or user project is opened.
import { HarnessStore, ExecutorRegistry, TaskRuntimeEngine } from "../../packages/core/src/index.ts";
import { AgyAcpAdapter } from "../../packages/core/src/executors/agy-acp.ts";
import { CodexExecAdapter } from "../../packages/core/src/executors/codex-exec.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const base = realpathSync(mkdtempSync(join(tmpdir(), "delivery-")));
console.log("Evidence", base);
const id = process.argv[2];
assert(["agy-acp", "codex-exec"].includes(id));
const root = join(base, "repo");
mkdirSync(root);
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
git("init", "-q", "-b", "main");
writeFileSync(join(root, "page.txt"), "Local\n");
writeFileSync(
  join(root, "package.json"),
  JSON.stringify({
    scripts: {
      test: `node -e "const fs=require('fs');fs.writeFileSync('generated','ok');require('assert').equal(fs.readFileSync('page.txt','utf8').trim(),'Preview')"`,
    },
  }),
);
git("add", ".");
git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "base");
const index = git("ls-files", "--stage");
const store = new HarnessStore(join(base, "harness.db"));
const registry = new ExecutorRegistry();
registry.register(id === "agy-acp" ? new AgyAcpAdapter() : new CodexExecAdapter());
const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
const p = rt.registerProject({ name: "test", rootPath: root, scopePartition: "personal", defaultExecutorId: id });
rt.updateProject(p.id, { directAuthorized: true, postVerify: true });
for (const mode of ["direct", "isolated"]) {
  const { task } = await rt.createAndStartTask({
    projectId: p.id,
    title: mode,
    deliveryMode: mode,
    approvalPolicy: "auto_workspace",
    goal:
      "修改 page.txt，把当前唯一一行 Local 改为 Preview 并保留末尾换行。只改这个文件，不要运行测试或提交。" +
      (mode === "direct" ? "请按宿主协议返回文件，禁止调用任何工具。" : "请直接编辑工作树中的文件。"),
  });
  let result;
  for (let i = 0; i < 600; i++) {
    await wait(250);
    const t = store.getTask(task.id);
    if (t.status === "failed" || t.status === "needs_input" || t.status === "paused") break;
    result = store.verificationHistory(t.id).find((e) => e.payload.exitCode !== undefined);
    if (result) break;
  }
  const run = store.listRunsByTask(task.id)[0];
  const events = store.listEventsByTask(task.id);
  console.log(
    JSON.stringify({
      id,
      mode,
      task: task.id,
      model: run.modelId,
      status: store.getTask(task.id).status,
      stop: run.stopState,
      tools: events.filter((e) => e.payload.channel).length,
      approvals: store.listApprovals(task.id).map((a) => a.status),
      verification: result?.payload.status,
    }),
  );
  if (!result) await rt.cancelTask(task.id);
  assert.equal(result?.payload.status, "verified_pass");
  assert.equal(readFileSync(join(run.cwd, "page.txt"), "utf8"), "Preview\n");
  assert(!existsSync(join(run.cwd, "generated")));
  assert.equal(git("ls-files", "--stage"), index);
  if (mode === "direct") rt.undoDirect(task.id);
  assert.equal(readFileSync(join(root, "page.txt"), "utf8"), "Local\n");
}
store.close();
