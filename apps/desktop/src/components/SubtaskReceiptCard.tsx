import { useState } from "react";
import type { CommandRouteResult, Task } from "@personal-agent/shared";
import { ArrowUpRight, ChevronDown, ChevronRight, ChevronUp, FileDiff } from "lucide-react";
import { formatProgressSummary } from "../lib/format-progress.ts";
import { friendlyExecutorName, friendlyStatusLabel, statusTone } from "../lib/labels.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";

type TaskCreatedResult = Extract<CommandRouteResult, { action: "task_created" }>;

interface SubtaskReceiptCardProps {
  result: TaskCreatedResult;
  liveTask: Task | null;
  canAttach: boolean;
  canDevelopFromResult: boolean;
  receiptActionLabel: string;
  onAttachTask: (task: Task) => void;
  onOpenTask: (taskId: string) => void;
  onDevelopFromResult: () => void;
}

function formatCompactTokens(total: number): string {
  if (!Number.isFinite(total)) return "0";
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (total >= 10_000) return `${(total / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return total.toLocaleString();
}

function splitFilePath(filePath: string): { dir: string; base: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: filePath };
  const parent = filePath.slice(0, idx);
  const lastDirIdx = parent.lastIndexOf("/");
  const shortDir = lastDirIdx >= 0 ? parent.slice(lastDirIdx + 1) + "/" : parent + "/";
  return { dir: shortDir, base: filePath.slice(idx + 1) };
}

function cleanRoutingReason(reason: string): string {
  return reason.replace(/\s*\[[a-z0-9_-]+\]/gi, "").trim();
}

const FILE_PREVIEW_LIMIT = 4;
const LONG_SUMMARY_THRESHOLD = 520;

export function SubtaskReceiptCard({
  result,
  liveTask,
  canAttach,
  canDevelopFromResult,
  receiptActionLabel,
  onAttachTask,
  onOpenTask,
  onDevelopFromResult,
}: SubtaskReceiptCardProps) {
  const [reportExpanded, setReportExpanded] = useState(false);
  const [filesExpanded, setFilesExpanded] = useState(false);

  const latest = liveTask?.latestResult ?? null;
  const tone = liveTask ? statusTone(liveTask.status) : "neutral";
  const statusText = liveTask
    ? friendlyStatusLabel(liveTask.status, latest?.delivery)
    : "任务已删除";
  const summaryText = latest?.summary ?? "";
  const canRenderSummary = Boolean(
    latest &&
      (liveTask?.permLevel !== "read_only" ||
        latest.delivery?.reviewed ||
        latest.delivery?.status === "complete") &&
      summaryText
  );
  const isLongSummary = canRenderSummary && (summaryText.length > LONG_SUMMARY_THRESHOLD || summaryText.split("\n").length > 10);
  const files = latest?.files ?? [];
  const visibleFiles = filesExpanded ? files : files.slice(0, FILE_PREVIEW_LIMIT);
  const hiddenFileCount = Math.max(0, files.length - visibleFiles.length);

  const metaParts: string[] = [];
  if (result.executorId) {
    metaParts.push(
      friendlyExecutorName(result.executorId) + (result.modelId ? ` · ${result.modelId}` : "")
    );
  }
  if (liveTask?.progress?.summary) {
    metaParts.push(formatProgressSummary(liveTask.progress.summary));
  }
  if (liveTask?.consumption && liveTask.consumption.total > 0) {
    metaParts.push(`${formatCompactTokens(liveTask.consumption.total)} Token`);
  }

  const hasDetails = Boolean(result.routingReason || result.task.dispatchContext);

  return (
    <div className="receipt-card">
      {/* Layer 1: Header + Quiet Single Meta Line */}
      <div className="receipt-card-head">
        <div className="receipt-card-title-group">
          <div className="receipt-card-title-row">
            <span className={`receipt-status-pill is-${tone}`}>
              <span className={`dot ${tone !== "neutral" ? tone : ""}`} aria-hidden="true" />
              <span>{statusText}</span>
            </span>
            <span className="receipt-card-title">{liveTask?.title ?? result.task.title}</span>
          </div>
          {metaParts.length > 0 && (
            <div className="receipt-card-meta" title={liveTask?.progress?.summary}>
              {metaParts.join(" · ")}
            </div>
          )}
        </div>
        <button
          type="button"
          className="btn receipt-open-btn"
          disabled={!liveTask}
          onClick={() => onOpenTask(result.task.id)}
        >
          <span>{liveTask ? receiptActionLabel : "已删除"}</span>
          {liveTask && <ArrowUpRight size={13} aria-hidden="true" />}
        </button>
      </div>

      {/* Layer 2 & 3: Sub-agent Result Body + Changed Files + Primary Follow-up Action */}
      {latest && (
        <section className="receipt-result-section" aria-label="子代理最新结果">
          {latest.error && (
            <p className="receipt-result-error" role="alert">
              {latest.error}
            </p>
          )}
          {liveTask?.permLevel === "read_only" && !latest.delivery && (
            <p className="receipt-result-note">历史结果未核验，请打开任务查看。</p>
          )}

          {canRenderSummary && (
            <div className={`receipt-report-wrap ${isLongSummary && !reportExpanded ? "is-clamped" : ""}`}>
              <MarkdownContent content={summaryText} />
              {isLongSummary && !reportExpanded && <div className="receipt-report-fade" aria-hidden="true" />}
            </div>
          )}

          {isLongSummary && (
            <div className="receipt-report-toggle-row">
              <button
                type="button"
                className="receipt-report-toggle"
                aria-expanded={reportExpanded}
                onClick={() => setReportExpanded((v) => !v)}
              >
                {reportExpanded ? (
                  <>
                    <span>收起完整报告</span>
                    <ChevronUp size={13} aria-hidden="true" />
                  </>
                ) : (
                  <>
                    <span>展开完整报告</span>
                    <ChevronDown size={13} aria-hidden="true" />
                  </>
                )}
              </button>
            </div>
          )}

          {summaryText.length >= 6000 && (
            <p className="receipt-result-note">完整内容请打开任务查看。</p>
          )}

          {/* Layer 3: Independent Changed Files Block */}
          {files.length > 0 && liveTask && (
            <div className="receipt-files-block">
              <div className="receipt-files-head">
                <span>改动文件 ({files.length})</span>
                <button
                  type="button"
                  className="receipt-files-all-btn"
                  onClick={() => onOpenTask(liveTask.id)}
                >
                  <span>打开任务审阅</span>
                  <ArrowUpRight size={12} aria-hidden="true" />
                </button>
              </div>
              <div className="receipt-files-chips">
                {visibleFiles.map((file) => {
                  const { dir, base } = splitFilePath(file);
                  return (
                    <button
                      key={file}
                      type="button"
                      className="receipt-file-chip"
                      title={`查看改动 · ${file}`}
                      aria-label={`查看改动 · ${file}`}
                      onClick={() => onOpenTask(liveTask.id)}
                    >
                      <FileDiff size={12} className="receipt-file-icon" aria-hidden="true" />
                      {dir && <span className="receipt-file-dir">{dir}</span>}
                      <span className="receipt-file-base">{base}</span>
                    </button>
                  );
                })}
                {hiddenFileCount > 0 && (
                  <button
                    type="button"
                    className="receipt-file-chip is-more"
                    onClick={() => setFilesExpanded(true)}
                  >
                    +{hiddenFileCount} 个文件
                  </button>
                )}
                {filesExpanded && files.length > FILE_PREVIEW_LIMIT && (
                  <button
                    type="button"
                    className="receipt-file-chip is-more"
                    onClick={() => setFilesExpanded(false)}
                  >
                    收起
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Primary follow-up CTA inside result section (preserves acceptance selector scope) */}
          {canDevelopFromResult && (
            <div className="receipt-result-cta">
              <button type="button" className="btn btn-primary" onClick={onDevelopFromResult}>
                基于此结果开发
              </button>
            </div>
          )}
        </section>
      )}

      {/* Layer 4: Clean Footer with Secondary Actions & Collapsible Routing/Dispatch Details */}
      {(canAttach || hasDetails) && (
        <div className="receipt-card-foot">
          <div className="receipt-foot-actions">
            {canAttach && liveTask && (
              <button
                type="button"
                className="btn btn-ghost"
                style={{ minBlockSize: 28, padding: "2px 9px", fontSize: "12.5px" }}
                onClick={() => onAttachTask(liveTask)}
              >
                继续补充
              </button>
            )}
          </div>
          {hasDetails && (
            <details className="receipt-meta-details">
              <summary className="receipt-meta-summary">
                <ChevronRight size={12} className="receipt-meta-chevron" aria-hidden="true" />
                <span>{result.task.dispatchContext ? "查看实际派发内容" : "分流说明"}</span>
              </summary>
              <div className="receipt-meta-body">
                {result.routingReason && (
                  <div className="receipt-meta-line">
                    分流说明：{cleanRoutingReason(result.routingReason)}
                  </div>
                )}
                {result.task.dispatchContext && (
                  <div className="receipt-meta-dispatch">
                    <div className="receipt-meta-line">引用来源：{result.task.dispatchContext.sourceId}</div>
                    <p>{result.task.goal}</p>
                    <div>{result.task.dispatchContext.excerpt}</div>
                  </div>
                )}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
