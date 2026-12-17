import { useEffect, useMemo, useRef, useState } from "react";
import type { Project, Task } from "@personal-agent/shared";
import { ChevronDown, ChevronRight, Search, Sparkles, Trash2, X } from "lucide-react";
import { ACTIVE_TASK_GROUPS, CLOSED_TASK_STATUSES, friendlyStatusLabel, statusTone } from "../lib/labels.ts";
import { formatProgressSummary } from "../lib/format-progress.ts";
import { matchesTaskTitleSearch } from "../lib/task-search.ts";
import { formatTaskConsumption } from "../lib/task-consumption.ts";
import "./kanban-board.css";

interface KanbanBoardViewProps {
  activeProject: Project | null;
  tasks: Task[];
  onOpenTask: (taskId: string) => void;
  onRequestDeleteTask: (taskId: string) => void;
  onOpenAssistant: () => void;
}

const NEEDS_ACTION_STATUSES: ReadonlySet<Task["status"]> = new Set([
  "needs_input",
  "failed",
  "rate_limited",
  "paused",
  "ready_for_review",
]);

function nextStepHint(status: Task["status"]): string | null {
  switch (status) {
    case "needs_input":
      return "等待确认";
    case "failed":
      return "需查看原因或重试";
    case "rate_limited":
      return "可切换助理继续";
    case "paused":
      return "可继续执行";
    case "ready_for_review":
      return "进入验收";
    default:
      return null;
  }
}

export function KanbanBoardView({
  activeProject,
  tasks,
  onOpenTask,
  onRequestDeleteTask,
  onOpenAssistant,
}: KanbanBoardViewProps) {
  const [onlyNeedsAction, setOnlyNeedsAction] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [closedExpanded, setClosedExpanded] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const activeProjectId = activeProject?.id ?? null;
  useEffect(() => {
    setSearchQuery("");
  }, [activeProjectId]);

  const trimmedQuery = searchQuery.trim();
  const hasSearchQuery = trimmedQuery.length > 0;

  const searchMatchedTasks = useMemo(
    () => (hasSearchQuery ? tasks.filter((t) => matchesTaskTitleSearch(t.title, trimmedQuery)) : tasks),
    [tasks, hasSearchQuery, trimmedQuery]
  );

  const needsActionCount = useMemo(
    () => searchMatchedTasks.filter((t) => NEEDS_ACTION_STATUSES.has(t.status)).length,
    [searchMatchedTasks]
  );

  const visibleTasks = useMemo(
    () =>
      onlyNeedsAction
        ? searchMatchedTasks.filter((t) => NEEDS_ACTION_STATUSES.has(t.status))
        : searchMatchedTasks,
    [searchMatchedTasks, onlyNeedsAction]
  );

  const handleClearSearch = () => {
    setSearchQuery("");
    searchInputRef.current?.focus();
  };

  const showSearchEmptyState = hasSearchQuery && visibleTasks.length === 0;
  const hiddenByNeedsActionCount = onlyNeedsAction ? searchMatchedTasks.length : 0;
  const closedItems = useMemo(
    () => visibleTasks.filter((t) => CLOSED_TASK_STATUSES.includes(t.status)),
    [visibleTasks]
  );
  const showClosedItems = closedExpanded || (hasSearchQuery && closedItems.length > 0);

  const renderTaskCard = (t: Task) => {
    const isRunning = t.status === "running" || t.status === "needs_input";
    const tone = statusTone(t.status);
    const hint = nextStepHint(t.status);
    const usage = formatTaskConsumption(t.consumption);
    const dotClass =
      tone === "rose"
        ? "rose"
        : tone === "amber"
          ? "amber"
          : tone === "sage"
            ? "sage"
            : tone === "blue"
              ? "blue"
              : "";
    return (
      <div key={t.id} className="kanban-card-wrap">
        <button
          type="button"
          className="kanban-card"
          title={t.title}
          onClick={() => onOpenTask(t.id)}
        >
          <div className="kanban-card-title">{t.title}</div>
          {t.progress && (
            <div className="task-progress" title={t.progress.summary}>
              {formatProgressSummary(t.progress.summary)}
            </div>
          )}
          <div className="kanban-card-status-row">
            <span className={`dot ${dotClass}`} aria-hidden="true" />
            <span
              style={{
                color:
                  tone === "rose"
                    ? "var(--rose)"
                    : tone === "amber"
                      ? "var(--amber)"
                      : tone === "sage"
                        ? "var(--sage)"
                        : tone === "blue"
                          ? "var(--blue)"
                          : "var(--ink-secondary)",
                fontWeight: 500,
              }}
            >
              {friendlyStatusLabel(t.status, t.latestResult?.delivery)}
            </span>
            {hint && <span style={{ color: "var(--ink-muted)" }}>· {hint}</span>}
          </div>
          <div className="kanban-card-foot">
            {t.targetBranch && (
              <span className="kanban-branch-pill" title={t.targetBranch}>
                {t.targetBranch}
              </span>
            )}
            <span
              className="kanban-card-usage"
              data-tone={usage.tone}
              title={usage.title}
              aria-label={usage.title}
            >
              {usage.label}
            </span>
          </div>
        </button>
        {!isRunning && (
          <div className="kanban-card-quick-actions">
            <button
              type="button"
              className="icon-btn"
              style={{ inlineSize: 24, blockSize: 24, color: "var(--rose)" }}
              title="删除任务（需二次确认）"
              aria-label={`删除任务：${t.title}`}
              onClick={(e) => {
                e.stopPropagation();
                onRequestDeleteTask(t.id);
              }}
            >
              <Trash2 size={13} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-scroll">
        <div className="wide-column">
          <header className="doc-header">
            <div className="doc-title-row kanban-header-row">
              <h1 className="doc-title">
                {activeProject ? `${activeProject.name} · 任务看板` : "任务看板"}
              </h1>
              <button
                type="button"
                className="btn btn-primary kanban-dispatch-btn"
                disabled={!activeProject}
                onClick={onOpenAssistant}
              >
                <Sparkles size={14} aria-hidden="true" />
                <span>去超级助理派发</span>
              </button>
            </div>
            <div className="doc-meta-line">
              <span>
                {activeProject
                  ? `当前项目「${activeProject.name}」的卡点、运行与待验收状态一览，点击卡片进入对应空间审阅或处理`
                  : "请先选择一个本地项目"}
              </span>
            </div>
            <div className="kanban-toolbar" role="search" aria-label="筛选任务看板">
              <div className={`kanban-search-box ${!activeProject ? "is-disabled" : ""}`}>
                <Search size={14} className="kanban-search-icon" aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="text"
                  role="searchbox"
                  className="kanban-search-input"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && !e.nativeEvent.isComposing && searchQuery) {
                      e.preventDefault();
                      setSearchQuery("");
                    }
                  }}
                  placeholder="搜索任务标题…"
                  aria-label="搜索任务标题"
                  disabled={!activeProject}
                  autoComplete="off"
                  spellCheck={false}
                />
                {searchQuery.length > 0 && (
                  <button
                    type="button"
                    className="kanban-search-clear"
                    aria-label="清空搜索"
                    title="清空搜索"
                    onClick={handleClearSearch}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
              <button
                type="button"
                className={`chip-toggle kanban-filter-chip ${onlyNeedsAction ? "active" : ""}`}
                aria-pressed={onlyNeedsAction}
                onClick={() => setOnlyNeedsAction((v) => !v)}
              >
                只看需处理 ({needsActionCount})
              </button>
              {hasSearchQuery && (
                <span className="kanban-search-summary" role="status" aria-live="polite">
                  匹配 {visibleTasks.length} / {tasks.length} 个任务
                </span>
              )}
            </div>
          </header>

          {showSearchEmptyState ? (
            <div className="kanban-empty-state" role="status" aria-live="polite">
              <div className="kanban-empty-icon" aria-hidden="true">
                <Search size={18} />
              </div>
              <div className="kanban-empty-title">
                {hiddenByNeedsActionCount > 0
                  ? `「只看需处理」下未找到匹配「${trimmedQuery}」的任务`
                  : `未找到匹配「${trimmedQuery}」的任务`}
              </div>
              <p className="kanban-empty-desc">
                {hiddenByNeedsActionCount > 0
                  ? `共有 ${hiddenByNeedsActionCount} 个其他状态的任务匹配该关键词，你可以查看全部状态或更换关键词。`
                  : "试试缩短或调整关键词（支持中英文及模糊匹配），或清空搜索恢复全部任务。"}
              </p>
              <div className="kanban-empty-actions">
                {hiddenByNeedsActionCount > 0 && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setOnlyNeedsAction(false)}
                  >
                    查看全部状态 ({hiddenByNeedsActionCount})
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleClearSearch}
                >
                  清空搜索
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="kanban-grid">
                {ACTIVE_TASK_GROUPS.map((col) => {
                  const items = visibleTasks.filter((t) => col.statuses.includes(t.status));
                  return (
                    <section key={col.key} className="kanban-col" aria-label={col.label}>
                      <div className="kanban-col-head">
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <span className={`dot ${col.dot === "neutral" ? "" : col.dot}`} aria-hidden="true" />
                          <span>{col.label}</span>
                        </span>
                        <span className="kanban-col-count">{items.length}</span>
                      </div>

                      {items.length === 0 ? (
                        <div className="kanban-col-empty">
                          {hasSearchQuery ? "暂无匹配" : "暂无任务"}
                        </div>
                      ) : (
                        items.map(renderTaskCard)
                      )}
                    </section>
                  );
                })}
              </div>

              <section className="kanban-closed-section" aria-label="已结束">
                <button
                  type="button"
                  className="kanban-closed-toggle"
                  aria-expanded={showClosedItems}
                  onClick={() => setClosedExpanded((v) => !v)}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <span className="dot" aria-hidden="true" />
                    <span>已结束</span>
                    <span className="pill">{closedItems.length}</span>
                    {closedItems.length === 0 && (
                      <span style={{ fontWeight: 400, color: "var(--ink-muted)", fontSize: "12px" }}>
                        {hasSearchQuery ? "暂无匹配任务" : "暂无已归档或已取消任务"}
                      </span>
                    )}
                  </span>
                  {closedItems.length > 0 &&
                    (showClosedItems ? (
                      <ChevronDown size={14} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={14} aria-hidden="true" />
                    ))}
                </button>

                {showClosedItems && closedItems.length > 0 && (
                  <div className="kanban-closed-grid">{closedItems.map(renderTaskCard)}</div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </>
  );
}
