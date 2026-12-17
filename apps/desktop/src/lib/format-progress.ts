import type { TaskPlanStep } from "@personal-agent/shared";

const ISO_EVENT_RE = /最后活动\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)(?:\s+#\d+)?/g;
const INTERNAL_PROGRESS_RE = /^(本轮重复查阅|上轮预检|预检通道|尝试续接|新建会话|执行器已确认续接|未能加载原会话|已保存 \d+ 个修改片段|部分草稿无法保存)/;

function summarizeStepSentence(raw: string): string {
  const cleaned = raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || INTERNAL_PROGRESS_RE.test(cleaned)) return "";
  const firstClause = cleaned.split(/(?:。|\n|(?<=\.)\s)/)[0]?.trim() ?? cleaned;
  if (!firstClause) return "";
  return firstClause.length > 64 ? `${firstClause.slice(0, 63)}…` : firstClause;
}

/**
 * Fallback step derivation when an executor (e.g. Codex) narrates progress via commentary
 * without calling its native structured plan tool.
 */
export function deriveFallbackPlanSteps(
  events: Array<{ eventType: string; runId?: string | null; payload?: Record<string, unknown> }>,
  targetRunId: string | null | undefined,
  isActivelyRunning: boolean
): TaskPlanStep[] {
  const titles: string[] = [];
  for (const ev of events) {
    if (ev.eventType !== "run_progress") continue;
    if (targetRunId && ev.runId && ev.runId !== targetRunId) continue;
    const ch = ev.payload?.channel;
    if (ch === "tool_update" || ch === "tool_call") continue;
    const text = typeof ev.payload?.text === "string" ? ev.payload.text : "";
    const title = summarizeStepSentence(text);
    if (!title) continue;
    if (titles[titles.length - 1] === title) continue;
    titles.push(title);
  }
  if (titles.length === 0) return [];
  if (!isActivelyRunning && titles.length < 2) return [];
  const capped = titles.slice(-10);
  return capped.map((title, idx) => ({
    title,
    status: idx === capped.length - 1 && isActivelyRunning ? "in_progress" : "done",
  }));
}

export function formatRelativeOrClock(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  const d = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hhmm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return hhmm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
}

/**
 * Clean up raw UTC ISO timestamps and internal event seq markers in progress summaries
 * into human-readable Linear-style text.
 */
export function formatProgressSummary(summary: string, nowMs = Date.now()): string {
  if (!summary) return "";
  return summary.replace(ISO_EVENT_RE, (_, iso: string) => `更新于 ${formatRelativeOrClock(iso, nowMs)}`);
}

export function formatElapsedDuration(startedAtIso?: string | null, endedAtIso?: string | null, nowMs = Date.now()): string {
  if (!startedAtIso) return "";
  const start = Date.parse(startedAtIso);
  if (!Number.isFinite(start)) return "";
  const end = endedAtIso ? Date.parse(endedAtIso) : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isFinite(end) ? end : nowMs) - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins < 60) return rem > 0 && mins < 10 ? `${mins}m ${rem}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}
