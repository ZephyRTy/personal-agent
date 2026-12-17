import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "@personal-agent/shared";
import type { TaskRuntimeEngine } from "./engine.ts";
import type { costReport } from "./cost.ts";
import type { currentReview, Plan } from "../router/acceptance.ts";
import { strategy, directionWarnings } from "./strategy.ts";

export function deliveryReport(
  rt: TaskRuntimeEngine,
  t: Task,
  cost: ReturnType<typeof costReport>,
  review: ReturnType<typeof currentReview>,
  checks: string,
) {
  const store = rt.store,
    id = t.id;
  const runs = store.listRunsByTask(id);
  let changedFiles: string[] = [];
  let unavailable = false;
  try {
    changedFiles = t.directRoot
      ? (rt.directChanges(id)?.edits.map((e) => e.path) ?? [])
      : (store.listReviewSnapshots(id)[0]?.changedFiles ?? []);
  } catch {
    unavailable = true;
  }
  const targets = store.meta<string[]>(id, "targets") ?? [];
  const profile = strategy(t.goal, changedFiles.length ? changedFiles : targets);
  const root = t.directRoot ?? t.worktreePath;
  let scripts: Record<string, unknown> = {};
  if (root)
    try {
      const path = join(root, "package.json");
      const stat = lstatSync(path);
      if (stat.isFile() && stat.size < 1048576) scripts = JSON.parse(readFileSync(path, "utf8")).scripts ?? {};
    } catch {
      /* No runnable package scripts. */
    }
  profile.commands = profile.commands.filter((cmd) => typeof scripts[cmd.slice(8)] === "string");
  const plan = store.meta<Plan>(id, "qaPlan");
  const stale =
    unavailable ||
    !!review?.stale ||
    checks === "已失效" ||
    !!(plan && plan.version !== store.coordination(id).requirements);
  const findings = stale ? [] : (review?.report?.review.findings ?? []);
  const results = findings.filter((f) => !plan?.items[f.item - 1]?.risk);
  const additional = plan?.items.filter((i) => i.risk).length ?? 0;
  const count = (label: string) => results.filter((f) => f.result === label).length;
  const total = (plan?.items.length ?? 0) - additional;
  const manual = results.length ? count("人工判断") : (plan?.items.filter((i) => i.manual && !i.risk).length ?? 0);
  const supported = count("有依据"),
    failed = count("不符合");
  const coverage = {
    total,
    supported,
    manual,
    failed,
    missing: Math.max(0, total - supported - failed - manual),
    stale,
    uniqueEvidence: new Set(
      results
        .filter((f) => f.seq && (f.result === "有依据" || f.result === "不符合"))
        .map((f) => [f.seq, f.observation ?? f.path].join("/")),
    ).size,
  };
  const events = store.verificationHistory(id);
  const history = events.filter((e) => e.payload.command && e.payload.status !== "running");
  const latest = events[0]?.payload;
  const links = history
    .slice(0, 30)
    .map(({ seq, payload: p }) => ({
      seq,
      command: String(p.command),
      artifactId: p.artifactId,
      status: stale || p.hash !== latest?.hash || p.binding !== latest?.binding ? "已失效" : String(p.status),
    }));
  const elapsed = (items: { startedAt: unknown; endedAt: unknown }[]) => {
    const values = items.map((r) => Date.parse(String(r.endedAt)) - Date.parse(String(r.startedAt)));
    return values.length && values.every((v) => Number.isFinite(v) && v >= 0)
      ? values.reduce((a, b) => a + b, 0)
      : null;
  };
  const repair = store.meta<{ key: string; state: string }>(id, "repair");
  const fix = repair && store.getEventByIdempotencyKey(repair.key)?.runId;
  const roles: Record<string, number> = {};
  let cached: number | null = cost.known ? 0 : null;
  for (const r of cost.rows) {
    const u = r.usage;
    if (u?.totalTokens == null) continue;
    const role = fix === r.id ? "返工" : r.role;
    roles[role] = (roles[role] ?? 0) + u.totalTokens;
    if (u.cachedReadTokens == null || u.cachedReadTokens > u.totalTokens) cached = null;
    else if (cached !== null) cached += u.cachedReadTokens;
  }
  const tokens = {
    total: cost.known ? cost.total : null,
    cached,
    uncached: cached === null ? null : cost.total - cached,
    known: cost.known,
    unknown: cost.rows.length - cost.known,
    roles,
  };
  const diagnostics = directionWarnings(t.goal, changedFiles, cost.duplicates, targets);
  const phases: Record<string, number> = {};
  let repeats = 0;
  for (const r of runs) {
    const sample = store.meta<{ counts: Record<string, number>; repeats: number }>(id, "phases:" + r.id);
    if (!sample) continue;
    repeats += sample.repeats;
    for (const [label, n] of Object.entries(sample.counts)) phases[label] = (phases[label] ?? 0) + n;
  }
  if (Object.keys(phases).length)
    diagnostics.push(
      "按最近工具估算阶段 Token（同一用量的分组，不重复累加）：" +
        Object.entries(phases)
          .map(([k, v]) => k + " " + v)
          .join("、"),
    );
  if (repeats) diagnostics.push("重复工具输出 " + repeats + " 次，请缩小输出范围");
  if (additional)
    diagnostics.push(
      "额外风险 " +
        additional +
        " 项，已有依据 " +
        findings.filter((f) => plan?.items[f.item - 1]?.risk && f.result === "有依据").length +
        " 项，不计入原需求覆盖率",
    );
  if (unavailable) diagnostics.push("变更清单不可用，文件数量待核实");
  if (stale) diagnostics.push("需求或交付已变化，请重新验证与复核");
  if (!plan) diagnostics.push("尚无验收计划，不能判定需求覆盖率");
  if (coverage.missing) diagnostics.push("仍有未核实的断言，请按场景补验");
  if (failed || checks.includes("失败")) diagnostics.push("存在失败记录，请核对原因后决定是否返工");
  if (tokens.unknown) diagnostics.push("部分调用缺少用量，仅统计已知部分");
  if (cost.duplicates) diagnostics.push("重复读取 " + cost.duplicates + " 次，建议复用同一版本的读取结果");
  if (cost.budget && cost.total >= cost.budget) diagnostics.push("已达到任务提醒阈值，请检查剩余工作");
  if (repair) diagnostics.push(repair.state);
  return {
    ...profile,
    coverage,
    tokens,
    diagnostics,
    changedFiles,
    links,
    repairs: Number(!!fix),
    elapsedMs: elapsed(runs),
    verificationMs: elapsed(history.map(({ payload: p }) => ({ startedAt: p.startedAt, endedAt: p.endedAt }))),
  };
}
