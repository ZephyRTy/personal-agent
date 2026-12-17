// Offline comparison of serialized inputs. Bytes are not model tokens.
import assert from "node:assert/strict";
import { buildUserContextPayload } from "../../packages/core/src/router/assistant-brain.ts";
const tasks = Array.from({ length: 10 }, (_, i) => ({
  id: String(i),
  title: "实现项目设置页独立的模型选择和推理强度，覆盖重启与续接 " + i,
  status: "ready_for_review",
  permLevel: "worktree_write",
  constraints: ["保留已有改动", "不要自动提交", "每次执行仍须审批"],
})).map((t) => ({ ...t, goal: t.title }));
const samples = ["实现设置页", "分析失败原因", "刚才说的是什么？", "继续上轮未完成部分"];
const rows = samples.map((userText, i) => {
  const ctx = {
    userText,
    tasks,
    preferredProvider: "auto",
    replyOnly: i === 2,
    recentTurns: [
      { role: "user", text: "不要自动合并" },
      { role: "assistant", text: "未解决问题是未验证重启状态" },
    ],
    availableExecutors: ["codex-exec"],
    activeProject: null,
  };
  const compact = buildUserContextPayload(ctx, "fixture");
  const legacy = JSON.parse(compact.slice(compact.indexOf("{"), compact.lastIndexOf("}") + 1));
  legacy.existingTasks = tasks.map((t) => ({
    ...t,
    goal: t.goal.slice(0, 160),
    constraints: t.constraints.slice(0, 5),
  }));
  const pair = [
    compact.slice(0, compact.indexOf("{")) +
      JSON.stringify(legacy, null, 2) +
      compact.slice(compact.lastIndexOf("}") + 1),
    compact,
  ];
  const [before, after] = pair.map((s) => JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)));
  for (const t of after.existingTasks) t.goal ??= t.title;
  assert.deepEqual(before, after);
  return { userText, before: Buffer.byteLength(pair[0]), after: Buffer.byteLength(pair[1]) };
});
// Keep the original goal and constraints in the independent assessment.
const requirements = { goal: tasks[0].goal, constraints: tasks[0].constraints };
const checklist = { items: [{ source: "goal", assertion: requirements.goal, manual: false }] };
const proof = { checklist, checks: "npm test", changes: [{ path: "ui.ts", excerpt: "+ const effort = current" }] };
rows.push({
  userText: "独立复核的重复材料",
  before: Buffer.byteLength(JSON.stringify({ requirements, ...proof })),
  after: Buffer.byteLength(JSON.stringify({ ...requirements, ...proof })),
});
console.table(rows);
const total = (k) => rows.reduce((n, r) => n + r[k], 0);
console.log(
  "Fixture input bytes saved (%)",
  ((1 - total("after") / total("before")) * 100).toFixed(1),
  "Model tokens: unknown",
);
