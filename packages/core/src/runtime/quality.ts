import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { HarnessStore } from "../db/store.ts";
import { costReport } from "./cost.ts";
import type { BootTag } from "@personal-agent/shared";

export function checkPaths(root: string, targets: string[], phase: string) {
  const checks: { name: string; ok: boolean; reason: string }[] = [];
  const add = (name: string, fn: () => void) => {
    try {
      fn();
      checks.push({ name, ok: true, reason: "可用" });
    } catch (e) {
      checks.push({
        name,
        ok: false,
        reason: e instanceof Error && !("code" in e) ? e.message : "请检查目录是否存在以及访问权限",
      });
    }
  };
  add("工作区", () => {
    if (!lstatSync(realpathSync(root)).isDirectory()) throw Error("请选择真实目录");
    accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
  });
  if (checks[0].ok)
    for (const name of targets)
      add(name, () => {
        if (
          isAbsolute(name) ||
          /[\\\0]/.test(name) ||
          name.split("/").some((p) => !p || /^\.{1,2}$|^\.git$/i.test(p))
        )
          throw Error("请使用工作区内的相对文件路径");
        const base = realpathSync(root);
        let at = base;
        for (const part of name.split("/")) {
          at = join(at, part);
          const st = lstatSync(at, { throwIfNoEntry: false });
          if (st?.isSymbolicLink()) throw Error("请移除路径中的符号链接");
          if (at !== join(base, name) && !st?.isDirectory()) throw Error("请先创建父目录或更正路径");
          if (at === join(base, name) && st) {
            if (!st.isFile()) throw Error("目标必须是普通文件");
            accessSync(at, constants.W_OK);
          }
        }
        accessSync(dirname(at), constants.W_OK | constants.X_OK);
      });
  return { at: new Date().toISOString(), phase, targets, checks, ok: checks.every((c) => c.ok) };
}
export function preflight(
  store: HarnessStore,
  id: string,
  phase: string,
  targets = (phase === "手动复查" ? store.meta<string[]>(id, "checkedTargets") : undefined) ??
    store.meta<string[]>(id, "targets") ??
    [],
) {
  const t = store.getTask(id)!;
  const result = checkPaths(
    t.worktreePath ?? t.directRoot ?? (t.projectId ? store.getProject(t.projectId)?.rootPath : null) ?? "",
    targets,
    phase,
  );
  store.saveMeta(id, "checkedTargets", targets);
  store.saveMeta(id, "preflight", result);
  store.publish({ taskId: id, eventType: "upstream_diagnostic", payload: { kind: "workspace_check", ...result } });
  return result;
}
export function batchReport(store: HarnessStore, batch: string) {
  const groups = new Map<
    string,
    {
      ticket: string;
      ids: string[];
      runs: number;
      resumes: number;
      manual: number;
      accepted: boolean;
      pending: boolean;
      first: boolean;
      tokens: number;
      unknown: number;
      known: number;
      roles: Record<string, number>;
    }
  >();
  for (const row of store.database.db
    .prepare("SELECT task_id,value FROM task_metadata WHERE name='bootTag' AND json_extract(value,'$.batch')=?")
    .all(batch)) {
    const tag: BootTag = JSON.parse(String(row.value)),
      id = String(row.task_id),
      task = store.getTask(id);
    if (!task) continue;
    const item = groups.get(tag.ticket) ?? {
      ticket: tag.ticket,
      ids: [] as string[],
      runs: 0,
      resumes: 0,
      manual: 0,
      accepted: false,
      pending: false,
      first: false,
      tokens: 0,
      unknown: 0,
      known: 0,
      roles: {} as Record<string, number>,
    };
    item.ids.push(id);
    const runs = store.listRunsByTask(id);
    item.runs += runs.length;
    item.resumes += Number(
      store.database.db
        .prepare(
          "SELECT COUNT(*) n FROM events WHERE task_id=? AND event_type='run_started' AND json_extract(payload_json,'$.resumeAttempt')=1",
        )
        .get(id)?.n ?? 0,
    );
    item.manual += tag.manual;
    item.accepted ||=
      task.status === "accepted" ||
      (!!runs[0] && store.meta<{ runId: string }[]>(id, "acceptances")?.at(-1)?.runId === runs[0].id);
    item.pending ||= !["accepted", "archived", "cancelled", "failed"].includes(task.status);
    item.first = item.accepted && item.ids.length === 1 && item.runs === 1 && !item.manual && !item.resumes;
    const cost = costReport(store, id);
    item.tokens += cost.total;
    item.known += cost.known;
    item.unknown += cost.rows.length - cost.known;
    const repair = store.meta<{ key: string }>(id, "repair");
    const fixId = repair && store.getEventByIdempotencyKey(repair.key)?.runId;
    for (const r of cost.rows)
      if (r.usage?.totalTokens != null) {
        const role = r.id === fixId ? "返工" : r.role;
        item.roles[role] = (item.roles[role] ?? 0) + r.usage.totalTokens;
      }
    groups.set(tag.ticket, item);
  }
  const items = [...groups.values()];
  const accepted = items.filter((x) => x.accepted).length,
    pending = items.filter((x) => !x.accepted && x.pending).length;
  return {
    batch,
    items,
    accepted,
    pending,
    first: items.filter((x) => x.first).length,
    known: items.reduce((a, x) => a + x.known, 0),
    unknown: items.reduce((a, x) => a + x.unknown, 0),
    average: accepted && items.some((x) => x.known) ? items.reduce((a, x) => a + x.tokens, 0) / accepted : null,
  };
}
