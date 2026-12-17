const ISO_EVENT_RE = /最后活动\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)(?:\s+#\d+)?/g;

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
