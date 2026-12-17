import { useEffect, useRef, useState } from "react";
import { ChevronRight, SlidersHorizontal } from "lucide-react";
import type { HarnessApiClient, TaskDetailPayload } from "../lib/client.ts";
import { friendlyEventSummary, friendlyExecutorName } from "../lib/labels.ts";

function formatLocalClock(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso.slice(11, 19);
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

interface TaskOptionsPopoverProps {
  client: HarnessApiClient;
  detail: TaskDetailPayload;
  initialExecutor?: string;
  initialRoute?: Record<string, unknown>;
  reviewing: boolean;
  onReviewDelivery: () => Promise<void>;
  onNotice: (notice: { tone: "sage" | "amber" | "rose"; text: string }) => void;
  onRefresh: () => Promise<void>;
}

export function TaskOptionsPopover({
  client,
  detail,
  initialExecutor,
  initialRoute,
  reviewing,
  onReviewDelivery,
  onNotice,
  onRefresh,
}: TaskOptionsPopoverProps) {
  const { task, events } = detail;
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const progress = task.progress;
  const hasActiveFeature = Boolean(progress?.shadow || progress?.kernel);
  const canToggleShadow = Boolean(progress) && !["archived", "cancelled"].includes(task.status);
  const canToggleKernel =
    Boolean(progress) &&
    ["paused", "ready_for_review", "failed"].includes(task.status) &&
    !task.activeRunId && progress?.verification !== "验证中" &&
    !detail.unknownReceipts?.length && detail.recoveryInfo?.kind !== "stop_unconfirmed";
  const canReviewDelivery =
    Boolean(progress) &&
    task.status === "ready_for_review" &&
    Boolean(task.directRoot || task.worktreePath);

  const timelineEvents = events
    .filter(
      (e) =>
        (e.eventType === "upstream_diagnostic" && e.payload.kind === "shadow_result") ||
        [
          "verification",
          "run_progress",
          "approval_requested",
          "run_started",
          "run_finished",
          "task_supplemented",
        ].includes(e.eventType)
    )
    .slice(-25)
    .reverse();

  return (
    <div className="popover-anchor" ref={wrapRef}>
      <button
        type="button"
        className="btn btn-ghost options-trigger-btn"
        aria-expanded={open}
        title="运行选项、影子监督与执行依据"
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={14} aria-hidden="true" />
        <span>运行选项</span>
        {hasActiveFeature && <span className="options-active-dot" aria-hidden="true" />}
      </button>

      {open && (
        <div className="popover-panel popover-panel--down-end" role="dialog" aria-label="任务运行与实验选项">
          {progress && (
            <div className="popover-section">
              <div className="popover-section-title">
                <span>影子监督</span>
                <span className={`pill ${progress.shadow ? "blue" : ""}`}>
                  {progress.shadow ? `已开启 · ${progress.shadow.calls} 次` : "已关闭"}
                </span>
              </div>
              <p className="popover-desc">
                将任务要求与异常进度交给只读主脑记录建议，不干预执行（每轮最多 3 次，每任务最多 6 次）。
              </p>
              {progress.shadow && (
                <div className="timeline-mini-item">
                  {progress.shadow.summary ?? "暂无有效建议"}
                </div>
              )}
              <div>
                <button
                  type="button"
                  className={`btn ${progress.shadow ? "" : "btn-primary"}`}
                  disabled={!canToggleShadow}
                  aria-pressed={!!progress.shadow}
                  onClick={async () => {
                    try {
                      await client.switchShadow(task.id, !progress.shadow);
                      await onRefresh();
                    } catch (err) {
                      onNotice({ tone: "rose", text: String(err) });
                    }
                  }}
                >
                  {progress.shadow ? "关闭影子监督" : "开启影子监督"}
                </button>
              </div>
            </div>
          )}

          {progress && (
            <div className="popover-section">
              <div className="popover-section-title">
                <span>调度与旁路复核</span>
                <span className={`pill ${progress.kernel ? "blue" : ""}`}>
                  {progress.kernel ? "TaskKernel 已开启（试用）" : "TaskKernel 已关闭"}
                </span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {!canToggleKernel && <p className="popover-desc">
                  {task.activeRunId || task.status === "running"
                    ? "任务正在执行，请先暂停并等待执行结束再切换调度器。"
                    : "仅暂停、待验收或失败且无活动执行和在途操作时可切换调度器。"}
                </p>}
                <button
                  type="button"
                  className="btn"
                  disabled={!canToggleKernel}
                  onClick={async () => {
                    try {
                      await client.switchKernel(task.id, !progress.kernel);
                      await onRefresh();
                    } catch (err) {
                      onNotice({ tone: "rose", text: String(err) });
                    }
                  }}
                >
                  {progress.kernel ? "切回默认调度" : "试用 TaskKernel 调度"}
                </button>
                {canReviewDelivery && (
                  <button
                    type="button"
                    className="btn"
                    disabled={reviewing}
                    title="将需求、文本附件、AGENTS.md、变更清单和检查摘要交给已配置的主脑。仅供参考，不改变验收结果。"
                    onClick={() => {
                      setOpen(false);
                      void onReviewDelivery();
                    }}
                  >
                    {reviewing ? "复核中…" : "请主脑独立复核"}
                  </button>
                )}
              </div>
            </div>
          )}

          {initialExecutor && typeof initialRoute?.reason === "string" && (
            <div className="popover-section">
              <div className="popover-section-title">
                <span>首次派发依据</span>
                <span className="pill">
                  {friendlyExecutorName(initialExecutor)}
                  {typeof initialRoute.modelId === "string" ? ` · ${initialRoute.modelId}` : ""}
                </span>
              </div>
              <p className="popover-desc">{initialRoute.reason}</p>
            </div>
          )}

          {timelineEvents.length > 0 && (
            <div className="popover-section">
              <details className="popover-disclosure">
                <summary className="popover-disclosure-summary">
                  <span className="popover-disclosure-title">
                    <ChevronRight size={13} className="popover-disclosure-chevron" aria-hidden="true" />
                    <span>进度与校验依据</span>
                  </span>
                  <span className="popover-disclosure-meta">最近 {timelineEvents.length} 条</span>
                </summary>
                <div className="popover-disclosure-body">
                  <div className="timeline-mini-list">
                    {timelineEvents.map((e) => (
                      <div key={e.seq} className="timeline-mini-item">
                        <span className="mono" style={{ color: "var(--ink-muted)", fontSize: "11px" }}>
                          {formatLocalClock(e.createdAt)}
                        </span>{" "}
                        {e.payload.kind === "shadow_result"
                          ? `历史监督 · ${e.payload.triggers} · 依据 #${e.payload.sources} · ${e.payload.durationMs}ms · ${e.payload.summary}`
                          : e.eventType === "verification"
                            ? [e.payload.command, e.payload.status, e.payload.reason, e.payload.artifactId]
                                .filter(Boolean)
                                .join(" · ")
                            : friendlyEventSummary(e.eventType, e.payload)}
                      </div>
                    ))}
                  </div>
                </div>
              </details>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
