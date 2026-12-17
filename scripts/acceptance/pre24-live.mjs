// Disposable repositories only. One invocation per provider and mode.
import {
  HarnessStore,
  ExecutorRegistry,
  TaskRuntimeEngine,
  CommandRouter,
} from "../../packages/core/src/index.ts";
import { AgyAcpAdapter } from "../../packages/core/src/executors/agy-acp.ts";
import { CodexExecAdapter } from "../../packages/core/src/executors/codex-exec.ts";
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
const [provider, mode] = process.argv.slice(2);
assert(["agy", "codex"].includes(provider) && ["single", "managed"].includes(mode));
const base = realpathSync(mkdtempSync(join(tmpdir(), "pre24-"))),
  root = join(base, "repo");
mkdirSync(root);
const git = (...args) => execFileSync("git", args, { cwd: root });
git("init", "-q", "-b", "main");
writeFileSync(
  join(root, "queue.mjs"),
  "export function enqueue(request, defaults) { return {model: request.model}; }\n",
);
writeFileSync(
  join(root, "test.mjs"),
  "import assert from 'node:assert/strict';import {enqueue} from './queue.mjs';const d={model:'A'};const q=enqueue({},d);d.model='B';assert.equal(q.model,'A');assert.equal(enqueue({model:'C'},d).model,'C');",
);
git("add", ".");
git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "seed");
const agy = provider === "agy",
  adapter = agy ? new AgyAcpAdapter() : new CodexExecAdapter();
const modelId = agy ? "gemini-4-neon-high" : "gpt-6.3-astra";
const goal =
  "修改 queue.mjs 中 enqueue，仅在 request.model 为空值时使用 defaults.model，入队后不受默认值改变影响。仅修改 queue.mjs。禁止调用 shell 命令、预检脚本或测试，不联网。宿主稍后验证。queue.mjs 的完整原文为 export function enqueue(request, defaults) { return {model: request.model}; } 后接换行。如是直接开发请只回复 JSON Lines；否则用内置编辑工具修改文件。";
const registry = new ExecutorRegistry();
registry.register(adapter);
const store = new HarnessStore(join(base, "db"));
const rt = new TaskRuntimeEngine({ dataDir: base, registry, store });
const now = Date.now();
console.log({ base, provider, mode });
try {
  const p = rt.registerProject({
    name: "fixture",
    rootPath: root,
    defaultExecutorId: adapter.id,
    directAuthorized: true,
    scopePartition: "personal",
  });
  const input = {
    projectId: p.id,
    executorId: adapter.id,
    modelId,
    reasoningEffort: "high",
    approvalPolicy: "auto_workspace",
    deliveryMode: mode === "managed" ? "direct" : "isolated",
  };
  const result =
    mode === "managed"
      ? await new CommandRouter(rt).handleCommand({
          ...input,
          source: "assistant",
          text: goal,
          idempotencyKey: "bench",
          forceNewTask: true,
        })
      : await rt.createAndStartTask({ ...input, title: "队列", goal });
  const id = result.task.id;
  for (let i = 0; i < 650 && store.getTask(id).activeRunId; i++) {
    for (const a of store.listApprovals(id).filter((a) => a.status === "pending")) {
      console.log("pending", a.toolName);
      throw Error("requires interactive approval");
    }
    await wait(250);
  }
  const r = store.listRunsByTask(id)[0];
  console.log(
    JSON.stringify({
      provider,
      mode,
      modelId,
      ms: Date.now() - now,
      usage: r.usage,
      status: store.getTask(id).status,
      error: r.errorMessage?.slice(0, 160),
    }),
  );
  assert.equal(store.getTask(id).status, "ready_for_review");
  const cwd = r.cwd;
  assert.equal(readFileSync(join(root, "test.mjs"), "utf8"), readFileSync(join(cwd, "test.mjs"), "utf8"));
  execFileSync("node", ["test.mjs"], { cwd, timeout: 5000 });
  console.log("PASS");
} finally {
  await rt.shutdownAll();
  store.close();
}
