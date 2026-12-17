import { execFileSync } from "node:child_process";
import { readFileSync, statSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../runtime/verification.ts";
import type { TaskRuntimeEngine } from "../runtime/engine.ts";

export const protectedCheck = (path: string) =>
  /(^|\/)(tests?|__tests__|specs?|evals|scripts|fixtures?|checks?|coverage|Makefile|pnpm-lock|yarn.lock|\.github|package(-lock)?\.json|[^/]*\.(test|spec)\.|[^/]*config\.)/i.test(
    path,
  );
export function reviewEvidence(runtime: TaskRuntimeEngine, id: string, hash: string) {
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
  const changes = paths.slice(0, 12).map((path) => {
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
      return { path, excerpt: redact(text).slice(0, 900), omitted: text.length > 900 };
    } catch {
      return skip;
    }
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
      seen.add(String(p.command));
      const cases: string[] = [];
      if (Array.isArray(p.cases)) {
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
        observations: p.observations,
      });
    }
  return {
    changes,
    omitted: paths.length - changes.length,
    checks,
    runs: runs.slice(0, 10),
    testRisk: paths.some(protectedCheck),
  };
}
export function constrainFinding(
  f: { result: string; reason: string; seq?: number; path?: string; observation?: string },
  data: ReturnType<typeof reviewEvidence>,
  manual: boolean,
) {
  if (manual) {
    f.result = "人工判断";
    return;
  }
  if (f.result !== "有依据") return;
  const run = data.runs.find((r) => r.seq === f.seq);
  const diff = data.changes.find((d) => d.path === f.path);
  const matched = !!f.observation && run?.cases.includes("PASS " + f.observation);
  // A named assertion can substantiate behavior even when the cited diff was excerpted.
  // Never let a generic pass, an unrelated run or a changed test baseline bypass these checks.
  if (
    data.testRisk ||
    !run ||
    run.status !== "verified_pass" ||
    (run.cases.length || f.observation ? !matched : !run.observations) ||
    run.caseFailure ||
    !diff?.excerpt ||
    data.omitted ||
    data.changes.some((c) => c.omitted && (!matched || !c.excerpt)) ||
    /失败|未执行|验证中|未验证|失效/.test(data.checks)
  ) {
    f.result = "缺证据";
    f.reason = data.testRisk
      ? "检查基准有变化，请人工核对测试是否削弱。"
      : "缺少对应的有效检查与完整变更，或存在冲突结果。";
  } else f.reason += " · " + f.path + " · 检查 #" + f.seq + (matched ? " · " + f.observation : "");
}
