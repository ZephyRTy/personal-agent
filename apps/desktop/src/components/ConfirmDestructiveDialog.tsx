import { useEffect, useRef } from "react";
import type { Task, UndeliveredSummary } from "@personal-agent/shared";
import { AlertTriangle, FileDiff, Trash2, X } from "lucide-react";

export interface DestructiveDialogRequest {
  mode: "delete" | "discard";
  task: Task;
  projectName: string | null;
  undelivered: UndeliveredSummary | null;
  loading: boolean;
  submitting: boolean;
  error: string | null;
}

interface ConfirmDestructiveDialogProps {
  request: DestructiveDialogRequest | null;
  onCancel: () => void;
  onConfirm: () => void;
  onInspectChanges: (taskId: string) => void;
}

export function ConfirmDestructiveDialog({
  request,
  onCancel,
  onConfirm,
  onInspectChanges,
}: ConfirmDestructiveDialogProps) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!request) return;
    cancelBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !request.submitting) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [request, onCancel]);

  if (!request) return null;

  const { mode, task, projectName, undelivered, loading, submitting, error } = request;
  const hasUndelivered = Boolean(undelivered?.hasAny);
  const title = mode === "delete" ? "确认删除此任务？" : "确认放弃本次改动？";
  const confirmLabel =
    mode === "delete"
      ? hasUndelivered
        ? "丢弃改动并删除任务"
        : "确认删除任务"
      : "确认放弃改动";

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onCancel();
      }}
    >
      <div
        className="modal-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="destructive-dialog-title"
        aria-describedby="destructive-dialog-desc"
      >
        <div className="modal-header">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <AlertTriangle size={17} style={{ color: "var(--rose)", flexShrink: 0 }} aria-hidden="true" />
            <h2 id="destructive-dialog-title" className="modal-title">
              {title}
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭弹窗"
            disabled={submitting}
            onClick={onCancel}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div id="destructive-dialog-desc" className="modal-body">
          <div className="modal-meta-box">
            <div>
              <span className="modal-meta-label">任务：</span>
              <strong>{task.title}</strong>
            </div>
            {projectName && (
              <div>
                <span className="modal-meta-label">项目：</span>
                <span>{projectName}</span>
              </div>
            )}
            {(undelivered?.worktreeBranch || task.worktreeBranch) && (
              <div>
                <span className="modal-meta-label">隔离分支：</span>
                <code className="md-inline-code">{undelivered?.worktreeBranch ?? task.worktreeBranch}</code>
              </div>
            )}
          </div>

          {loading ? (
            <div style={{ fontSize: "13px", color: "var(--ink-muted)" }}>正在核对未交付改动…</div>
          ) : hasUndelivered && undelivered ? (
            <div className="delivery-bar rose" style={{ flexDirection: "column", alignItems: "flex-start", gap: 6 }}>
              <div style={{ fontWeight: 600, fontSize: "13px" }}>
                该任务仍有未交付代码成果，确认后将永久删除隔离工作区与分支且不可恢复：
              </div>
              <ul style={{ margin: 0, paddingInlineStart: 18, fontSize: "12.5px", lineHeight: 1.55 }}>
                {undelivered.changedFileCount > 0 && <li>未交付改动文件：{undelivered.changedFileCount} 个</li>}
                {undelivered.hasUncommitted && undelivered.changedFileCount === 0 && <li>工作区存在未提交改动</li>}
                {undelivered.unmergedCommitCount > 0 && <li>任务分支存在 {undelivered.unmergedCommitCount} 个未合并提交</li>}
              </ul>
              {undelivered.changedFiles.length > 0 && (
                <div className="mono" style={{ fontSize: "11.5px", color: "var(--ink-secondary)", lineHeight: 1.5 }}>
                  {undelivered.changedFiles.slice(0, 5).join("、")}
                  {undelivered.changedFiles.length > 5 ? ` 等共 ${undelivered.changedFiles.length} 个文件` : ""}
                </div>
              )}
            </div>
          ) : (
            <p style={{ margin: 0, fontSize: "13.5px", color: "var(--ink-secondary)", lineHeight: 1.6 }}>
              {mode === "delete"
                ? "当前未检测到未交付的代码文件改动。删除后该任务记录与历史日志将从列表中移除。"
                : "当前未检测到未交付的代码文件改动。确认后将清理临时工作区并将任务标记为已取消。"}
            </p>
          )}

          {error && (
            <div className="delivery-bar rose" role="alert" style={{ fontSize: "12.5px" }}>
              {error}
            </div>
          )}
        </div>

        <div className="modal-footer">
          {hasUndelivered && (
            <button
              type="button"
              className="btn"
              disabled={submitting}
              onClick={() => onInspectChanges(task.id)}
            >
              <FileDiff size={14} aria-hidden="true" />
              <span>查看改动</span>
            </button>
          )}
          <div style={{ display: "inline-flex", gap: 8, marginInlineStart: "auto" }}>
            <button
              ref={cancelBtnRef}
              type="button"
              className="btn"
              disabled={submitting}
              onClick={onCancel}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={loading || submitting}
              onClick={onConfirm}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>{submitting ? "处理中…" : confirmLabel}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
