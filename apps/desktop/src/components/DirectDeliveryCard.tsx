import type { Task } from "@personal-agent/shared";
import { FileDiff, FlaskConical, FolderOpen, RotateCcw } from "lucide-react";
import type { TaskDetailPayload } from "../lib/client.ts";

interface DirectDeliveryCardProps {
  task: Task;
  directChanges: TaskDetailPayload["directChanges"];
  lastBlocked?: TaskDetailPayload["runs"][number];
  isRunning: boolean;
  isClosed: boolean;
  isStopUnconfirmed: boolean;
  verifying: boolean;
  canClearDrafts: boolean;
  onVerify: () => void;
  onOpenDiffPanel: () => void;
  onRequestUndo: () => void;
  onRequestClearDrafts: () => void;
}

export function DirectDeliveryCard({
  task,
  directChanges,
  lastBlocked,
  isRunning,
  isClosed,
  isStopUnconfirmed,
  verifying,
  canClearDrafts,
  onVerify,
  onOpenDiffPanel,
  onRequestUndo,
  onRequestClearDrafts,
}: DirectDeliveryCardProps) {
  const verifyStatus = directChanges?.verification;
  const verifyTone =
    verifyStatus === "verified_pass"
      ? "sage"
      : verifyStatus === "failed"
        ? "rose"
        : verifyStatus === "stale"
          ? "amber"
          : "";
  const verifyText =
    verifyStatus === "stale"
      ? "校验已失效"
      : verifyStatus === "verified_pass"
        ? "校验通过"
        : verifyStatus === "failed"
          ? "校验失败"
          : "未校验";

  return (
    <section className="surface-card" aria-label="直接开发交付">
      <div className="surface-card-head">
        <div className="surface-card-title">
          <FolderOpen size={15} style={{ color: "var(--blue)" }} aria-hidden="true" />
          <span>直接开发交付</span>
          <span className={`pill ${verifyTone}`}>{verifyText}</span>
        </div>
        <div className="delivery-bar-actions">
          {!!directChanges?.edits.length && (
            <button type="button" className="btn btn-ghost" onClick={onOpenDiffPanel}>
              <FileDiff size={13} aria-hidden="true" />
              <span>在 Diff 面板审阅</span>
            </button>
          )}
          {!isRunning && !isStopUnconfirmed && task.status !== "archived" && (
            <>
              <button type="button" className="btn btn-ghost" disabled={verifying} onClick={onVerify}>
                <FlaskConical size={13} aria-hidden="true" />
                <span>{verifying ? "校验中…" : "运行校验"}</span>
              </button>
              <button
                type="button"
                className="btn"
                disabled={verifying || !directChanges?.edits.length}
                onClick={onRequestUndo}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>撤销本次改动</span>
              </button>
            </>
          )}
        </div>
      </div>

      <div className="surface-card-meta">
        <span className="mono">{task.directRoot}</span>
        {task.targetBranch ? ` · 分支 ${task.targetBranch}` : ""}
      </div>

      {directChanges?.interrupted ? (
        <div className="delivery-bar rose" style={{ padding: "9px 12px", fontSize: "13px" }}>
          <strong>写入中断，请人工核对文件和恢复记录</strong>
        </div>
      ) : (
        <div style={{ fontSize: "13px", color: "var(--ink-secondary)" }}>
          {directChanges?.edits.length
            ? `本轮已写入 ${directChanges.edits.length} 个文件`
            : task.status === "accepted"
              ? "本轮已验收，文件保留在项目中"
              : "本轮暂无未验收的改动"}
          {task.status === "paused" && !directChanges?.draftCount && " · 暂无可恢复的草稿"}
        </div>
      )}

      {!!directChanges?.draftCount && (
        <details className="direct-diff-details">
          <summary>
            {directChanges.draftCount} 个未写入片段 · {directChanges.draftPaths?.length ?? 0} 个文件
          </summary>
          <div style={{ padding: "8px 10px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
            {!isClosed && (
              <div style={{ fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                继续时将提供全部片段索引，子代理可按需读取并复用。
              </div>
            )}
            {lastBlocked && (
              <div className="delivery-bar amber" style={{ padding: "8px 10px", fontSize: "12px" }}>
                最近一次受阻的交付消耗了 {lastBlocked.usage?.totalTokens?.toLocaleString()} Token（含缓存读取），重试会产生额外用量。
              </div>
            )}
            <div className="mono" style={{ display: "flex", flexDirection: "column", gap: 2, color: "var(--ink-secondary)" }}>
              {directChanges.draftPaths?.map((path) => (
                <div key={path}>{path}</div>
              ))}
            </div>
            {canClearDrafts && (
              <div>
                <button type="button" className="btn" onClick={onRequestClearDrafts}>
                  清除草稿
                </button>
              </div>
            )}
          </div>
        </details>
      )}

      {!!directChanges?.edits.length && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxBlockSize: "34vh", overflowY: "auto" }}>
          {directChanges.edits.map((e) => (
            <details key={e.path} className="direct-diff-details">
              <summary>{e.path} · 查看本次差异</summary>
              <div className="direct-diff-grid">
                <pre className="direct-diff-pane">
                  <span className="direct-diff-label">修改前</span>
                  {e.before ?? "（新文件）"}
                </pre>
                <pre className="direct-diff-pane">
                  <span className="direct-diff-label">修改后</span>
                  {e.after}
                </pre>
              </div>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}
