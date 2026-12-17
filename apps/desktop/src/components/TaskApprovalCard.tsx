import { useState } from "react";
import type { PermissionDecision } from "@personal-agent/shared";
import { Terminal } from "lucide-react";
import type { TaskDetailPayload } from "../lib/client.ts";

interface TaskApprovalCardProps {
  approval: TaskDetailPayload["approvals"][number];
  reason?: string;
  resolving: boolean;
  onOpenTerminal: () => void;
  onResolve: (approvalId: string, runId: string, decision: PermissionDecision, reason?: string) => Promise<void>;
}

const KEY_LABELS: Record<string, string> = {
  command: "命令",
  cmd: "命令",
  path: "路径",
  filePath: "文件",
  file: "文件",
  cwd: "目录",
  workdir: "目录",
  url: "地址",
};

function extractReadableEntries(args: Record<string, unknown>): Array<{ label: string; value: string }> {
  const entries: Array<{ label: string; value: string }> = [];
  for (const [k, v] of Object.entries(args)) {
    const label = KEY_LABELS[k];
    if (!label || v == null || v === "") continue;
    const text = Array.isArray(v) ? v.join(" ") : typeof v === "string" ? v : JSON.stringify(v);
    if (text) entries.push({ label, value: text });
  }
  return entries.slice(0, 4);
}

export function TaskApprovalCard({
  approval,
  reason,
  resolving,
  onOpenTerminal,
  onResolve,
}: TaskApprovalCardProps) {
  const [rejectReason, setRejectReason] = useState("");
  const [showRejectInput, setShowRejectInput] = useState(false);

  const argKeys = Object.keys(approval.toolArgs);
  const highlights = extractReadableEntries(approval.toolArgs);

  return (
    <section className="approval-box" aria-live="polite">
      <div className="approval-title">
        <span>需要你的确认：{approval.toolSummary}</span>
        <button
          type="button"
          className="btn btn-ghost"
          style={{ fontSize: "12px", minBlockSize: 26, padding: "2px 8px" }}
          onClick={onOpenTerminal}
        >
          <Terminal size={12} aria-hidden="true" />
          <span>在终端查看</span>
        </button>
      </div>

      {reason && <p className="approval-reason">{reason}</p>}

      {highlights.length > 0 && (
        <div className="approval-summary-kv">
          {highlights.map((item) => (
            <div key={item.label} className="approval-kv-row">
              <span className="approval-kv-key">{item.label}</span>
              <span className="approval-kv-val">{item.value}</span>
            </div>
          ))}
        </div>
      )}

      {/* Primary decision buttons ALWAYS above raw JSON so they stay above the fold */}
      <div className="approval-actions-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={resolving}
          onClick={() => void onResolve(approval.id, approval.runId, "allow_once")}
        >
          允许这次
        </button>
        <button
          type="button"
          className="btn"
          disabled={resolving}
          title="仅在当前任务内自动放行同类安全操作，换任务或重启后自动失效"
          onClick={() => void onResolve(approval.id, approval.runId, "allow_for_task")}
        >
          本任务放行同类
        </button>
        <button
          type="button"
          className="btn"
          disabled={resolving}
          onClick={() =>
            void onResolve(approval.id, approval.runId, "reject_once", rejectReason.trim() || undefined)
          }
        >
          拒绝这次
        </button>
        {!showRejectInput && (
          <button
            type="button"
            className="btn btn-ghost"
            style={{ fontSize: "12px", marginInlineStart: "auto" }}
            onClick={() => setShowRejectInput(true)}
          >
            附加拒绝意见
          </button>
        )}
      </div>

      {showRejectInput && (
        <input
          type="text"
          className="field-input"
          style={{ fontSize: "12.5px" }}
          autoFocus
          placeholder="拒绝时填写修正意见（例如：别跑全量测试，只跑单元测试），填完后点击「拒绝这次」"
          value={rejectReason}
          onChange={(e) => setRejectReason(e.target.value)}
        />
      )}

      {argKeys.length > 0 && (
        <details className="approval-raw-details">
          <summary>查看原始参数（{argKeys.length} 项）</summary>
          <pre className="approval-code">{JSON.stringify(approval.toolArgs, null, 2)}</pre>
        </details>
      )}
    </section>
  );
}
