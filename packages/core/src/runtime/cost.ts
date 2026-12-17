import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { RunUsage } from "@personal-agent/shared";
import type { HarnessStore } from "../db/store.ts";

type Scope = {
  store: HarnessStore;
  role: string;
  task?: string;
  request?: string;
  project?: string;
  run?: string;
};
export const metering = new AsyncLocalStorage<Scope>();
export function beginCall(model: string) {
  const scope = metering.getStore();
  if (!scope) return (_?: RunUsage) => {};
  const id = randomUUID();
  const record = (usage?: RunUsage) => {
    scope.store.database.db
      .prepare(
        `INSERT INTO model_cost(id,request,task_id,project_id,run_id,role,model,usage)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET usage=excluded.usage`,
      )
      .run(
        id,
        scope.request ?? null,
        scope.task ?? null,
        scope.project ?? null,
        scope.run ?? null,
        scope.role,
        model,
        usage ? JSON.stringify(usage) : null,
      );
  };
  record();
  return record;
}

export function openUsage(data: any): RunUsage {
  const cached = data?.prompt_tokens_details?.cached_tokens ?? data?.prompt_cache_hit_tokens;
  return {
    inputTokens: data?.prompt_tokens == null ? undefined : Math.max(0, data.prompt_tokens - (cached ?? 0)),
    cachedReadTokens: cached,
    cachedWriteTokens: data?.prompt_tokens_details?.cache_write_tokens,
    outputTokens: data?.completion_tokens,
    thoughtTokens: data?.completion_tokens_details?.reasoning_tokens,
    totalTokens: data?.total_tokens,
  };
}

// Codex reports thread totals, with cache reads already included in input.
export function codexMeter(resuming: boolean) {
  let offset: number[] | undefined;
  const counts = (u: any) => [
    u.inputTokens,
    u.cachedInputTokens ?? 0,
    u.outputTokens,
    u.reasoningOutputTokens ?? 0,
    u.totalTokens,
  ];
  return (u: any): RunUsage | undefined => {
    if (!u?.total || (resuming && !offset && !u.last)) return;
    const totals = counts(u.total);
    if (!totals.every(Number.isSafeInteger)) return;
    if (!offset) offset = totals.map((v, i) => (resuming ? v - counts(u.last)[i] : 0));
    const values = totals.map((v, i) => v - offset![i]);
    if (!values.every((v) => Number.isSafeInteger(v) && v >= 0)) return;
    const [input, cachedReadTokens, outputTokens, thoughtTokens, totalTokens] = values;
    if (input < cachedReadTokens) return;
    return {
      inputTokens: input - cachedReadTokens,
      cachedReadTokens,
      outputTokens,
      thoughtTokens,
      totalTokens,
    };
  };
}
export function taskUsage(store: HarnessStore) {
  const totals = new Map<string, { known: number; total: number; calls: number }>();
  for (const row of store.database.db
    .prepare(
      `
   SELECT task_id,count(tokens) AS known,count(*) AS calls,coalesce(sum(tokens),0) AS total FROM (
     SELECT task_id,json_extract(usage_json,'$.totalTokens') tokens FROM runs
     UNION ALL SELECT task_id,json_extract(usage,'$.totalTokens') FROM model_cost WHERE task_id IS NOT NULL
   ) GROUP BY task_id`,
    )
    .all()) {
    totals.set(String(row.task_id), {
      known: Number(row.known),
      total: Number(row.total),
      calls: Number(row.calls),
    });
  }
  return totals;
}
export function setBudget(store: HarnessStore, task: string, limit: number, project = false) {
  const target = store.getTask(task);
  if (!target) throw Error("任务不存在");
  if (!project) return store.saveMeta(task, "budget", limit);
  if (!target.projectId) throw Error("请先选择项目");
  store.database.db
    .prepare(
      "INSERT INTO project_budget VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET threshold=excluded.threshold",
    )
    .run(target.projectId, limit);
}
export function supervisionRatio(rows: {role: string; usage?: RunUsage | null}[]) {
  let execution = 0, supervision = 0;
  for (const {role, usage} of rows) {
    if (role !== "执行" && role !== "监督") continue;
    if (usage?.totalTokens == null) return null;
    if (role === "执行") execution += usage.totalTokens;
    else supervision += usage.totalTokens;
  }
  return execution ? supervision / execution : null;
}

export function costReport(store: HarnessStore, task: string) {
  const db = store.database.db;
  const rows = store
    .listRunsByTask(task)
    .map((r) => ({ id: r.id, role: "执行", model: r.modelId ?? r.executorId, usage: r.usage }));
  for (const r of db.prepare("SELECT * FROM model_cost WHERE task_id=? ORDER BY rowid").all(task))
    rows.push({
      id: String(r.id),
      role: String(r.role),
      model: String(r.model),
      usage: r.usage ? JSON.parse(String(r.usage)) : null,
    });
  const known = rows.filter((r) => r.usage?.totalTokens != null);
  const total = known.reduce((a, r) => a + r.usage!.totalTokens!, 0);
  const budget = store.meta<number>(task, "budget") ?? 0;
  const duplicates = store.meta<number>(task, "repeat") ?? 0;
  const projectId = store.getTask(task)?.projectId;
  const project = projectId
    ? db
        .prepare(
          `
    SELECT count(tokens) known,count(*) calls,coalesce(sum(tokens),0) total,
      coalesce((SELECT threshold FROM project_budget WHERE project_id=?),0) budget FROM (
      SELECT json_extract(usage_json,'$.totalTokens') tokens FROM runs JOIN tasks ON tasks.id=runs.task_id WHERE tasks.project_id=?
      UNION ALL SELECT json_extract(usage,'$.totalTokens') FROM model_cost c LEFT JOIN tasks t ON t.id=c.task_id WHERE coalesce(t.project_id,c.project_id)=?
    )`,
        )
        .get(projectId, projectId, projectId)
    : undefined;
  const notices: string[] = [];
  function warn(scope: string, label: string, limit: number, value: number) {
    if (
      limit > 0 &&
      value >= limit &&
      db.prepare("INSERT OR IGNORE INTO cost_notice VALUES(?,?)").run(scope, limit).changes
    )
      notices.push(label + "用量已达 " + value + " Token，提醒阈值 " + limit);
  }
  warn("task/" + task, "任务", budget, total);
  if (project) warn("project/" + projectId, "项目", Number(project.budget), Number(project.total));
  return { rows, supervisionRatio: supervisionRatio(rows), total, known: known.length, budget, duplicates, project, notices };
}
