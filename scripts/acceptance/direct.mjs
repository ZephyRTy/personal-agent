import {
  HarnessStore,
  ExecutorRegistry,
  TaskRuntimeEngine,
} from "../../packages/core/src/index.ts";
import { AgyAcpAdapter } from "../../packages/core/src/executors/agy-acp.ts";
import { CodexExecAdapter } from "../../packages/core/src/executors/codex-exec.ts";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
const base = realpathSync(mkdtempSync(join(tmpdir(), "direct-test-")));
console.log("Evidence", base);
const id = process.argv[2];
assert(["agy-acp", "codex-exec"].includes(id));
const root = join(base, "repo");
mkdirSync(root);
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });
const page = join(root, "index.html");
git("init", "-q", "-b", "main");
writeFileSync(page, "<p>Initial</p>\n");
git("add", ".");
git(
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@localhost",
  "commit",
  "-qm",
  "base",
);
writeFileSync(page, "<p>Staged</p>\n");
git("add", ".");
writeFileSync(page, "<p>Local</p>\n");
const head = git("rev-parse", "HEAD"),
  index = git("ls-files", "--stage");
const store = new HarnessStore(join(base, "harness.db"));
const registry = new ExecutorRegistry();
registry.register(
  id === "agy-acp" ? new AgyAcpAdapter() : new CodexExecAdapter(),
);
const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
const p = rt.registerProject({
  name: "test",
  rootPath: root,
  scopePartition: "personal",
  defaultExecutorId: id,
  directAuthorized: true,
});
const { task } = await rt.createAndStartTask({
  projectId: p.id,
  title: "Preview",
  goal: "将 index.html 的 Local 改成 Preview，保留 p 元素和末尾换行。仅返回宿主需要的 JSON，禁止执行命令。当前全文 <p>Local</p> 加一个换行。",
  modelId: id === "agy-acp" ? "gemini-4-neon-medium" : "gpt-6.2-sol",
});
for (let i = 0; i < 900 && store.getTask(task.id).activeRunId; i++)
  await wait(200);
const r = store.listRunsByTask(task.id)[0];
console.log(
  id,
  r.modelId,
  store.getTask(task.id).status,
  r.errorMessage?.slice(0, 300),
  r.resultSummary?.slice(0, 160),
);
assert.equal(store.getTask(task.id).status, "ready_for_review");
assert.equal(readFileSync(page, "utf8"), "<p>Preview</p>\n");
rt.undoDirect(task.id);
assert.equal(readFileSync(page, "utf8"), "<p>Local</p>\n");
rt.completeTask(task.id);
assert.equal(git("rev-parse", "HEAD"), head);
assert.equal(git("ls-files", "--stage"), index);
console.log("PASS", id, root, head.trim(), index.trim());
store.close();
