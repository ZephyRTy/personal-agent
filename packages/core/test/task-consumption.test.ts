import test from "node:test";
import assert from "node:assert/strict";
import { formatTaskConsumption } from "../../../apps/desktop/src/lib/task-consumption.ts";

test("看板用量保留实际零值，按数量级舍入并跨单位进位", () => {
  for (const [total, expected] of [
    [0, "0"],
    [850, "850"],
    [999, "999"],
    [1_000, "1K"],
    [12_500, "12.5K"],
    [99_999, "99.9K"],
    [499_999, "499.9K"],
    [999_950, "1M"],
    [1_200_000, "1.2M"],
  ] as const) {
    const usage = formatTaskConsumption({ total, known: 1, calls: 1 });
    assert.equal(usage.label, `${expected} Tokens`);
  }
});

test("看板将缺失和完全未上报的用量标为未知", () => {
  assert.equal(formatTaskConsumption(undefined).label, "用量未知");
  assert.deepEqual(formatTaskConsumption({ total: 0, known: 0, calls: 2 }), {
    label: "用量未知",
    tone: "normal",
    title: "用量未知 · 采集覆盖 0/2",
  });
});

test("部分上报时标明已知用量，悬停显示精确数量和覆盖情况", () => {
  assert.deepEqual(formatTaskConsumption({ total: 12_549, known: 1, calls: 2 }), {
    label: "已知 12.5K Tokens",
    tone: "normal",
    title: "已知 12,549 Tokens · 采集覆盖 1/2（部分上报）",
  });
  assert.equal(formatTaskConsumption({ total: 0, known: 1, calls: 2 }).label, "已知 0 Tokens");
});

test("看板按未舍入的累计用量在 10 万和 50 万切换文字颜色", () => {
  for (const [total, expected] of [
    [0, "normal"],
    [99_999, "normal"],
    [100_000, "warning"],
    [100_001, "warning"],
    [499_999, "warning"],
    [500_000, "danger"],
    [500_001, "danger"],
  ] as const) {
    for (const calls of [1, 2]) {
      const usage = formatTaskConsumption({ total, known: 1, calls });
      assert.equal(usage.tone, expected, `${total} Tokens, 采集覆盖 1/${calls}`);
    }
  }
  assert.equal(formatTaskConsumption(undefined).tone, "normal");
});
