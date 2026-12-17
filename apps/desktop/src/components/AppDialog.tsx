import { useEffect, useRef, type ReactNode } from "react";
import { AlertTriangle, X } from "lucide-react";

export interface AppDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  tone?: "neutral" | "amber" | "danger";
  size?: "sm" | "md" | "lg";
  busy?: boolean;
  children: ReactNode;
  footer?: ReactNode;
}

export function AppDialog({
  open,
  onClose,
  title,
  tone = "neutral",
  size = "md",
  busy = false,
  children,
  footer,
}: AppDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!el.open) {
        el.showModal();
      }
    } else if (el.open) {
      el.close();
      triggerRef.current?.focus();
    }
  }, [open]);

  if (!open) return null;

  const iconColor =
    tone === "danger" ? "var(--rose)" : tone === "amber" ? "var(--amber)" : undefined;

  return (
    <dialog
      ref={dialogRef}
      className={`app-dialog app-dialog--${size}`}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) {
          onClose();
        }
      }}
    >
      <div className="app-dialog-inner">
        <div className="modal-header">
          <div className="app-dialog-heading">
            {iconColor && <AlertTriangle size={17} style={{ color: iconColor, flexShrink: 0 }} aria-hidden="true" />}
            <h2 className="modal-title">{title}</h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭弹窗"
            disabled={busy}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body">{children}</div>

        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </dialog>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "primary" | "amber" | "danger";
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "确认",
  cancelLabel = "取消",
  tone = "primary",
  busy = false,
  onCancel,
  onConfirm,
}: ConfirmDialogProps) {
  const confirmBtnClass =
    tone === "danger" ? "btn btn-danger" : "btn btn-primary";

  return (
    <AppDialog
      open={open}
      onClose={onCancel}
      title={title}
      tone={tone === "primary" ? "neutral" : tone}
      size="sm"
      busy={busy}
      footer={
        <div className="app-dialog-actions">
          <button type="button" className="btn" autoFocus disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button type="button" className={confirmBtnClass} disabled={busy} onClick={onConfirm}>
            {busy ? "处理中…" : confirmLabel}
          </button>
        </div>
      }
    >
      <div className="app-dialog-copy">{description}</div>
    </AppDialog>
  );
}
