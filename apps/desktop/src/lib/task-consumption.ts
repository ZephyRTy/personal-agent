import type { Task } from "@personal-agent/shared";

const compactTokens = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function formatTaskConsumption(usage: Task["consumption"]) {
  const coverage = usage ? `采集覆盖 ${usage.known}/${usage.calls}` : "暂无采集记录";
  // The aggregate also returns zero when no calls reported usage.
  if (!usage || usage.known === 0) {
    return { label: "用量未知", title: `用量未知 · ${coverage}`, tone: "normal" };
  }

  const partial = usage.known < usage.calls;
  const prefix = partial ? "已知 " : "";
  // Keep the rounded label on the same side of each color threshold.
  const display = [100_000, 500_000].find(limit => usage.total < limit && usage.total >= limit - 50);
  return {
    tone: usage.total >= 500_000 ? "danger" : usage.total >= 100_000 ? "warning" : "normal",
    label: `${prefix}${compactTokens.format(display ? display - 100 : usage.total)} Tokens`,
    title: `${prefix}${usage.total.toLocaleString("en-US")} Tokens · ${coverage}${partial ? "（部分上报）" : ""}`,
  };
}
