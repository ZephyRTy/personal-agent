import { preferences } from "../lib/preferences.ts";
import { useEffect, useMemo, useState } from "react";
import type { Project } from "@personal-agent/shared";
import {
  Check,
  Columns2,
  Copy,
  ExternalLink,
  FileDiff,
  FlaskConical,
  Maximize2,
  Minimize2,
  RefreshCw,
  RotateCcw,
  Rows2,
  Search,
  WrapText,
  X,
} from "lucide-react";
import type { HarnessApiClient, ProjectDiffPayload, TaskDetailPayload } from "../lib/client.ts";
import {
  buildDirectDiffFiles,
  buildSplitPairs,
  parseUnifiedDiff,
  type DiffFile,
  type DiffRow,
} from "../lib/diff-parser.ts";
import { friendlyMergeAdvice, friendlyVerificationLabel } from "../lib/labels.ts";
import { pushToast } from "../lib/toast.ts";
import { ConfirmDialog } from "./AppDialog.tsx";
import "./diff-panel.css";

export type DiffSourceMode = "task" | "workspace";
type DiffViewMode = "unified" | "split";

const STORAGE_DIFF_VIEW = "harness.diffViewMode";
const STORAGE_DIFF_WRAP = "harness.diffWrap";

interface DiffPanelProps {
  client: HarnessApiClient;
  activeProject: Project | null;
  taskDetail: TaskDetailPayload | null;
  sourceMode: DiffSourceMode;
  onChangeSourceMode: (mode: DiffSourceMode) => void;
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  isWide: boolean;
  onToggleWide: () => void;
  onClose: () => void;
  onRefreshTask?: () => Promise<void>;
  onResize?: (width: number) => void;
  onResetWidth?: () => void;
}

function splitPath(filename: string): { base: string; dir: string } {
  const idx = filename.lastIndexOf("/");
  if (idx === -1) return { base: filename, dir: "" };
  return { base: filename.slice(idx + 1), dir: filename.slice(0, idx) };
}

function renderStatBars(added: number, removed: number) {
  const total = added + removed;
  if (total === 0) return null;
  const slots = 5;
  const addSlots = Math.min(slots, added > 0 ? Math.max(1, Math.round((added / total) * slots)) : 0);
  const delSlots = Math.min(slots - addSlots, removed > 0 ? Math.max(1, Math.round((removed / total) * slots)) : 0);
  return (
    <span className="diff-stat-bars" aria-hidden="true">
      {Array.from({ length: slots }, (_, i) => {
        const cls =
          i < addSlots ? "diff-stat-bar diff-stat-bar--add" : i < addSlots + delSlots ? "diff-stat-bar diff-stat-bar--del" : "diff-stat-bar";
        return <span key={i} className={cls} />;
      })}
    </span>
  );
}

function renderRowContent(row: DiffRow) {
  if (!row.segments || row.segments.length === 0) {
    return row.content || " ";
  }
  const hlClass = row.type === "add" ? "diff-hl-add" : row.type === "del" ? "diff-hl-del" : "";
  return row.segments.map((seg, i) =>
    seg.changed && hlClass ? (
      <span key={i} className={hlClass}>
        {seg.text}
      </span>
    ) : (
      <span key={i}>{seg.text}</span>
    )
  );
}

export function DiffPanel({
  client,
  activeProject,
  taskDetail,
  sourceMode,
  onChangeSourceMode,
  defaultIde,
  isWide,
  onToggleWide,
  onClose,
  onRefreshTask,
  onResize,
  onResetWidth,
}: DiffPanelProps) {
  const [viewMode, setViewMode] = useState<DiffViewMode>(() =>
    preferences.getItem(STORAGE_DIFF_VIEW) === "split" ? "split" : "unified"
  );
  const [wrapLines, setWrapLines] = useState<boolean>(() => preferences.getItem(STORAGE_DIFF_WRAP) === "1");
  const [fileQuery, setFileQuery] = useState("");
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const [rawTaskDiff, setRawTaskDiff] = useState("");
  const [workspaceDiff, setWorkspaceDiff] = useState<ProjectDiffPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [merging, setMerging] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyOutput, setVerifyOutput] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<"apply" | "merge" | "undo_direct" | null>(null);

  useEffect(() => {
    preferences.setItem(STORAGE_DIFF_VIEW, viewMode);
  }, [viewMode]);

  useEffect(() => {
    preferences.setItem(STORAGE_DIFF_WRAP, wrapLines ? "1" : "0");
  }, [wrapLines]);

  const hasTaskContext = Boolean(taskDetail);
  const effectiveSource: DiffSourceMode = hasTaskContext && sourceMode === "task" ? "task" : "workspace";
  const task = effectiveSource === "task" ? taskDetail?.task ?? null : null;
  const latestSnapshot = effectiveSource === "task" ? taskDetail?.snapshots[0] ?? null : null;
  const isDirectTask = Boolean(task?.directRoot);
  const isTaskRunning = Boolean(task && (task.status === "running" || task.status === "needs_input"));

  const loadTaskSnapshotDiff = async (forceRefresh = false) => {
    if (!task || task.directRoot) {
      setRawTaskDiff("");
      return;
    }
    if (!task.worktreePath && !latestSnapshot?.diffArtifactId) {
      setRawTaskDiff("");
      return;
    }
    setLoading(true);
    setStatusMsg(null);
    try {
      if (forceRefresh || (!latestSnapshot && task.worktreePath)) {
        const captured = await client.captureSnapshot(task.id);
        setRawTaskDiff(captured.fullDiff);
        await onRefreshTask?.();
      } else if (latestSnapshot?.diffArtifactId) {
        const res = await client.getArtifactContent(latestSnapshot.diffArtifactId);
        setRawTaskDiff(res.content);
      }
    } catch (err: any) {
      setStatusMsg(err?.message ?? String(err));
    } finally {
      setLoading(false);
    }
  };

  const loadWorkspaceDiff = async () => {
    if (!activeProject) {
      setWorkspaceDiff(null);
      return;
    }
    setLoading(true);
    setStatusMsg(null);
    try {
      const res = await client.getProjectDiff(activeProject.id);
      setWorkspaceDiff(res);
    } catch (err: any) {
      setStatusMsg(err?.message ?? String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setStatusMsg(null);
    setVerifyOutput(null);
    if (effectiveSource === "task") {
      if (!isDirectTask) void loadTaskSnapshotDiff(false);
    } else {
      void loadWorkspaceDiff();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveSource, task?.id, latestSnapshot?.id, isDirectTask, activeProject?.id]);

  const parsedFiles = useMemo<DiffFile[]>(() => {
    if (effectiveSource === "workspace") {
      return parseUnifiedDiff(workspaceDiff?.fullDiff ?? "");
    }
    if (isDirectTask) {
      return buildDirectDiffFiles(taskDetail?.directChanges?.edits ?? []);
    }
    return parseUnifiedDiff(rawTaskDiff);
  }, [effectiveSource, workspaceDiff?.fullDiff, isDirectTask, taskDetail?.directChanges?.edits, rawTaskDiff]);

  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return parsedFiles;
    return parsedFiles.filter((f) => f.filename.toLowerCase().includes(q));
  }, [parsedFiles, fileQuery]);

  const activeFile = useMemo(() => {
    if (filteredFiles.length === 0) return null;
    return filteredFiles.find((f) => f.filename === selectedFile) ?? filteredFiles[0];
  }, [filteredFiles, selectedFile]);

  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const f of parsedFiles) {
      added += f.added;
      removed += f.removed;
    }
    return { added, removed };
  }, [parsedFiles]);

  const handleRefresh = () => {
    if (effectiveSource === "workspace") {
      void loadWorkspaceDiff();
    } else if (isDirectTask) {
      void onRefreshTask?.();
    } else {
      void loadTaskSnapshotDiff(true);
    }
  };

  const handleVerify = async () => {
    if (!task) return;
    setVerifying(true);
    setStatusMsg(null);
    try {
      const res = await client.verifyTask(task.id);
      setVerifyOutput(`$ ${res.command}\n${res.output || `(退出码 ${res.exitCode})`}`);
      await onRefreshTask?.();
      pushToast(
        res.verificationStatus === "verified_pass" ? "sage" : "rose",
        friendlyVerificationLabel(res.verificationStatus, res.snapshot?.verificationEvidence)
      );
    } catch (err: any) {
      setStatusMsg(err?.message ?? String(err));
    } finally {
      setVerifying(false);
    }
  };

  const needsFailedVerifyConfirm = Boolean(
    task &&
      taskDetail &&
      !taskDetail.snapshotStale &&
      (latestSnapshot?.verificationStatus === "failed" || Boolean(task.progress?.verification.includes("失败")))
  );

  const executeApply = async () => {
    if (!task) return;
    setMerging(true);
    setStatusMsg(null);
    try {
      let snapId = latestSnapshot?.id;
      if (!snapId) {
        const captured = await client.captureSnapshot(task.id);
        snapId = captured.snapshot.id;
      }
      await client.applySnapshot(task.id, snapId);
      await onRefreshTask?.();
      pushToast("sage", "已将改动应用到本地工作区（未自动 commit）。");
      onClose();
    } catch (err: any) {
      const reason = err?.payload?.applyResult?.reason as string | undefined;
      if (reason === "candidate_changed_since_review") {
        await loadTaskSnapshotDiff(true);
      }
      setStatusMsg(friendlyMergeAdvice(reason, err?.payload?.applyResult?.detail ?? err?.message));
    } finally {
      setMerging(false);
    }
  };

  const executeMerge = async () => {
    if (!task) return;
    setMerging(true);
    setStatusMsg(null);
    try {
      let snapId = latestSnapshot?.id;
      if (!snapId) {
        const captured = await client.captureSnapshot(task.id);
        snapId = captured.snapshot.id;
      }
      await client.mergeSnapshot(task.id, snapId);
      await onRefreshTask?.();
      pushToast("sage", `已合并并提交到 ${task.targetBranch ?? "目标分支"}。`);
      onClose();
    } catch (err: any) {
      const reason = err?.payload?.mergeResult?.reason as string | undefined;
      if (reason === "candidate_changed_since_review") {
        await loadTaskSnapshotDiff(true);
      }
      setStatusMsg(friendlyMergeAdvice(reason, err?.payload?.mergeResult?.detail ?? err?.message));
    } finally {
      setMerging(false);
    }
  };

  const executeUndoDirect = async () => {
    if (!task) return;
    setMerging(true);
    setStatusMsg(null);
    try {
      await client.undoDirect(task.id);
      await onRefreshTask?.();
      pushToast("sage", "已撤销本轮未验收的直接改动。");
    } catch (err: any) {
      setStatusMsg(err?.message ?? String(err));
    } finally {
      setMerging(false);
    }
  };

  const handleOpenIde = async () => {
    try {
      if (effectiveSource === "task" && task) {
        await client.openInIde(task.id, defaultIde);
      } else if (activeProject) {
        await client.openProjectInIde(activeProject.id, defaultIde);
      }
    } catch (err: any) {
      pushToast("rose", err?.message ?? String(err));
    }
  };

  const handleStartResize = (e: React.MouseEvent) => {
    if (!onResize) return;
    e.preventDefault();
    const startX = e.clientX;
    const panelEl = e.currentTarget.parentElement as HTMLElement | null;
    const startWidth = panelEl?.getBoundingClientRect().width ?? 420;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMouseMove = (ev: MouseEvent) => {
      onResize(startWidth + (startX - ev.clientX));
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

  const handleCopyPath = async () => {
    if (!activeFile) return;
    try {
      await navigator.clipboard.writeText(activeFile.filename);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1400);
    } catch {
      // ignore clipboard errors
    }
  };

  const directVerifyStatus = taskDetail?.directChanges?.verification;

  return (
    <aside className="right-panel diff-panel" aria-label="独立 Diff 审阅面板">
      {onResize && (
        <div
          className="right-panel-resizer"
          title="拖动调整宽度，双击恢复默认"
          onMouseDown={handleStartResize}
          onDoubleClick={onResetWidth}
        />
      )}

      <div className="diff-panel-header">
        <div className="diff-panel-header-top">
          <div className="diff-panel-title-wrap">
            <FileDiff size={14} style={{ color: "var(--ink-secondary)", flexShrink: 0 }} aria-hidden="true" />
            <h2 className="right-panel-title">
              Diff · {parsedFiles.length} 个文件
            </h2>
            {parsedFiles.length > 0 && (
              <span className="diff-panel-totals">
                {totals.added > 0 && <span style={{ color: "var(--sage)" }}>+{totals.added}</span>}
                {totals.removed > 0 && <span style={{ color: "var(--rose)" }}>-{totals.removed}</span>}
              </span>
            )}
          </div>

          <div className="diff-panel-toolbar-group">
            <button
              type="button"
              className={`icon-btn diff-icon-toggle ${wrapLines ? "active" : ""}`}
              title={wrapLines ? "关闭软换行" : "开启软换行"}
              aria-label="切换软换行"
              onClick={() => setWrapLines((v) => !v)}
            >
              <WrapText size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn diff-icon-toggle"
              aria-label="刷新 Diff"
              title="刷新改动"
              disabled={loading}
              onClick={handleRefresh}
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`icon-btn diff-icon-toggle ${isWide ? "active" : ""}`}
              aria-label={isWide ? "退出宽屏审阅" : "宽屏双栏审阅"}
              title={isWide ? "恢复常规宽度" : "宽屏双栏审阅"}
              onClick={onToggleWide}
            >
              {isWide ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="icon-btn diff-icon-toggle"
              aria-label="关闭改动面板"
              title="关闭 Diff 面板 (⌘.)"
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="diff-panel-header-controls">
          {hasTaskContext && activeProject ? (
            <div className="diff-mini-segment" role="tablist" aria-label="Diff 来源">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveSource === "task"}
                className={`diff-mini-seg-btn ${effectiveSource === "task" ? "active" : ""}`}
                onClick={() => onChangeSourceMode("task")}
              >
                当前任务
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveSource === "workspace"}
                className={`diff-mini-seg-btn ${effectiveSource === "workspace" ? "active" : ""}`}
                onClick={() => onChangeSourceMode("workspace")}
              >
                本地工作区
              </button>
            </div>
          ) : (
            <span style={{ fontSize: "12px", color: "var(--ink-secondary)" }}>
              {activeProject ? `${activeProject.name} · 本地工作区` : "未选择项目"}
            </span>
          )}

          <div className="diff-mini-segment" role="tablist" aria-label="Diff 显示模式">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "unified"}
              className={`diff-mini-seg-btn ${viewMode === "unified" ? "active" : ""}`}
              title="上下合并视图"
              onClick={() => setViewMode("unified")}
            >
              <Rows2 size={11} aria-hidden="true" />
              <span>Unified</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "split"}
              className={`diff-mini-seg-btn ${viewMode === "split" ? "active" : ""}`}
              title="左右对照视图"
              onClick={() => setViewMode("split")}
            >
              <Columns2 size={11} aria-hidden="true" />
              <span>Split</span>
            </button>
          </div>
        </div>
      </div>

      {/* Contextual status / verification strip */}
      {(effectiveSource === "task" && (latestSnapshot || isDirectTask)) || statusMsg || workspaceDiff?.truncated ? (
        <div className="diff-status-strip">
          {effectiveSource === "task" && !isDirectTask && latestSnapshot && task && taskDetail && (
            <div className="diff-status-row">
              <span
                className={`pill ${
                  taskDetail.snapshotStale
                    ? "amber"
                    : task.progress?.verification.includes("失败")
                      ? "rose"
                      : latestSnapshot.verificationStatus === "verified_pass"
                        ? "sage"
                        : latestSnapshot.verificationStatus === "failed"
                          ? "rose"
                          : ""
                }`}
              >
                {taskDetail.snapshotStale
                  ? "历史验证（改动已变化，需复验）"
                  : task.progress?.verification.includes("失败")
                    ? "存在失败的检查"
                    : task.progress?.verification === "验证中"
                      ? "验证中"
                      : friendlyVerificationLabel(
                          latestSnapshot.verificationStatus,
                          latestSnapshot.verificationEvidence,
                          latestSnapshot.executorSelfReport
                        )}
              </span>
              {!isTaskRunning && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ minBlockSize: 26, padding: "2px 8px", fontSize: "12px" }}
                  disabled={verifying}
                  onClick={() => void handleVerify()}
                >
                  <FlaskConical size={12} aria-hidden="true" />
                  <span>{verifying ? "校验中…" : "运行校验"}</span>
                </button>
              )}
            </div>
          )}

          {effectiveSource === "task" && isDirectTask && task && (
            <div className="diff-status-row">
              <span
                className={`pill ${
                  directVerifyStatus === "verified_pass"
                    ? "sage"
                    : directVerifyStatus === "failed"
                      ? "rose"
                      : directVerifyStatus === "stale"
                        ? "amber"
                        : ""
                }`}
              >
                {directVerifyStatus === "verified_pass"
                  ? "校验通过"
                  : directVerifyStatus === "failed"
                    ? "校验失败"
                    : directVerifyStatus === "stale"
                      ? "校验已失效"
                      : "未校验"}
              </span>
              {!isTaskRunning && task.status !== "archived" && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ minBlockSize: 26, padding: "2px 8px", fontSize: "12px" }}
                  disabled={verifying}
                  onClick={() => void handleVerify()}
                >
                  <FlaskConical size={12} aria-hidden="true" />
                  <span>{verifying ? "校验中…" : "运行校验"}</span>
                </button>
              )}
            </div>
          )}

          {effectiveSource === "task" && (verifyOutput || latestSnapshot?.verificationEvidence) && (
            <details open={latestSnapshot?.verificationStatus === "failed"}>
              <summary style={{ cursor: "pointer", fontSize: "11.5px", color: "var(--ink-muted)" }}>
                查看最近校验日志
              </summary>
              <pre className="terminal-mini" style={{ marginBlockStart: 6 }}>
                {verifyOutput ?? latestSnapshot?.verificationEvidence}
              </pre>
            </details>
          )}

          {workspaceDiff?.truncated && effectiveSource === "workspace" && (
            <div style={{ fontSize: "12px", color: "var(--amber)" }}>
              本地工作区改动超过 2 MB，已截断显示前段内容。
            </div>
          )}

          {statusMsg && (
            <div className="delivery-bar amber" style={{ padding: "8px 10px", fontSize: "12px" }}>
              {statusMsg}
            </div>
          )}
        </div>
      ) : null}

      {/* Main Adaptive Diff Body */}
      <div className="diff-body">
        {loading ? (
          <div className="diff-empty-state" style={{ inlineSize: "100%" }}>
            <span>正在读取文件差异…</span>
          </div>
        ) : effectiveSource === "workspace" && activeProject && !activeProject.isGitRepo ? (
          <div className="diff-empty-state" style={{ inlineSize: "100%" }}>
            <FileDiff size={20} aria-hidden="true" />
            <span>「{activeProject.name}」为普通目录（非 Git 仓库）</span>
            <span style={{ fontSize: "12px" }}>打开直接开发任务可查看该任务的文件改动差异。</span>
          </div>
        ) : parsedFiles.length === 0 ? (
          <div className="diff-empty-state" style={{ inlineSize: "100%" }}>
            <FileDiff size={20} aria-hidden="true" />
            <span>
              {effectiveSource === "workspace"
                ? "本地工作区干净，暂无未提交改动"
                : "当前任务暂无代码文件改动"}
            </span>
          </div>
        ) : (
          <>
            {/* File List / Navigation Pane */}
            <div className="diff-files-pane">
              {parsedFiles.length > 4 && (
                <div className="diff-files-search-wrap">
                  <Search size={12} style={{ color: "var(--ink-muted)", flexShrink: 0 }} aria-hidden="true" />
                  <input
                    type="text"
                    className="diff-files-search"
                    placeholder="过滤文件名…"
                    value={fileQuery}
                    onChange={(e) => setFileQuery(e.target.value)}
                  />
                  {fileQuery && (
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ inlineSize: 18, blockSize: 18 }}
                      aria-label="清空过滤"
                      onClick={() => setFileQuery("")}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}

              <div className="diff-files-scroll">
                <ul className="file-pill-list" role="list">
                  {filteredFiles.map((f) => {
                    const { base, dir } = splitPath(f.filename);
                    const isActive = activeFile?.filename === f.filename;
                    return (
                      <li key={f.filename}>
                        <button
                          type="button"
                          className={`diff-file-item ${isActive ? "active" : ""}`}
                          title={f.filename}
                          onClick={() => setSelectedFile(f.filename)}
                        >
                          <span className={`diff-status-badge diff-status-badge--${f.status}`}>{f.status}</span>
                          <span className="diff-file-name-col">
                            <span className="diff-file-base">{base}</span>
                            {dir && <span className="diff-file-dir">{dir}</span>}
                          </span>
                          <span className="diff-file-stats">
                            {f.added > 0 && <span style={{ color: "var(--sage)" }}>+{f.added}</span>}
                            {f.removed > 0 && <span style={{ color: "var(--rose)" }}>-{f.removed}</span>}
                            {renderStatBars(f.added, f.removed)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </div>

            {/* Code Viewport Pane */}
            <div className="diff-code-pane">
              {activeFile ? (
                <>
                  <div className="diff-file-bar">
                    <div className="diff-file-bar-path" title={activeFile.filename}>
                      <span className={`diff-status-badge diff-status-badge--${activeFile.status}`}>
                        {activeFile.status}
                      </span>
                      <span>
                        {activeFile.oldFilename ? `${activeFile.oldFilename} → ${activeFile.filename}` : activeFile.filename}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ minBlockSize: 24, padding: "2px 7px", fontSize: "11.5px", flexShrink: 0 }}
                      onClick={() => void handleCopyPath()}
                    >
                      {copiedPath ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                      <span>{copiedPath ? "已复制" : "复制路径"}</span>
                    </button>
                  </div>

                  <div className={`diff-viewport-scroll ${wrapLines ? "is-wrapped" : ""}`}>
                    {activeFile.isBinary ? (
                      <div className="diff-empty-state">二进制或超大文件，已略过内容预览</div>
                    ) : activeFile.hunks.length === 0 ? (
                      <div className="diff-empty-state">该文件仅有权限/重命名变化，无文本行差异</div>
                    ) : viewMode === "unified" ? (
                      <table className="diff-table">
                        <tbody>
                          {activeFile.hunks.map((hunk, hIdx) => (
                            <FragmentHunkUnified key={hIdx} hunk={hunk} />
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <table className="diff-table diff-table--split">
                        <colgroup>
                          <col style={{ inlineSize: 40 }} />
                          <col style={{ inlineSize: "calc(50% - 40px)" }} />
                          <col style={{ inlineSize: 40 }} />
                          <col style={{ inlineSize: "calc(50% - 40px)" }} />
                        </colgroup>
                        <tbody>
                          {activeFile.hunks.map((hunk, hIdx) => (
                            <FragmentHunkSplit key={hIdx} hunk={hunk} />
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                </>
              ) : (
                <div className="diff-empty-state">未找到匹配「{fileQuery}」的改动文件</div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Contextual Footer */}
      {effectiveSource === "task" && task && !isDirectTask ? (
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
                onClick={() => void handleOpenIde()}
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
              disabled={merging || isTaskRunning || parsedFiles.length === 0 || task.status === "archived"}
              title="将改动直接应用到本地工作区，不自动生成 Git Commit"
              onClick={() => (needsFailedVerifyConfirm ? setConfirmAction("apply") : void executeApply())}
            >
              {merging ? "应用中…" : "应用改动（不提交）"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={merging || isTaskRunning || parsedFiles.length === 0 || task.status === "archived"}
              title={`安全合并到 ${task.targetBranch ?? "目标分支"} 并生成一次本地 Commit`}
              onClick={() => (needsFailedVerifyConfirm ? setConfirmAction("merge") : void executeMerge())}
            >
              合并并提交
            </button>
          </div>
        </div>
      ) : effectiveSource === "task" && task && isDirectTask ? (
        <div className="right-panel-footer">
          <div className="right-panel-footer-meta">
            <span className="right-panel-branch" title={task.directRoot ?? ""}>
              直接开发 · <code className="md-inline-code">{task.targetBranch ?? "原目录"}</code>
            </span>
            <button
              type="button"
              className="btn btn-ghost right-panel-ide-btn"
              onClick={() => void handleOpenIde()}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>IDE 打开</span>
            </button>
          </div>
          {!isTaskRunning && task.status !== "archived" && (
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="btn"
                style={{ flex: 1 }}
                disabled={merging || verifying || parsedFiles.length === 0}
                onClick={() => setConfirmAction("undo_direct")}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>撤销本轮改动</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="right-panel-footer">
          <div className="right-panel-footer-meta">
            <span className="right-panel-branch" title={activeProject?.rootPath ?? ""}>
              分支：<code className="md-inline-code">{workspaceDiff?.branch ?? activeProject?.defaultBranch ?? "—"}</code>
            </span>
            {activeProject && (
              <button
                type="button"
                className="btn btn-ghost right-panel-ide-btn"
                title="在 IDE 打开当前项目"
                onClick={() => void handleOpenIde()}
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>IDE 打开</span>
              </button>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmAction !== null}
        title={
          confirmAction === "undo_direct"
            ? "撤销本轮未验收的改动？"
            : confirmAction === "merge"
              ? "校验未通过，仍要合并吗？"
              : "校验未通过，仍要应用吗？"
        }
        tone="amber"
        confirmLabel={
          confirmAction === "undo_direct"
            ? "确认撤销"
            : confirmAction === "merge"
              ? "仍然合并提交"
              : "仍然应用改动"
        }
        busy={merging}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const act = confirmAction;
          setConfirmAction(null);
          if (act === "apply") void executeApply();
          else if (act === "merge") void executeMerge();
          else if (act === "undo_direct") void executeUndoDirect();
        }}
        description={
          <p>
            {confirmAction === "undo_direct"
              ? "已验收的成果会保留。若文件期间有外部修改，撤销将自动停止以保护本地内容。"
              : confirmAction === "merge"
                ? `最近一次项目校验失败，确定仍要合并到 ${task?.targetBranch ?? "目标分支"} 并生成提交吗？`
                : "最近一次项目校验失败，确定仍要将改动应用到本地工作区吗？"}
          </p>
        }
      />
    </aside>
  );
}

function FragmentHunkUnified({ hunk }: { hunk: DiffFile["hunks"][number] }) {
  return (
    <>
      <tr className="diff-hunk-row">
        <td colSpan={4}>{hunk.header}</td>
      </tr>
      {hunk.rows.map((row, idx) => (
        <tr key={idx} className={row.type === "add" ? "diff-row--add" : row.type === "del" ? "diff-row--del" : ""}>
          <td className="diff-gutter">{row.oldLine ?? ""}</td>
          <td className="diff-gutter">{row.newLine ?? ""}</td>
          <td className="diff-sign">{row.type === "add" ? "+" : row.type === "del" ? "-" : ""}</td>
          <td className="diff-cell">{renderRowContent(row)}</td>
        </tr>
      ))}
    </>
  );
}

function FragmentHunkSplit({ hunk }: { hunk: DiffFile["hunks"][number] }) {
  const pairs = useMemo(() => buildSplitPairs(hunk), [hunk]);
  return (
    <>
      <tr className="diff-hunk-row">
        <td colSpan={4}>{hunk.header}</td>
      </tr>
      {pairs.map((pair, idx) => {
        const leftCls = pair.left?.type === "del" ? "diff-row--del" : !pair.left ? "diff-split-empty" : "";
        const rightCls = pair.right?.type === "add" ? "diff-row--add" : !pair.right ? "diff-split-empty" : "";
        return (
          <tr key={idx}>
            <td className={`diff-gutter ${leftCls}`}>{pair.left?.oldLine ?? ""}</td>
            <td className={`diff-cell ${leftCls}`}>{pair.left ? renderRowContent(pair.left) : ""}</td>
            <td className={`diff-gutter diff-split-divider ${rightCls}`}>{pair.right?.newLine ?? ""}</td>
            <td className={`diff-cell ${rightCls}`}>{pair.right ? renderRowContent(pair.right) : ""}</td>
          </tr>
        );
      })}
    </>
  );
}
