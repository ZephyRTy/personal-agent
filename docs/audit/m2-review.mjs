// From repo root: node docs/audit/m2-review.mjs
// Diagnostic observations only. Compare to the expected outcomes in the audit report.
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { HarnessStore, ExecutorRegistry, TaskRuntimeEngine, CommandRouter } from "../../packages/core/src/index.ts";

async function probe(scenario) {
  const dataDir = mkdtempSync(join(tmpdir(), "m2-review-"));
  const rootPath = join(dataDir, "plain");
  mkdirSync(rootPath);
  const store = new HarnessStore(join(dataDir, "harness.db"));
  const registry = new ExecutorRegistry();
  const calls = [];
  let sleeper, listener;
  registry.register({
    id: "agy-acp", displayName: "mock", defaultModel: "mock",
    capabilities: { worktreeWrite: true, approvalGate: true, sessionResume: false },
    async startRun(req) {
      calls.push({ level: req.permLevel, sameDirectory: req.cwd === rootPath });
      return {
        done: new Promise(() => {}),
        requestCancel() {},
        async confirmStop() {
          return { confirmed: true, method: "already_exited", confirmedAt: new Date().toISOString() };
        }
      };
    }
  });
  const rt = new TaskRuntimeEngine({ store, dataDir, registry });
  const router = new CommandRouter(rt);
  function project(path) {
    return rt.registerProject({ rootPath: path, name: scenario + path.slice(-3),
      scopePartition: "work", defaultExecutorId: "agy-acp" });
  }
  try {
    const a = project(rootPath);
    const create = (title, autoStart) => rt.createAndStartTask({
      projectId: a.id, title, goal: title, permLevel: "worktree_write", autoStart
    });
    const { task } = await create("A", false);
    const run = store.startRun(task.id, { executorId: "agy-acp" }).run;
    if (scenario === "secondWriter" || scenario === "portConflict") {
      sleeper = spawn("sleep", ["15"], { detached: true, stdio: "ignore" });
      await once(sleeper, "spawn");
      store.updateRunRuntimeInfo(run.id, { pid: sleeper.pid });
    } else if (scenario !== "missingPid") {
      store.updateRunRuntimeInfo(run.id, { pid: 999991 });
    }
    if (scenario === "portConflict") {
      listener = createServer();
      listener.listen(0, "127.0.0.1");
      await once(listener, "listening");
      const before = store.getTask(task.id).status;
      const cli = spawnSync(process.execPath, ["packages/core/src/cli.ts"], {
        env: { ...process.env, HARNESS_DATA_DIR: dataDir, HARNESS_PORT: String(listener.address().port) },
        encoding: "utf8", timeout: 8000
      });
      console.log(scenario, { before, exit: cli.status, conflict: cli.stderr.includes("EADDRINUSE"),
        after: store.getTask(task.id).status, stop: store.getRun(run.id).stopState });
      return;
    }
    if (sleeper) rt.recoverOnBoot();
    else rt.recoverOnBoot(() => scenario === "missingPid");
    const before = rt.getTaskRecoveryInfo(task.id).kind;
    const input = { idempotencyKey: "control", taskId: task.id, projectId: a.id, text: "继续" };
    if (scenario === "secondWriter") await create("B", true);
    if (scenario === "resume") await router.handleCommand({ ...input, permLevel: "read_only" });
    if (scenario === "direct") await rt.handoffOrResumeTask(task.id, { permLevelOverride: "read_only" });
    if (scenario === "wrongTarget") {
      const dir = join(dataDir, "other");
      mkdirSync(dir);
      await router.handleCommand({ ...input, projectId: project(dir).id });
    }
    if (scenario === "duplicate") {
      const handoff = () => rt.handoffOrResumeTask(task.id, { executorId: "agy-acp", idempotencyKey: "same" });
      const results = await Promise.allSettled([handoff(), handoff()]);
      console.log(results.map(x => x.reason?.message ?? x.status));
    }
    console.log(scenario, before, calls, store.getTask(task.id).status);
  } finally {
    listener?.close();
    if (sleeper?.pid && sleeper.exitCode === null) sleeper.kill();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}
for (const name of ["direct", "resume", "secondWriter", "wrongTarget", "missingPid", "duplicate", "portConflict"]) {
  await probe(name).catch(error => { console.error(name, error.message); process.exitCode = 1; });
}
