import { useState } from "react";
import {
  CONTEXT_LIMIT,
  type CommandRouteResult,
  type ContextSelection,
} from "@personal-agent/shared";

type Preview = Extract<CommandRouteResult, { action: "context_preview" }>;

export function ContextPreview({
  direct,
  preview,
  onConfirm,
  onCancel,
}: {
  direct?: boolean;
  preview: Preview;
  onCancel: () => Promise<boolean>;
  onConfirm: (selection: ContextSelection) => Promise<void>;
}) {
  const [id, setId] = useState(
    preview.sources.length === 1 ? preview.sources[0].sourceId : "",
  );
  const [edited, setEdited] = useState<Record<string, string>>({});
  const [cancelled, setCancelled] = useState(false);
  const [cancelError,setCancelError] = useState(false);
  const [busy, setBusy] = useState(false);
  const source = preview.sources.find((s) => s.sourceId === id);
  if (cancelled) return <span className="pill">已取消，未派发</span>;
  const excerpt = source ? (edited[id] ?? source.excerpt) : "";
  const tooLong = excerpt.trim().length > CONTEXT_LIMIT;
  return (
    <section className="context-preview" aria-label="确认派发内容">
      <strong>确认派发内容</strong>
      <label>
        {preview.sources.some(s => s.sourceId.startsWith("task:")) ? "沿用哪个任务的需求和验收反馈？" :
          preview.sources.some(s => /^(run|reply):/.test(s.sourceId)) ? "引用哪份结果？" : "引用你的哪条消息？"}
        <select
          className="agent-select"
          aria-label="引用来源"
          value={id}
          onChange={(e) => setId(e.target.value)}
        >
          <option value="" disabled>
            请选择来源
          </option>
          {preview.sources.map((s) => (
            <option key={s.sourceId} value={s.sourceId}>
              {new Date(s.createdAt).toLocaleString()} ·{" "}
              {s.original.slice(0, 54)}
            </option>
          ))}
        </select>
      </label>
      {source && (
        <>
          <details className="context-receipt">
            <summary>查看原文</summary>
            {source.original}
          </details>
          <div>
            <span className="pill">
              {direct ? "直接写入项目目录" : "允许工作树写入"}
            </span>{" "}
            {source.objective}
          </div>
          {source.warning && <span role="alert">{source.warning}</span>}
          <label>
            发送给子代理的背景（可编辑）
            <textarea
              rows={6}
              value={excerpt}
              onChange={(e) => setEdited({ ...edited, [id]: e.target.value })}
            />
          </label>
          {tooLong && (
            <span role="alert">
              请将引用精简至 {CONTEXT_LIMIT} 字符以内，未自动截断。
            </span>
          )}
          <small>
            确认后，任务将保留上述说明和引用。清空聊天不会清除已派发的任务。
          </small>
        </>
      )}
      {cancelError && <span role="alert">未能取消，请刷新后确认派发状态。</span>}
      <div className="delivery-bar-actions">
        <button
          className="btn btn-primary"
          disabled={busy || !source || !excerpt.trim() || tooLong}
          onClick={() => {
            if (source && !busy) {
              setBusy(true);
              void onConfirm({
                sourceId: id,
                digest: source.digest,
                excerpt: excerpt.trim(),
              });
            }
          }}
        >
          确认派发
        </button>
        <button
          className="btn btn-ghost"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const ok = await onCancel();
              setCancelled(ok);
              setCancelError(!ok);
            } catch { setCancelError(true); }
            finally { setBusy(false); }
          }}
        >
          取消派发
        </button>
      </div>
    </section>
  );
}
