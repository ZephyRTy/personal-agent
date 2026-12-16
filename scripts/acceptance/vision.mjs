import { challenge } from "./vision-image.mjs";
import {
  HarnessStore,
  ExecutorRegistry,
  TaskRuntimeEngine,
  CommandRouter,
} from "../../packages/core/src/index.ts";
import { AgyAcpAdapter } from "../../packages/core/src/executors/agy-acp.ts";
import { CodexExecAdapter } from "../../packages/core/src/executors/codex-exec.ts";
import { mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
const base = realpathSync(mkdtempSync(join(tmpdir(), "vision-")));
const root = join(base, "sample");
mkdirSync(root);
const store = new HarnessStore(join(base, "db"));
const registry = new ExecutorRegistry();
registry.register(new AgyAcpAdapter());
registry.register(new CodexExecAdapter());
const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
const router = new CommandRouter(rt);
const p = rt.registerProject({
  name: "Vision",
  rootPath: root,
  scopePartition: "personal",
  defaultExecutorId: "agy-acp",
});
const { answer, image } = challenge();
const id = process.argv[2] || "agy-acp";
const res = await router.handleCommand({
  source: "assistant",
  projectId: p.id,
  idempotencyKey: "visual",
  modelId: id === "agy-acp" ? "gemini-4-neon-medium" : "gpt-6.2-sol",
  executorId: id,
  attachments: [image],
  text: "直接识别所附图片里的五位数，只回答这五个数字，禁止使用任何工具或读取文件。",
});
assert.equal(res.action, "task_created");
for (let i = 0; i < 950 && store.getTask(res.task.id).activeRunId; i++)
  await wait(200);
const run = store.listRunsByTask(res.task.id)[0];
console.log(
  id,
  run.modelId,
  run.stopState,
  run.permLevel,
  "expected",
  answer,
  "actual",
  run.resultSummary?.slice(-100),
  run.errorMessage?.slice(0, 160),
);
assert.equal(run.stopState, "stop_confirmed");
assert.equal(run.permLevel, "worktree_write");
assert.equal(run.resultSummary?.match(/\d{5}/g)?.join(""), answer);
console.log("PASS image-only evidence", id);
store.close();
