import { TokenBreakdown } from "./TokenBreakdown.tsx";
import { useEffect, useRef, useState } from "react";
import { ChevronRight, Coins } from "lucide-react";
import type { TaskDetailPayload } from "../lib/client.ts";

interface TaskCostPopoverProps {
  taskId: string;
  cost: NonNullable<TaskDetailPayload["cost"]>;
  hasShadow: boolean;
  busy: boolean;
  align?: "start" | "end";
  onSaveBudget: (limit: number, isProject: boolean) => void;
}

function formatCompactTokens(total: number): string {
  if (!Number.isFinite(total)) return "0";
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (total >= 10_000) return `${(total / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return total.toLocaleString();
}

export function TaskCostPopover({
  taskId,
  cost,
  hasShadow,
  busy,
  align = "end",
  onSaveBudget,
}: TaskCostPopoverProps) {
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

  const overBudget =
    (cost.budget > 0 && cost.total >= cost.budget) ||
    Boolean(cost.project && cost.project.budget > 0 && cost.project.total >= cost.project.budget);
  const hasSupervision = hasShadow || cost.rows.some((r) => r.role === "监督");

  const hasBudgetLimit = cost.budget > 0 || Boolean(cost.project && cost.project.budget > 0);

  return (
    <div className="popover-anchor" ref={wrapRef}>
      <button
        type="button"
        className={`cost-pill-btn ${overBudget ? "is-warning" : ""}`}
        aria-expanded={open}
        title={`总计 ${cost.total.toLocaleString()} Token · 点击查看明细与预算提醒阈值`}
        onClick={() => setOpen((v) => !v)}
      >
        <Coins size={12} aria-hidden="true" />
        <span>{formatCompactTokens(cost.total)} Token</span>
        {overBudget && <span>· 已达预算</span>}
      </button>

      {open && (
        <div
          className={`popover-panel ${align === "end" ? "popover-panel--down-end" : "popover-panel--down-start"}`}
          role="dialog"
          aria-label="Token 用量与预算设置"
        >
          <div className="popover-section">
            <div className="popover-section-title">
              <span>用量概览</span>
              <span className="mono" style={{ fontWeight: 500, color: "var(--ink-primary)" }}>
                已知 {cost.total.toLocaleString()} · 覆盖 {cost.known}/{cost.rows.length}
              </span>
            </div>
            <p className="popover-desc">
              统计执行轮次与主脑调用，未上报用量不计入；重复查询/读取 {cost.duplicates} 次。
            </p>
            {hasSupervision && (
              <div style={{ fontSize: "12px", color: "var(--ink-secondary)" }}>
                监督用量占执行用量：
                <strong>
                  {cost.supervisionRatio == null
                    ? "未知（用量缺失或执行用量为零）"
                    : `${(cost.supervisionRatio * 100).toFixed(1)}%`}
                </strong>
              </div>
            )}
            {cost.notices?.map((msg) => (
              <div key={msg} className="delivery-bar amber" style={{ padding: "7px 10px", fontSize: "12px" }} role="alert">
                {msg}
              </div>
            ))}
          </div>

          <TokenBreakdown rows={cost.rows} />

          {cost.rows.length > 0 && (
            <div className="popover-section">
              <div className="popover-section-title">
                <span>调用明细</span>
              </div>
              <div className="cost-rows-list">
                {cost.rows.map((r) => (
                  <div key={r.id} className="cost-row-item">
                    <div className="cost-row-top">
                      <span>
                        {r.role} · {r.model}
                      </span>
                      <span>合计 {r.usage?.totalTokens?.toLocaleString() ?? "未知"}</span>
                    </div>
                    <div className="cost-row-sub">
                      输入 {r.usage?.inputTokens?.toLocaleString() ?? "—"} · 缓存读{" "}
                      {r.usage?.cachedReadTokens?.toLocaleString() ?? "—"} · 输出{" "}
                      {r.usage?.outputTokens?.toLocaleString() ?? "—"}
                      {r.usage?.thoughtTokens != null ? ` · 推理 ${r.usage.thoughtTokens.toLocaleString()}` : ""}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="popover-section">
            <details className="popover-disclosure" open={overBudget}>
              <summary className="popover-disclosure-summary">
                <span className="popover-disclosure-title">
                  <ChevronRight size={13} className="popover-disclosure-chevron" aria-hidden="true" />
                  <span>提醒阈值设置</span>
                </span>
                <span className="popover-disclosure-meta">
                  {hasBudgetLimit ? "已开启" : "未设置"}
                </span>
              </summary>
              <div className="popover-disclosure-body">
                {[cost, cost.project].map(
                  (scope, i) =>
                    scope && (
                      <form
                        key={`${taskId}/${i}/${scope.budget}`}
                        className="budget-form-row"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const limit = Number(new FormData(event.currentTarget).get("limit"));
                          if (Number.isSafeInteger(limit) && limit >= 0) {
                            onSaveBudget(limit, i === 1);
                          }
                        }}
                      >
                        <span style={{ flex: 1 }}>
                          {i ? "项目" : "任务"}（已用 {formatCompactTokens(scope.total)}）
                        </span>
                        <input
                          type="number"
                          name="limit"
                          className="field-input"
                          required
                          min="0"
                          step="1"
                          defaultValue={scope.budget}
                        />
                        <button
                          type="submit"
                          disabled={busy}
                          className="btn"
                          style={{ minBlockSize: 28, padding: "2px 10px", fontSize: "12px" }}
                        >
                          保存
                        </button>
                      </form>
                    )
                )}
                <p className="popover-desc">设为 0 关闭；超出阈值仅提醒，不会中止执行或更换模型。</p>
              </div>
            </details>
          </div>
        </div>
      )}
    </div>
  );
}
