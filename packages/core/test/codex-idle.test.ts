import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexExecAdapter } from "../src/index.ts";

test("Codex: activity extends the turn, approval suspends idle, continue never resends", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-idle-"));
  const { PATH } = process.env;
  process.env.PATH = `${dir}:${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  });
  const stateLog = join(dir, "requests.jsonl");
  writeFileSync(
    join(dir, "codex"),
    `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input:process.stdin });
const send = msg => console.log(JSON.stringify(msg));
const threadId = "thread", turnId = "turn";
rl.on("line", line => {
  require("node:fs").appendFileSync(${JSON.stringify(stateLog)}, line+"\\n");
  const {id, method, params, result} = JSON.parse(line);
  if (method === "initialize") return send({id,result:{}});
  if (method === "thread/start") return send({id,result:{thread:{id:threadId}}});
  if (method === "turn/start") {
    send({id,result:{turn:{id:turnId}}});
    const promptText = params.input[0].text;
    if (promptText === "APPROVAL") return send({id:901,method:"item/commandExecution/requestApproval",params:{command:"npm test",threadId,turnId}});
    if (promptText === "LONG_ACTIVE") {
      let ticks = 0;
      const timer = setInterval(() => {
        send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, delta: "test output" } });
        if (++ticks === 8) {
          clearInterval(timer);
          send({ method: "item/agentMessage/delta", params: { threadId, turnId, delta: "finished" } });
          send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
        }
      }, 50);
      return;
    }
    if (promptText === "IDLE_THEN_PROGRESS") {
      setTimeout(() => send({ method: "item/started", params: { threadId, turnId, item: { type:"commandExecution" } } }), 500);
      return;
    }
  }
  if (id === 901 && result?.decision === "accept") {
    send({method:"item/agentMessage/delta",params:{threadId,turnId,delta:"approved"}});
    send({method:"turn/completed",params:{threadId,turn:{id:turnId,status:"completed"}}});
  }
  if (method === "turn/interrupt") {
    send({id,result:{}});
    send({method:"turn/completed",params:{threadId,turn:{id:turnId,status:"interrupted"}}});
  }
});`,
    { mode: 0o755 },
  );
  const adapter = new CodexExecAdapter();
  const base = {
    taskId: "idle",
    runId: "idle",
    cwd: dir,
    permLevel: "read_only" as const,
    logFilePath: join(dir, "idle.log"),
    timeoutMs: 200,
    onStream() {},
    onPermissionRequest: async () => ({ outcome: "cancelled" as const, reason: "none" }),
  };
  const approval = await adapter.startRun({
    ...base,
    prompt: "APPROVAL",
    onPermissionRequest: async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { outcome: "selected", optionId: "accept", matchedKind: "allow_once" };
    },
  });
  const approved = await approval.done;
  await approval.confirmStop();
  assert.equal(approved.summary, "approved");
  const active = await adapter.startRun({ ...base, prompt: "LONG_ACTIVE" });
  const activeResult = await active.done;
  await active.confirmStop();
  assert.equal(activeResult.stopReason, "completed");
  assert.equal(activeResult.summary, "finished");

  const notices: boolean[] = [];
  const resumed = Promise.withResolvers<void>();
  const idle = await adapter.startRun({
    ...base,
    prompt: "IDLE_THEN_PROGRESS",
    onIdleChange(resume) {
      notices.push(!!resume);
      if (resume && notices.length === 1) resume();
      if (!resume && notices.length === 4) resumed.resolve();
    },
  });
  try {
    await Promise.race([
      resumed.promise,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(Error("missing progress after idle")), 3000).unref(),
      ),
    ]);
    assert.deepEqual(notices, [true, false, true, false]);
  } finally {
    idle.requestCancel();
    await idle.confirmStop();
  }
  assert.equal((await idle.done).stopReason, "cancelled");
  assert.equal(readFileSync(stateLog, "utf8").match(/IDLE_THEN_PROGRESS/g)?.length, 1);

  const unattended = await adapter.startRun({ ...base, prompt: "WAIT_INTERRUPT" });
  const failure = await unattended.done;
  await unattended.confirmStop();
  assert.equal(failure.stopReason, "failed");
  assert.match(failure.errorMessage ?? "", /200ms/);
});

test("Codex 恢复已确认退出的旧超时任务，保留原会话和直接开发协议", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { realpathSync } = await import("node:fs");
  const { ExecutorRegistry, HarnessStore, TaskRuntimeEngine } = await import("../src/index.ts");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "codex-recover-")));
  const root = mkdtempSync(join(base, "repo-"));
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  execFileSync("git", [
    "-C",
    root,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "init",
    "--allow-empty",
  ]);
  const store = new HarnessStore(join(base, "db")),
    registry = new ExecutorRegistry(),
    mock = new CodexExecAdapter();
  registry.register(mock);
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  t.after(async () => {
    await rt.shutdownAll();
    store.close();
    rmSync(base, { recursive: true, force: true });
  });
  const project = rt.registerProject({
    name: "demo",
    rootPath: root,
    scopePartition: "personal",
    defaultExecutorId: mock.id,
  });
  rt.updateProject(project.id, { directAuthorized: true });
  const { task } = await rt.createAndStartTask({
    projectId: project.id,
    title: "bug",
    goal: "修复分流",
    deliveryMode: "direct",
    autoStart: false,
  });
  const run = store.startRun(task.id, {
    executorId: mock.id,
    cwd: root,
    modelId: "old",
    permLevel: "worktree_write",
  }).run;
  store.updateRunRuntimeInfo(run.id, { externalSessionId: "thread-test" });
  const evidence = {
    confirmed: true,
    method: "already_exited" as const,
    cancelSent: true,
    confirmedAt: new Date().toISOString(),
  };
  store.confirmRunStopped(run.id, {
    nextTaskStatus: "paused",
    errorMessage: "Codex app-server turn timed out after 240000ms",
    stopEvidence: evidence,
  });
  let count = 0;
  mock.startRun = async (req) => {
    count++;
    assert.equal(req.resumeSessionId, "thread-test");
    assert.equal(req.modelId, "old");
    assert.equal(req.directProposal, true);
    assert.match(req.prompt, /修复分流/);
    assert.match(req.prompt, /过期审批不代表授权/);
    return { done: new Promise(() => {}), requestCancel() {}, confirmStop: async () => evidence };
  };
  assert.equal(count, 0);
  await rt.handoffOrResumeTask(task.id, {});
  assert.equal(count, 1);
});
