import { useEffect, useMemo, useState } from "react";
import { ExternalLink, RefreshCw, X } from "lucide-react";
import type { HarnessApiClient, TaskDetailPayload } from "../lib/client.ts";
import { friendlyMergeAdvice } from "../lib/labels.ts";

interface ChangesPanelProps {
  client: HarnessApiClient;
  detail: TaskDetailPayload;
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onClose: () => void;
  onRefresh: () => Promise<void>;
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

export function ChangesPanel({ client, detail, defaultIde, onClose, onRefresh }: ChangesPanelProps) {
  const { task, snapshots } = detail;
  const latestSnapshot = snapshots[0] ?? null;

  const [rawDiff, setRawDiff] = useState("");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [merging, setMerging] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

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

  const handleApply = async () => {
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

  const handleMerge = async () => {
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

  const isRunning = task.status === "running" || task.status === "needs_input";

  return (
    <aside className="right-panel" aria-label="本次改动预览">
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
        <button
          type="button"
          className="btn btn-primary"
          style={{ flex: 1 }}
          disabled={merging || isRunning || parsedFiles.length === 0 || task.status === "archived"}
          title="将改动直接应用到本地工作区，不自动生成 Git Commit"
          onClick={() => void handleApply()}
        >
          {merging ? "应用中…" : "应用改动"}
        </button>
        <button
          type="button"
          className="btn"
          disabled={merging || isRunning || parsedFiles.length === 0 || task.status === "archived"}
          title="安全合并到目标分支并生成一次本地 Commit"
          onClick={() => void handleMerge()}
        >
          合并提交
        </button>
        {task.worktreePath && (
          <button
            type="button"
            className="btn btn-ghost"
            style={{ paddingInline: 8 }}
            title="在 IDE 打开"
            onClick={() => void client.openInIde(task.id, defaultIde)}
          >
            <ExternalLink size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </aside>
  );
}
