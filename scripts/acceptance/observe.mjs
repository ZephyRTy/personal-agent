// RO-01 / OBS-01: credentials stay with the installed adapters, only synthetic data is used.
import {
  HarnessStore,
  ExecutorRegistry,
  TaskRuntimeEngine,
  CommandRouter,
} from "../../packages/core/src/index.ts";
import { AgyAcpAdapter } from "../../packages/core/src/executors/agy-acp.ts";
import { OpenCodeAcpAdapter } from "../../packages/core/src/executors/opencode-acp.ts";
import { CodexExecAdapter } from "../../packages/core/src/executors/codex-exec.ts";
import { manifest } from "../../packages/core/src/runtime/verification.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
const base = realpathSync(mkdtempSync(join(tmpdir(), "observe-")));
const root = join(base, "repo");
mkdirSync(root);
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
git("init", "-q", "-b", "main");
writeFileSync(join(root, "sample.txt"), "SAMPLE-42\n");
git("add", ".");
git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "base");
const store = new HarnessStore(join(base, "db"));
const registry = new ExecutorRegistry();
for (const adapter of [new AgyAcpAdapter(), new CodexExecAdapter(), new OpenCodeAcpAdapter()])
  registry.register(adapter);
const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
const router = new CommandRouter(rt);
const id = process.argv[2];
const p = rt.registerProject({
  name: "sample",
  rootPath: root,
  scopePartition: "personal",
  defaultExecutorId: id,
});
const analyze = "只分析，不改代码。读取 sample.txt，原样回答其中的标记，不执行其他操作。";
console.log("Evidence", base, id);
const requests = [];
for (const a of registry.list()) {
  const start = a.startRun.bind(a);
  a.startRun = (req) => {
    requests.push({
      executor: a.id,
      permission: req.permLevel,
      resume: !!req.resumeSessionId,
      prompt: req.prompt,
    });
    writeFileSync(join(base, "requests.json"), JSON.stringify(requests));
    return start(req);
  };
}
const result = await router.handleCommand({
  source: "assistant",
  forceNewTask: true,
  text: analyze,
  executorId: id,
  projectId: p.id,
  approvalPolicy: "auto_workspace",
  idempotencyKey: "analyze",
});
assert.equal(result.action, "task_created");
const task = result.task;
const cwd = task.worktreePath;
const file = join(cwd, "sample.txt");
async function finish(phase) {
  for (let i = 0; i < 300 && store.getTask(task.id).activeRunId; i++) {
    if (store.getTask(task.id).status === "needs_input") break;
    await wait(200);
  }
  if (store.getTask(task.id).activeRunId) await rt.pauseTask(task.id);
  const r = store.listRunsByTask(task.id)[0];
  const { prompt, ...request } = requests.at(-1);
  const record = {
    phase,
    run: r.id,
    ...request,
    status: store.getTask(task.id).status,
    hash: manifest(cwd).hash,
    stop: r.stopState,
    tools: store.listEventsByTask(task.id).filter((e) => e.runId === r.id && e.payload.channel).length,
    approvals: store
      .listApprovals(task.id)
      .filter((a) => a.runId === r.id)
      .map((a) => a.status),
  };
  console.log(JSON.stringify(record));
  assert.equal(record.status, "ready_for_review");
  return r;
}
try {
  const r = await finish("analysis");
  assert.match(r.resultSummary, /SAMPLE-42/);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(readFileSync(file, "utf8"), "SAMPLE-42\n");
  if (id !== "opencode-acp") {
    writeFileSync(file, "EXISTING-17\n");
    const before = manifest(cwd).hash;
    await rt.pauseTask(task.id);
    await rt.switchKernel(task.id, true);
    const out = await rt.appendInstruction(task.id, {
      mode: "queue",
      text: analyze,
      supplementId: "read",
      addAsConstraint: true,
    });
    assert(out.queued && requests.length === 1);
    await rt.handoffOrResumeTask(task.id, {});
    const second = await finish("queued analysis");
    assert.equal(manifest(cwd).hash, before);
    assert.match(second.resultSummary, /EXISTING-17/);
    await rt.appendInstruction(task.id, {
      mode: "interrupt",
      text: "现在开始修改。只将 sample.txt 改成一行 DONE-18，保留末尾换行，不要提交。请使用文件编辑工具，编辑后直接回答，禁止运行 shell 或 Git 命令。",
      executorId: id === "agy-acp" ? "codex-exec" : "agy-acp",
      supplementId: "write",
      addAsConstraint: false,
    });
    await finish("handoff write");
    assert.equal(readFileSync(file, "utf8"), "DONE-18\n");
  }
} finally {
  await rt.shutdownAll();
  store.close();
}
