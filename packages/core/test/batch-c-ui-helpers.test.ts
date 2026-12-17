import assert from "node:assert/strict";
import test from "node:test";
import { normalizePlanSteps } from "@personal-agent/shared";
import { formatElapsedDuration, formatProgressSummary } from "../../../apps/desktop/src/lib/format-progress.ts";
import { tokenizeCode } from "../../../apps/desktop/src/lib/code-highlight.ts";

test("normalizePlanSteps maps Codex and AGY plan payloads cleanly", () => {
  const codexPlan = normalizePlanSteps({
    plan: [
      { step: "Inspect repository layout", status: "completed" },
      { step: "Patch runtime engine", status: "inProgress" },
      { step: "Run acceptance suite", status: "pending" },
    ],
  });
  assert.deepEqual(codexPlan, [
    { title: "Inspect repository layout", status: "done" },
    { title: "Patch runtime engine", status: "in_progress" },
    { title: "Run acceptance suite", status: "pending" },
  ]);

  const agyPlan = normalizePlanSteps({
    entries: [
      { content: "Read design tokens", status: "done" },
      { content: "Skip unused script", status: "skipped" },
      { content: "   ", status: "pending" },
      { title: "Verify build", status: "failed" },
    ],
  });
  assert.deepEqual(agyPlan, [
    { title: "Read design tokens", status: "done" },
    { title: "Skip unused script", status: "skipped" },
    { title: "Verify build", status: "failed" },
  ]);
});

test("formatProgressSummary humanizes UTC ISO timestamps and strips #seq", () => {
  const now = Date.parse("2026-12-17T04:19:14.639Z");
  const out = formatProgressSummary("已取消 · 最后活动 2026-12-17T04:14:14.639Z #10 · 未验证", now);
  assert.equal(out, "已取消 · 更新于 5 分钟前 · 未验证");

  const justNow = formatProgressSummary("进行中 · 最后活动 2026-12-17T04:19:00.000Z #2", now);
  assert.equal(justNow, "进行中 · 更新于 刚刚");
});

test("formatElapsedDuration produces compact human durations", () => {
  assert.equal(
    formatElapsedDuration("2026-12-17T04:00:00Z", "2026-12-17T04:00:42Z"),
    "42s"
  );
  assert.equal(
    formatElapsedDuration("2026-12-17T04:00:00Z", "2026-12-17T04:05:12Z"),
    "5m 12s"
  );
  assert.equal(
    formatElapsedDuration("2026-12-17T04:00:00Z", "2026-12-17T04:15:30Z"),
    "15m"
  );
  assert.equal(
    formatElapsedDuration("2026-12-17T04:00:00Z", "2026-12-17T05:20:00Z"),
    "1h 20m"
  );
});

test("tokenizeCode highlights tokens while preserving exact source text", () => {
  const src = `// Linear theme\nexport const count: number = 42;\nconst label = "ok";`;
  const tokens = tokenizeCode(src, "ts");
  assert.equal(tokens.map((t) => t.text).join(""), src);
  assert.ok(tokens.some((t) => t.kind === "comment" && t.text.includes("Linear theme")));
  assert.ok(tokens.some((t) => t.kind === "keyword" && t.text === "export"));
  assert.ok(tokens.some((t) => t.kind === "number" && t.text === "42"));
  assert.ok(tokens.some((t) => t.kind === "string" && t.text === `"ok"`));
});
