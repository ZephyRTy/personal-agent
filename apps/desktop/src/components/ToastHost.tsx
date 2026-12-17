import { useEffect, useState } from "react";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { dismissToast, subscribeToasts, type ToastItem } from "../lib/toast.ts";

function ToastRow({ item }: { item: ToastItem }) {
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    const timer = window.setTimeout(() => dismissToast(item.id), item.durationMs);
    return () => window.clearTimeout(timer);
  }, [item.id, item.durationMs, paused]);

  const icon =
    item.tone === "sage" ? (
      <CheckCircle2 size={15} style={{ color: "var(--sage)", flexShrink: 0 }} aria-hidden="true" />
    ) : item.tone === "rose" ? (
      <AlertCircle size={15} style={{ color: "var(--rose)", flexShrink: 0 }} aria-hidden="true" />
    ) : item.tone === "amber" ? (
      <AlertTriangle size={15} style={{ color: "var(--amber)", flexShrink: 0 }} aria-hidden="true" />
    ) : (
      <Info size={15} style={{ color: "var(--blue)", flexShrink: 0 }} aria-hidden="true" />
    );

  return (
    <div
      className={`toast-card toast-card--${item.tone}`}
      role="status"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      {icon}
      <span className="toast-text">{item.text}</span>
      <button
        type="button"
        className="icon-btn toast-close"
        aria-label="关闭通知"
        onClick={() => dismissToast(item.id)}
      >
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}

export function ToastHost() {
  const [list, setList] = useState<ToastItem[]>([]);

  useEffect(() => subscribeToasts(setList), []);

  if (list.length === 0) return null;

  return (
    <div className="toast-stack" aria-live="polite">
      {list.map((item) => (
        <ToastRow key={item.id} item={item} />
      ))}
    </div>
  );
}
