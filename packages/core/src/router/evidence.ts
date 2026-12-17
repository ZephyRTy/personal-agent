import { supports } from "./probes.ts";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../runtime/verification.ts";
import type { TaskRuntimeEngine } from "../runtime/engine.ts";

export const protectedCheck = (path: string) =>
  /(^|\/)(tests?|__tests__|specs?|evals|scripts|fixtures?|checks?|coverage|Makefile|pnpm-lock|yarn.lock|\.github|package(-lock)?\.json|[^/]*\.(test|spec)\.|[^/]*config\.)/i.test(
    path,
  );
export function reviewEvidence(runtime: TaskRuntimeEngine, id: string, hash: string, focus = "") {
  const store = runtime.store,
    t = store.getTask(id)!,
    root = t.directRoot ?? t.worktreePath!;
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 2 << 20,
      stdio: ["ignore", "pipe", "ignore"],
    });
  const direct = t.directRoot ? runtime.directChanges(id)?.edits : undefined;
  const paths = direct?.map((e) => e.path) ?? store.listReviewSnapshots(id)[0]?.changedFiles ?? [];
  const words = [...new Set(focus.match(/[A-Za-z][A-Za-z0-9_]{3,}|[一-龥]{2,6}/g) ?? [])].slice(0, 60);
  const relevance = (text: string) =>
    words.reduce((n, w) => n + Number(text.toLowerCase().includes(w.toLowerCase())), 0);
  const ordered = [...paths].sort((a, b) => relevance(b) - relevance(a));
  const changes = ordered.slice(0, 12).map((path) => {
    const skip = { path, omitted: true, excerpt: undefined };
    if (
      !/^[\w\u0080-\uffff./ -]+$/u.test(path) ||
      path.startsWith("/") ||
      path.split("/").includes("..") ||
      /(^|\/)(\.|.*(?:key|token|secret|credential|password|\.pem|\.p12|\.lock))/i.test(path)
    )
      return skip;
    try {
      const edit = direct?.find((e) => e.path === path);
      let text = edit
        ? JSON.stringify({ before: edit.before, after: edit.after })
        : git(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "-U2", t.baseCommit!, "--", path]);
      if (
        !text &&
        !direct &&
        git(["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "--", path]).trim() &&
        realpathSync(join(root, path)) === join(root, path) &&
        statSync(join(root, path)).size < 65536
      )
        text = readFileSync(join(root, path), "utf8");
      if (
        !text ||
        /\0|Binary files|PRIVATE KEY|(?:password|secret|api.?key|authorization|access.token)["']?\s*[:=]/i.test(
          text,
        )
      )
        return skip;
      const safe = redact(text);
      const chunks = safe.slice(0, 60000).match(/[\s\S]{1,450}/g) ?? [];
      const excerpts = chunks
        .map((chunk, i) => ({ chunk, i, score: relevance(chunk) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 2)
        .sort((a, b) => a.i - b.i);
      const excerpt = excerpts
        .map((v, i) => (v.i !== (i ? excerpts[i - 1].i + 1 : 0) ? "\n…\n" : "") + v.chunk)
        .join("");
      return { path, excerpt, omitted: safe.length > 900 };
    } catch {
      return skip;
    }
  });
  const testChanges = paths.filter(protectedCheck).map((path) => {
    let kind = "测试或配置修改";
    if (!direct && t.baseCommit && /(?:^|\/)[^/]+\.(test|spec)\.[jt]sx?$/.test(path)) {
      try {
        const tracked = git(["--literal-pathspecs", "ls-tree", t.baseCommit, "--", path]);
        const diff = git([
          "--literal-pathspecs",
          "diff",
          "--no-textconv",
          "--no-ext-diff",
          "-U0",
          t.baseCommit,
          "--",
          path,
        ]);
        if (!tracked && changes.some((c) => c.path === path && c.excerpt)) kind = "新增测试";
        else if (diff.includes("deleted file mode")) kind = "删除测试";
        else if (/^-.*(?:assert|expect|test\()|^\+.*\.(?:skip|only)\b/m.test(diff)) kind = "可能削弱断言";
      } catch {
        /* Unknown changes remain protected. */
      }
    }
    return { path, kind };
  });
  const checks = runtime.checkSummary(t);
  const seen = new Set<string>();
  const runs = [];
  const history = store.verificationHistory(id);
  let remaining = 4800;
  if (checks !== "已失效")
    for (const e of history) {
      const p = e.payload;
      if (p.hash !== hash || p.binding !== history[0].payload.binding) break;
      if (!p.command || seen.has(String(p.command))) continue;
      if (runs.length >= 10) break;
      seen.add(String(p.command));
      const cases: string[] = [];
      if (p.snapshotCheck === true && Array.isArray(p.cases)) {
        for (const label of p.cases) {
          if (typeof label !== "string" || label.length + 3 > remaining) break;
          remaining -= label.length + 3;
          cases.push(label);
        }
      }
      runs.push({
        cases,
        caseFailure: p.caseFailure === true,
        seq: e.seq,
        command: p.command,
        status: p.status,
        exitCode: p.exitCode,
        reason: p.reason,
        artifactId: p.artifactId,
        observations: p.snapshotCheck === true ? p.observations : undefined,
      });
    }
  return {
    changes,
    omitted: paths.length - changes.length,
    checks,
    runs: runs.slice(0, 10),
    testChanges: testChanges.slice(0, 12),
    testRisk: testChanges.some((t) => t.kind !== "新增测试"),
  };
}
export function constrainFinding(
  f: { result: string; reason: string; seq?: number; path?: string; observation?: string },
  data: ReturnType<typeof reviewEvidence>,
  manual: boolean,
  assertion = "",
) {
  if (manual) {
    f.result = "人工判断";
    return;
  }
  if (f.result !== "有依据" && f.result !== "不符合") return;
  const pass = f.result === "有依据";
  const run = data.runs.find((r) => r.seq === f.seq);
  const diff = data.changes.find((c) => c.path === f.path);
  const label = f.observation?.trim();
  const matched = !!label && run?.cases.includes((pass ? "PASS " : "FAIL ") + label) && supports(assertion, label);
  const exact =
    pass &&
    !label &&
    !run?.cases.length &&
    typeof run?.observations === "string" &&
    run.observations
      .split("\n")
      .some((line) => line.startsWith("PASS ") && line.slice(5).trim() === assertion.trim());
  if (
    !run ||
    run.status !== (pass ? "verified_pass" : "failed") ||
    !diff?.excerpt ||
    protectedCheck(diff.path) ||
    data.testRisk ||
    (!matched && !exact) ||
    (data.testChanges?.length && !matched) ||
    (pass && (run.caseFailure || /失败|未执行|验证中|未验证|失效/.test(data.checks))) ||
    (!matched && (data.omitted || data.changes.some((c) => c.omitted)))
  ) {
    f.result = "缺证据";
    f.reason = data.testRisk
      ? "检查基准有变化，请人工核对测试是否削弱。"
      : "缺少与本条需求相符的检查、变更或行为记录，请补验。";
    delete f.seq;
    delete f.path;
    delete f.observation;
  } else f.reason += " · " + f.path + " · 检查 #" + f.seq + (matched ? " · " + label : "");
}
