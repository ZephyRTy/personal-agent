import { useEffect, useMemo, useState } from "react";
import { ExternalLink, FlaskConical, RefreshCw, X } from "lucide-react";
import type { HarnessApiClient, TaskDetailPayload } from "../lib/client.ts";
import { friendlyMergeAdvice, friendlyVerificationLabel } from "../lib/labels.ts";
import { ConfirmDialog } from "./AppDialog.tsx";

interface ChangesPanelProps {
  client: HarnessApiClient;
  detail: TaskDetailPayload;
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onResize?: (width: number) => void;
  onResetWidth?: () => void;
}

interface ParsedFileDiff {
  filename: string;
  added: number;
  removed: number;
  body: string;
}

function splitDiffByFile(rawDiff: string): ParsedFileDiff[] {
  if (!rawDiff.trim()) return [];
  const chunks = rawDiff.split(/^diff --git /m).filter(Boolean);
  return chunks.map((chunk) => {
    const lines = chunk.split("\n");
    const header = lines[0] ?? "";
    const match = header.match(/b\/(.+)$/);
    const filename = match ? match[1].trim() : header.trim();
    let added = 0;
    let removed = 0;
    const bodyLines: string[] = [];
    for (const line of lines.slice(1)) {
      if (line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file mode")) {
        continue;
      }
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
      bodyLines.push(line);
    }
    return { filename, added, removed, body: bodyLines.join("\n").trim() };
  });
}

export function ChangesPanel({
  client,
  detail,
  defaultIde,
  onClose,
  onRefresh,
  onResize,
  onResetWidth,
}: ChangesPanelProps) {
  const { task, snapshots } = detail;
  const latestSnapshot = snapshots[0] ?? null;

  const [rawDiff, setRawDiff] = useState("");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [merging, setMerging] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyOutput, setVerifyOutput] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [failedVerifyConfirm, setFailedVerifyConfirm] = useState<"apply" | "merge" | null>(null);

  const handleVerify = async () => {
    setVerifying(true);
    setStatusMsg(null);
    try {
      const res = await client.verifyTask(task.id);
      setVerifyOutput(`$ ${res.command}\n${res.output || `(退出码 ${res.exitCode})`}`);
      await onRefresh();
    } catch (err: any) {
      setStatusMsg(err?.message ?? String(err));
    } finally {
      setVerifying(false);
    }
  };

  const loadSnapshotDiff = async (forceRefresh = false) => {
    if (!task.worktreePath && !latestSnapshot?.diffArtifactId) {
      setRawDiff("");
      return;
    }
    setLoading(true);
    setStatusMsg(null);
    try {
      if (forceRefresh || (!latestSnapshot && task.worktreePath)) {
        const captured = await client.captureSnapshot(task.id);
        setRawDiff(captured.fullDiff);
        await onRefresh();
      } else if (latestSnapshot?.diffArtifactId) {
        const res = await client.getArtifactContent(latestSnapshot.diffArtifactId);
        setRawDiff(res.content);
      }
    } catch (err: any) {
      setStatusMsg(err?.message ?? String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSnapshotDiff(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, latestSnapshot?.id]);

  const parsedFiles = useMemo(() => splitDiffByFile(rawDiff), [rawDiff]);
  const activeFile = useMemo(() => {
    if (parsedFiles.length === 0) return null;
    return parsedFiles.find((f) => f.filename === selectedFile) ?? parsedFiles[0];
  }, [parsedFiles, selectedFile]);

  const needsFailedVerifyConfirm =
    !detail.snapshotStale &&
    (latestSnapshot?.verificationStatus === "failed" || Boolean(task.progress?.verification.includes("失败")));

  const executeApply = async () => {
    setMerging(true);
    setStatusMsg(null);
    try {
      let snapId = latestSnapshot?.id;
      if (!snapId) {
        const captured = await client.captureSnapshot(task.id);
        snapId = captured.snapshot.id;
      }
      await client.applySnapshot(task.id, snapId);
      await onRefresh();
      onClose();
    } catch (err: any) {
      const reason = err?.payload?.applyResult?.reason as string | undefined;
      if (reason === "candidate_changed_since_review") {
        await loadSnapshotDiff(true);
      }
      setStatusMsg(friendlyMergeAdvice(reason, err?.payload?.applyResult?.detail ?? err?.message));
    } finally {
      setMerging(false);
    }
  };

  const handleApply = () => {
    if (needsFailedVerifyConfirm) {
      setFailedVerifyConfirm("apply");
      return;
    }
    void executeApply();
  };

  const executeMerge = async () => {
    setMerging(true);
    setStatusMsg(null);
    try {
      let snapId = latestSnapshot?.id;
      if (!snapId) {
        const captured = await client.captureSnapshot(task.id);
        snapId = captured.snapshot.id;
      }
      await client.mergeSnapshot(task.id, snapId);
      await onRefresh();
      onClose();
    } catch (err: any) {
      const reason = err?.payload?.mergeResult?.reason as string | undefined;
      if (reason === "candidate_changed_since_review") {
        await loadSnapshotDiff(true);
      }
      setStatusMsg(friendlyMergeAdvice(reason, err?.payload?.mergeResult?.detail ?? err?.message));
    } finally {
      setMerging(false);
    }
  };

  const handleMerge = () => {
    if (needsFailedVerifyConfirm) {
      setFailedVerifyConfirm("merge");
      return;
    }
    void executeMerge();
  };

  const isRunning = task.status === "running" || task.status === "needs_input";

  const handleStartResize = (e: React.MouseEvent) => {
    if (!onResize) return;
    e.preventDefault();
    const startX = e.clientX;
    const panelEl = (e.currentTarget.parentElement as HTMLElement | null);
    const startWidth = panelEl?.getBoundingClientRect().width ?? 400;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMouseMove = (ev: MouseEvent) => {
      const delta = startX - ev.clientX;
      onResize(startWidth + delta);
    };
    const onMouseUp = () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  return (
    <aside className="right-panel" aria-label="本次改动预览">
      {onResize && (
        <div
          className="right-panel-resizer"
          title="拖动调整宽度，双击恢复默认"
          onMouseDown={handleStartResize}
          onDoubleClick={onResetWidth}
        />
      )}
      <div className="right-panel-header">
        <h2 className="right-panel-title">
          本次改动 · {parsedFiles.length} 个文件
        </h2>
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          {task.worktreePath && (
            <button
              type="button"
              className="icon-btn"
              aria-label="刷新改动预览"
              disabled={loading}
              onClick={() => void loadSnapshotDiff(true)}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          )}
          <button type="button" className="icon-btn" aria-label="关闭改动面板" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="right-panel-scroll">
        {latestSnapshot && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span
              className={`pill ${
                detail.snapshotStale
                  ? "amber"
                  : task.progress?.verification.includes("失败")?"rose":latestSnapshot.verificationStatus === "verified_pass"
                    ? "sage"
                    : latestSnapshot.verificationStatus === "failed"
                      ? "rose"
                      : ""
              }`}
            >
              {detail.snapshotStale
                ? "历史验证（改动已变化，需复验）"
                : task.progress?.verification.includes("失败") ? "存在失败的检查" :
                    task.progress?.verification==="验证中" ? "验证中" : friendlyVerificationLabel(
                    latestSnapshot.verificationStatus,
                    latestSnapshot.verificationEvidence,
                    latestSnapshot.executorSelfReport
                  )}
            </span>
            {!isRunning && (
              <button
                type="button"
                className="btn btn-ghost"
                style={{ minBlockSize: 28, padding: "3px 9px", fontSize: "12px" }}
                disabled={verifying}
                onClick={() => void handleVerify()}
              >
                <FlaskConical size={12} aria-hidden="true" />
                <span>{verifying ? "校验中…" : "运行校验"}</span>
              </button>
            )}
          </div>
        )}

        {(verifyOutput || latestSnapshot?.verificationEvidence) && (
          <details open={latestSnapshot?.verificationStatus === "failed"}>
            <summary style={{ cursor: "pointer", fontSize: "12px", color: "var(--ink-muted)" }}>
              查看最近校验日志
            </summary>
            <pre className="terminal-mini" style={{ marginBlockStart: 6 }}>
              {verifyOutput ?? latestSnapshot?.verificationEvidence}
            </pre>
          </details>
        )}

        {statusMsg && (
          <div className="delivery-bar amber" style={{ padding: "10px 12px", fontSize: "12.5px" }}>
            {statusMsg}
          </div>
        )}

        {loading ? (
          <div style={{ fontSize: "13px", color: "var(--ink-muted)" }}>正在整理文件改动…</div>
        ) : parsedFiles.length === 0 ? (
          <div style={{ fontSize: "13px", color: "var(--ink-muted)", padding: "12px 2px" }}>
            目前还没有代码文件改动。助理修改文件后，这里会自动呈现可读差异。
          </div>
        ) : (
          <>
            <ul className="file-pill-list" role="list">
              {parsedFiles.map((f) => (
                <li key={f.filename}>
                  <button
                    type="button"
                    className={`file-pill-btn ${activeFile?.filename === f.filename ? "active" : ""}`}
                    onClick={() => setSelectedFile(f.filename)}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {f.filename}
                    </span>
                    <span style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
                      {f.added > 0 && <span style={{ color: "var(--sage)" }}>+{f.added}</span>}
                      {f.removed > 0 && <span style={{ color: "var(--rose)" }}>-{f.removed}</span>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>

            {activeFile && (
              <pre className="diff-surface">
                {activeFile.body.split("\n").map((line, idx) => {
                  if (line.startsWith("+")) {
                    return (
                      <span key={idx} className="diff-add">
                        {line}
                      </span>
                    );
                  }
                  if (line.startsWith("-")) {
                    return (
                      <span key={idx} className="diff-del">
                        {line}
                      </span>
                    );
                  }
                  if (line.startsWith("@@")) {
                    return (
                      <span key={idx} className="diff-hunk">
                        {line}
                      </span>
                    );
                  }
                  return <span key={idx}>{`${line}\n`}</span>;
                })}
              </pre>
            )}
          </>
        )}
      </div>

      <div className="right-panel-footer">
        <div className="right-panel-footer-meta">
          <span className="right-panel-branch" title={task.targetBranch ?? "目标分支"}>
            目标分支：<code className="md-inline-code">{task.targetBranch ?? "未指定"}</code>
          </span>
          {task.worktreePath && (
            <button
              type="button"
              className="btn btn-ghost right-panel-ide-btn"
              title="在 IDE 打开任务工作区"
              onClick={() => void client.openInIde(task.id, defaultIde)}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>IDE 打开</span>
            </button>
          )}
        </div>
        <div className="right-panel-footer-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={merging || isRunning || parsedFiles.length === 0 || task.status === "archived"}
            title="将改动直接应用到本地工作区，不自动生成 Git Commit"
            onClick={handleApply}
          >
            {merging ? "应用中…" : "应用改动（不提交）"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={merging || isRunning || parsedFiles.length === 0 || task.status === "archived"}
            title={`安全合并到 ${task.targetBranch ?? "目标分支"} 并生成一次本地 Commit`}
            onClick={handleMerge}
          >
            合并并提交
          </button>
        </div>
      </div>
      <ConfirmDialog
        open={failedVerifyConfirm !== null}
        title={failedVerifyConfirm === "merge" ? "校验未通过，仍要合并吗？" : "校验未通过，仍要应用吗？"}
        tone="amber"
        confirmLabel={failedVerifyConfirm === "merge" ? "仍然合并提交" : "仍然应用改动"}
        busy={merging}
        onCancel={() => setFailedVerifyConfirm(null)}
        onConfirm={() => {
          const action = failedVerifyConfirm;
          setFailedVerifyConfirm(null);
          if (action === "merge") void executeMerge();
          else if (action === "apply") void executeApply();
        }}
        description={
          <p>
            {failedVerifyConfirm === "merge"
              ? `最近一次项目校验失败，确定仍要合并到 ${task.targetBranch ?? "目标分支"} 并生成提交吗？`
              : "最近一次项目校验失败，确定仍要将改动应用到本地工作区吗？"}
          </p>
        }
      />
    </aside>
  );
}
