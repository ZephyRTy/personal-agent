// Frozen task-level acceptance probes; no model calls or writes to either product checkout.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const baseline = "50d91d16b9823f54f8030ac51b119fe131d8b186";
const suite = [
  ["展示", "看板用量保留实际零值"],
  ["展示", "看板将缺失"],
  ["展示", "部分上报时"],
  ["功能", "BOOT-05A defaults"],
  ["功能", "BOOT-10 retries"],
  ["功能", "BOOT-06 preflight"],
  ["功能", "工作台启动与重连"],
  ["跨模块", "M2-01:"],
  ["跨模块", "M2-04:"],
  ["跨模块", "R1:"],
  ["恢复", "BOOT-11 restart after lost"],
  ["恢复", "BOOT-11 restart after request"],
  ["恢复", "BOOT-11 expiry"],
  ["缺陷", "BOOT-11 a failed storage"],
  ["缺陷", "BOOT-11 excluded paths"],
  ["缺陷", "BOOT-11 retries preserve"],
  ["边界", "BOOT-08 weaken"],
  ["边界", "BOOT-08 denied"],
  ["路由", "M2-03:"],
  ["路由", "QA-04 distinguish"],
];
const names = ["task-consumption", "workspace-refresh", "boot05a", "boot11", "quality", "m2-audit-regressions"];
const root = resolve(import.meta.dirname, "../..");
const tmp = mkdtempSync(join(tmpdir(), "m25-bench-"));
const git = (...args) => execFileSync("git", args, { cwd: root, maxBuffer: 64 << 20 });
const cases = join(tmp, "packages/core/test");
try {
  mkdirSync(cases, { recursive: true });
  writeFileSync(join(tmp, "package.json"), '{"type":"module"}');
  const files = names.map((n) => {
    const path = join(cases, n + ".test.ts");
    writeFileSync(path, git("show", baseline + ":packages/core/test/" + n + ".test.ts"));
    return path;
  });
  const previous = join(tmp, "previous");
  mkdirSync(previous);
  for (const p of ["packages", "apps"])
    execFileSync("tar", ["xf", "-", "-C", previous], { input: git("archive", baseline, p) });
  symlinkSync(join(root, "node_modules"), join(previous, "node_modules"));
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"));
  const rows = [];
  for (const [arm, checkout] of [
    ["base", previous],
    ["current", root],
    ["rollback", previous],
  ]) {
    const paths = ["apps", "packages/core/src"];
    for (const p of paths) symlinkSync(join(checkout, p), join(tmp, p));
    const start = Date.now();
    const res = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-reporter=tap",
        "--test-name-pattern=^(" + suite.map((s) => s[1]).join("|") + ")",
        ...files,
      ],
      { cwd: checkout, encoding: "utf8", timeout: 120000 },
    );
    const lines = res.stdout?.split("\n") ?? [];
    const scored = suite.map(([category, title]) => ({
      category,
      title,
      pass:
        lines.filter(
          (l) =>
            /^ok \d+ - /.test(l) && l.split(" - ").slice(1).join(" - ").startsWith(title) && !l.includes("# SKIP"),
        ).length === 1,
    }));
    rows.push({ arm, ms: Date.now() - start, cases: scored });
    if (res.status !== 0) console.error(res.stderr, lines.filter((l) => /error:|not ok/.test(l)).slice(-10));
    if (res.status !== 0 || scored.some((c) => !c.pass)) process.exitCode = 1;
    for (const p of paths) rmSync(join(tmp, p));
  }
  assert.equal(suite.length, 20);
  console.log(JSON.stringify({ baseline, rows }, null, 2));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
