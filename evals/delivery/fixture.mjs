import { mkdtempSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
export const root = process.cwd();
export const { createHarnessCore } = await import(root + "/packages/core/src/index.ts");
export async function fixture() {
  const dataDir = mkdtempSync(tmpdir() + "/delivery-"),
    repo = dataDir + "/demo",
    token = crypto.randomUUID();
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=fixture@example.com", "-c", "user.name=fixture", "commit", "-qm", "base", "--allow-empty");
  const observed = [],
    decisions = [],
    calls = [],
    queued = new Map();
  const brain = {
    async decide(ctx) {
      decisions.push(ctx.userText);
      return ctx.userText.includes("闲聊模式")
        ? { intent: "direct_reply", reply: "ok" }
        : { intent: "new_task", suggestedExecutorId: "codex-exec", suggestedTitle: ctx.userText };
    },
    async consult(...args) {
      calls.push(1);
      return { action: "继续观察", reason: "fixture" };
    },
    async close() {},
  };
  const { runtime: rt, store, server, router, registry } = createHarnessCore({ dataDir, brain, authToken: token });
  const project = rt.registerProject({
    name: "Alpha",
    rootPath: repo,
    scopePartition: "personal",
    defaultExecutorId: "codex-exec",
  });
  const flags = (id, db = store) => [!!db.meta(id, "shadow")?.enabled, !!db.coordination(id).kernel];
  store.onEvent((e) => {
    if (e.taskId && e.eventType === "run_started")
      observed.push({ type: "start", id: e.taskId, flags: flags(e.taskId) });
  });
  for (const id of ["codex-exec", "agy-acp", "direct-llm"]) {
    const adapter = registry.get(id);
    adapter.fetchModels = async () => ({
      source: "fallback",
      models: store.getExecutorConfig(id)?.config?.modelCatalog?.models ?? [],
    });
    adapter.startRun = async (req) => {
      const { promise, resolve } = Promise.withResolvers();
      observed.push({ type: "execute", id: req.taskId, flags: flags(req.taskId) });
      queued.set(req.taskId, resolve);
      req.onStream({ channel: "progress", data: { text: "无法继续，需要用户决定" } });
      return {
        done: promise,
        requestCancel() {
          resolve({ stopReason: "cancelled", summary: "" });
        },
        async confirmStop() {
          return {
            confirmed: true,
            method: "already_exited",
            cancelSent: false,
            confirmedAt: new Date().toISOString(),
          };
        },
      };
    };
  }
  await server.start();
  async function request(url, input, method = input ? "POST" : "GET") {
    const r = await fetch(server.baseUrl + url, {
      method,
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: input && JSON.stringify(input),
    });
    const body = await r.json();
    return { ok: r.ok, status: r.status, body };
  }
  const submit = (key, options = {}, extra = {}) =>
    request("/api/commands", {
      source: "assistant",
      projectId: project.id,
      executorId: "codex-exec",
      modelId: "gpt-6.3-astra",
      reasoningEffort: "medium",
      deliveryMode: "isolated",
      text: "实现验证功能 " + key,
      idempotencyKey: key,
      ...options,
      ...extra,
    });
  const owner = (id) =>
    store
      .listEventsByTask(id)
      .filter((e) => e.payload.kind === "task_decision")
      .map((e) => e.payload.owner);
  const pause = async (id) => {
    await rt.pauseTask(id);
    await delay(35);
  };
  const close = async () => {
    await server.stop();
    await rt.shutdownAll();
    store.close();
  };
  return {
    root,
    project,
    store,
    rt,
    registry,
    observed,
    flags,
    calls,
    decisions,
    server,
    router,
    submit,
    request,
    owner,
    pause,
    close,
    token,
    dataDir,
    queued,
  };
}
