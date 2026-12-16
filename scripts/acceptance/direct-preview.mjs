// One disposable project, identical edits, no provider or user data.
import { createServer } from "vite";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import {
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import {
  HarnessStore,
  TaskRuntimeEngine,
  ExecutorRegistry,
} from "../../packages/core/src/index.ts";
import { AgyAcpAdapter } from "../../packages/core/src/executors/agy-acp.ts";
import { setTimeout as wait } from "node:timers/promises";
const base = realpathSync(mkdtempSync(join(tmpdir(), "preview-check-")));
const root = join(base, "project");
mkdirSync(root);
const page = join(root, "index.html");
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" });
git("init", "-q", "-b", "main");
writeFileSync(page, "<h1>original</h1>");
git("add", ".");
git(
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@localhost",
  "commit",
  "-qm",
  "base",
);
const server = await createServer({
  root,
  configFile: false,
  cacheDir: join(base, "vite-cache"),
  server: { host: "127.0.0.1", port: 0 },
  logLevel: "error",
});
const store = new HarnessStore(join(base, "harness.db"));
try {
  await server.listen();
  const url = server.resolvedUrls.local[0];
  const preview = async () => (await fetch(url)).text();
  const registry = new ExecutorRegistry();
  const mock = new AgyAcpAdapter();
  mock.startRun = async (req) => {
    const content = "<h1>preview</h1>";
    const proposal = req.directProposal;
    if (!proposal) writeFileSync(join(req.cwd, "index.html"), content);
    return {
      done: Promise.resolve({
        stopReason: "completed",
        summary: proposal
          ? [JSON.stringify({ path: "index.html", before: "original", after: "preview" }),
             JSON.stringify({ summary: "ok", apply: 1 })].join("\n")
          : "ok",
      }),
      requestCancel() {},
      confirmStop: async () => ({
        confirmed: true,
        cancelSent: false,
        method: "already_exited",
        confirmedAt: new Date().toISOString(),
      }),
    };
  };
  registry.register(mock);
  const rt = new TaskRuntimeEngine({ dataDir: base, store, registry });
  const project = rt.registerProject({
    name: "Preview",
    rootPath: root,
    defaultExecutorId: mock.id,
    scopePartition: "personal",
    directAuthorized: true,
  });
  const run = async (mode) => {
    const { task } = await rt.createAndStartTask({
      projectId: project.id,
      goal: "update",
      title: mode,
      deliveryMode: mode,
    });
    for (let i = 0; i < 50 && store.getTask(task.id).activeRunId; i++)
      await wait(100);
    assert.equal(store.getTask(task.id).status, "ready_for_review");
    return store.getTask(task.id);
  };
  assert.match(await preview(), /<h1>original/);
  const isolated = await run("isolated");
  assert.notEqual(isolated.worktreePath, root);
  assert.match(
    readFileSync(join(isolated.worktreePath, "index.html"), "utf8"),
    /<h1>preview/,
  );
  assert.match(await preview(), /<h1>original/);
  const changed = once(server.watcher, "change", {
    signal: AbortSignal.timeout(8000),
  });
  const task = await run("direct");
  assert.equal(task.directRoot, root);
  assert.equal((await changed)[0], page);
  assert.match(await preview(), /<h1>preview/);
  rt.undoDirect(task.id);
  assert.match(await preview(), /<h1>original/);
  assert.equal(git("status", "--porcelain"), "");
  console.log(
    "PASS Vite preview",
    url,
    root,
    isolated.worktreePath,
    git("rev-parse", "HEAD").trim(),
  );
} finally {
  await server.close();
  store.close();
  rmSync(base, { recursive: true, force: true });
}
