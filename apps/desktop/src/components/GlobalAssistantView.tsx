import { dispatchParts, partSeparator, runOptionFields, snapshotOptions } from "../lib/run-options.ts";
import {BasePicker} from "./BasePicker.tsx";
import type {HarnessApiClient} from "../lib/client.ts";
import {projectLabel} from "../lib/project-label.ts";
import {FileStrip,useFiles} from "./Attachments.tsx";
import { useEffect, useRef, useState } from "react";
import { ContextPreview } from "./ContextPreview.tsx";
import { approvalForDelivery } from "@personal-agent/shared";
import type { SubmitCommandInput, RunOptions, ApprovalPolicy, CommandRouteResult, ExecutorConfig, Project, Task } from "@personal-agent/shared";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Compass,
  CornerDownRight,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Layers,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import {
  APPROVAL_POLICY_OPTIONS,
  friendlyApprovalPolicyLabel,
  friendlyExecutorName,
  friendlyStatusLabel,
  statusTone,
} from "../lib/labels.ts";
import { useStickToBottom } from "../lib/useStickToBottom.ts";
import { ConfirmDialog } from "./AppDialog.tsx";
import { MarkdownContent } from "./MarkdownContent.tsx";
import { ModelPickerPopover, type BrainProviderPref } from "./ModelPickerPopover.tsx";
import { SubtaskReceiptCard } from "./SubtaskReceiptCard.tsx";

type AssistantCommand = Omit<SubmitCommandInput, "idempotencyKey" | "source" | "scopeLabel">;

export type AssistantSubmission = AssistantCommand & {
  scopeLabel: string;
  resolvedEntryId?: string;
  previewKey?: string;
  remainingDraft?: string;
};

export interface GlobalFeedEntry {
  fileNames?:string[];
  attachments?:import("@personal-agent/shared").Attachment[];
  id: string;
  inputText: string;
  scopeLabel: string;
  status: "pending" | "done" | "error";
  result?: CommandRouteResult;
  error?: string;
  requestMeta?: Omit<AssistantCommand, "text" | "attachments">;
  disambiguationResolved?: boolean;
}

interface GlobalAssistantViewProps {
  runDefaults: RunOptions;
  runOverrides: Partial<RunOptions>;
  onRunOverrides: (value: Partial<RunOptions>) => void;
  activeProject: Project | null;
  projects: Project[];
  tasks: Task[];
  executors: ExecutorConfig[];
  scope: "project" | "all";
  onChangeScope: (scope: "project" | "all") => void;
  draft: string;
  onChangeDraft: (val: string) => void;
  executorId: string;
  modelId: string;
  reasoningEffort: string;
  onChangeModelSelection: (next: { executorId: string; modelId: string; reasoningEffort: string }) => void;
  approvalPolicy: ApprovalPolicy | "";
  onChangeApprovalPolicy: (val: ApprovalPolicy | "") => void;
  onRefreshModels: (executorId: string) => Promise<void>;
  onChangeBrainProvider: (next: BrainProviderPref) => Promise<void>;
  feed: GlobalFeedEntry[];
  attachedTask: { id: string; title: string } | null;
  client:HarnessApiClient;
  onAttachTask: (task: Task) => void;
  onDetachTask: () => void;
  projectBanner: { tone: "sage" | "amber"; text: string } | null;
  onDismissBanner: () => void;
  onClearFeed: () => Promise<void>;
  onAddProjectFolder: () => Promise<void>;
  onOpenSettings: () => void;
  onCancelPreview: (key:string) => Promise<boolean>;
  onStopAssistant: (key: string) => Promise<boolean>;
  onSubmitAssistant: (payload: AssistantSubmission) => Promise<boolean>;
  onOpenTask: (taskId: string) => void;
}

function receiptActionLabel(status: Task["status"]): string {
  if (status === "needs_input") return "去确认";
  if (status === "answered") return "查看分析";
  if (status === "ready_for_review") return "去验收";
  if (status === "failed" || status === "rate_limited") return "去处理";
  return "进入子代理空间";
}

export function GlobalAssistantView({
  runDefaults, runOverrides, onRunOverrides,
  activeProject,
  projects,
  tasks,
  executors,
  scope,
  onChangeScope,
  draft,
  onChangeDraft,
  executorId,
  modelId,
  reasoningEffort,
  onChangeModelSelection,
  approvalPolicy,
  onChangeApprovalPolicy,
  onRefreshModels,
  onChangeBrainProvider,
  feed,
  attachedTask,
  client,
  onAttachTask,
  onDetachTask,
  projectBanner,
  onDismissBanner,
  onClearFeed,
  onAddProjectFolder,
  onOpenSettings,
  onSubmitAssistant,
  onStopAssistant,
  onCancelPreview,
  onOpenTask,
}: GlobalAssistantViewProps) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearingFeed, setClearingFeed] = useState(false);
  const pendingKey = feed.findLast(item => item.status === "pending")?.id;
  const stopBatch = useRef(false);
  const stop = async () => {
    if (!pendingKey) return;
    stopBatch.current = true;
    try {
      if (!await onStopAssistant(pendingKey)) setError("本轮已结束或进入任务执行，请在任务详情中查看或终止。");
    } catch (e) { setError(String(e)); }
  };
  useEffect(() => {
    if (!pendingKey) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.repeat && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) void stop();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [pendingKey, onStopAssistant]);
  const lastFeedItem = feed[feed.length - 1];
  const { scrollRef, bottomRef, showJumpButton, handleScroll, scrollToBottom } = useStickToBottom(
    `${feed.length}:${lastFeedItem?.id ?? ""}:${lastFeedItem?.status ?? ""}`
  );

  const effectiveScope = activeProject && scope === "project" ? "project" : "all";
  const scopeLabel = effectiveScope === "project" && activeProject ? projectLabel(activeProject,projects) : "全部项目";
  const scopedTasks =
    effectiveScope === "project" && activeProject
      ? tasks.filter((t) => t.projectId === activeProject.id)
      : tasks;
  const hasRunningTaskInScope = scopedTasks.some(
    (t) => t.status === "running" || t.status === "needs_input" || t.status === "queued"
  );

  const projectNameById = (projectId: string | null | undefined) =>
    projectId ? projects.find((p) => p.id === projectId)?.name ?? null : null;

  const [override,setOverride]=useState<{id:string;mode:"direct"|"isolated"}>();
  const deliveryMode=activeProject?.directAuthorized && effectiveScope==="project"
    ? (override?.id===activeProject.id ? override.mode : activeProject.defaultDeliveryMode) : "isolated";
  const projectSupportsIsolation = Boolean(effectiveScope === "project" && activeProject?.isGitRepo);
  const effectiveApprovalPolicy: ApprovalPolicy =
    approvalPolicy ||
    (effectiveScope === "project" && activeProject ? activeProject.defaultApprovalPolicy : "on_request");

  const [base,setBase]=useState<{projectId:string;ref:string;digest:string}>();
  const direct = deliveryMode === "direct";
  const selectedPolicy = approvalPolicy ? approvalForDelivery(approvalPolicy, direct) : "";
  const uploads=useFiles(JSON.stringify([effectiveScope,activeProject?.id,attachedTask?.id]),sending||!!pendingKey);
  const options = snapshotOptions(runDefaults, runOverrides);
  const [split, setSplit] = useState(false);
  const [targets,setTargets] = useState("");
  useEffect(() => { setSplit(false); setTargets("") }, [effectiveScope, activeProject?.id, attachedTask?.id]);
  const canSplit = !attachedTask && !uploads.files.length && /^---[ \t]*\r?$/m.test(draft);
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const handleSend = async () => {
    const trimmed = draft.trim() || (uploads.files.length ? "请分析所附文件并描述主要内容。" : "");
    if (!trimmed || uploads.loading || sending || pendingKey) return;
    const parts = dispatchParts(trimmed, canSplit && split, options);
    if (!parts.length) return;
    onChangeDraft("");
    stopBatch.current = false;
    setSending(true);
    setError(null);
    scrollToBottom();
    try {
      const payload = {
        targetPaths: !attachedTask && targets.trim() ? targets.split("\n").map(v=>v.trim()).filter(Boolean) : undefined,
        attachments: uploads.files.length ? uploads.files : undefined,
        projectId: effectiveScope === "project" && activeProject ? activeProject.id : undefined,
        taskId: attachedTask?.id,
        executorId: executorId || undefined,
        modelId: modelId || undefined,
        reasoningEffort: reasoningEffort || undefined,
        baseline: !direct && !attachedTask && base && base.projectId===activeProject?.id ? {ref:base.ref,digest:base.digest}:undefined,
        expectedBranch: deliveryMode==="direct" ? activeProject?.currentBranch ?? "" : undefined,
        deliveryMode,
        approvalPolicy: selectedPolicy || undefined,
        scopeLabel,
      };
      for (const [i, part] of parts.entries()) {
        const remainingDraft = parts.slice(i).map(item => item.text).join(partSeparator);
        if (stopBatch.current) {
          onChangeDraft(remainingDraft);
          onRunOverrides(options);
          return;
        }
        const sent = await onSubmitAssistant({ ...payload, ...part, remainingDraft });
        if (!sent) {
          onRunOverrides(options);
          return;
        }
      }
      onRunOverrides({});
      setSplit(false);
      setTargets("");
      setBase(undefined);
      uploads.reset();
      setOverride(undefined);
    } catch (err: any) {
      setError(err?.message ?? String(err));
    } finally {
      setSending(false);
    }
  };

  // U06: Only suggest pausing when there is an active task in current scope
  const suggestionCards =
    effectiveScope === "project" && activeProject
      ? [
          {
            kicker: "结构体检",
            icon: <Compass size={13} aria-hidden="true" />,
            text: `梳理 ${activeProject.name} 目录结构与风险点`,
          },
          {
            kicker: hasRunningTaskInScope ? "子代理控制" : "依赖洞察",
            icon: <Layers size={13} aria-hidden="true" />,
            text: hasRunningTaskInScope
              ? "暂停当前进行中的子代理"
              : `分析 ${activeProject.name} 核心模块依赖`,
          },
          {
            kicker: "方案取舍",
            icon: <GitBranch size={13} aria-hidden="true" />,
            text: "@deepseek 对比两个实现方案",
          },
        ]
      : [
          {
            kicker: hasRunningTaskInScope ? "快速控制" : "全局进度",
            icon: <Compass size={13} aria-hidden="true" />,
            text: hasRunningTaskInScope
              ? "暂停刚才那个任务"
              : "总结所有项目的最新进展",
          },
          {
            kicker: "架构对比",
            icon: <Layers size={13} aria-hidden="true" />,
            text: "@deepseek 对比两个架构方案的取舍",
          },
          {
            kicker: "项目分析",
            icon: <GitBranch size={13} aria-hidden="true" />,
            text: projects[0] ? `@${projects[0].name} 梳理目录结构与风险点` : "梳理系统模块拆分思路",
          },
        ];

  if (!activeProject && projects.length === 0) {
    return (
      <>
        <div className="canvas-top-strip" />
        <div className="canvas-scroll" style={{ display: "flex", alignItems: "center" }}>
          <div className="reading-column" style={{ inlineSize: "100%", paddingBlockEnd: 64 }}>
            <div className="onboarding-box">
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8, color: "var(--ink-secondary)", fontSize: "13px" }}>
                <FolderGit2 size={16} aria-hidden="true" />
                <span>开始你的第一个项目工作空间</span>
              </div>
              <h1 className="doc-title">选择一个本地项目目录</h1>
              <p style={{ margin: 0, color: "var(--ink-secondary)", fontSize: "14px", lineHeight: 1.65 }}>
                添加目录后即可在超级助理中对话与派发子代理：Git 项目默认在独立分支推进，验收后再应用或合并；非 Git 普通目录直接写入原目录。
              </p>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBlockStart: 4 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void onAddProjectFolder()}
                >
                  <FolderPlus size={15} aria-hidden="true" />
                  <span>选择本地目录…</span>
                </button>
                <button type="button" className="btn btn-ghost" onClick={onOpenSettings}>
                  <Settings size={14} aria-hidden="true" />
                  <span>检查 AI 助理设置</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </>
    );
  }

  const isEmptyState = feed.length === 0;

  const scopeSegmentNode = activeProject && (
    <div className="scope-segment" role="tablist" aria-label="超级助理作用范围">
      <button
        type="button"
        role="tab"
        aria-selected={effectiveScope === "project"}
        className={`scope-segment-btn ${effectiveScope === "project" ? "active" : ""}`}
        onClick={() => onChangeScope("project")}
      >
        当前项目 · <span title={activeProject.rootPath}>{projectLabel(activeProject, projects)}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={effectiveScope === "all"}
        className={`scope-segment-btn ${effectiveScope === "all" ? "active" : ""}`}
        onClick={() => onChangeScope("all")}
      >
        全部项目
      </button>
    </div>
  );

  const projectBannerNode = projectBanner && (
    <div
      className={`delivery-bar ${projectBanner.tone === "sage" ? "" : "amber"}`}
      style={{ flexWrap: "nowrap", alignItems: "flex-start" }}
      role="status"
    >
      <span style={{ flex: 1, minInlineSize: 0, fontSize: "13px" }}>{projectBanner.text}</span>
      <button
        type="button"
        className="icon-btn"
        style={{ flexShrink: 0, marginBlockStart: -2 }}
        aria-label="关闭提示"
        onClick={onDismissBanner}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );

  const directExec = executors.find((e) => e.executorId === "direct-llm");
  const brainProvider: BrainProviderPref =
    directExec?.config?.assistantBrainProvider === "agy" ||
    directExec?.config?.assistantBrainProvider === "direct-llm"
      ? directExec.config.assistantBrainProvider
      : "auto";
  const hasDirectKey = Boolean(typeof directExec?.config?.apiKey === "string" && directExec.config.apiKey.trim());
  const brainModelLabel =
    brainProvider === "direct-llm" || (brainProvider === "auto" && hasDirectKey)
      ? directExec?.defaultModel ?? "DeepSeek"
      : "AGY · Gemini 4 Neon";

  const composerFootnotes: Array<{ tone: "neutral" | "rose"; text: string }> = [];
  if (/(只分析|不改代码|只读|不要修改)/.test(draft)) {
    composerFootnotes.push({
      tone: "neutral",
      text: "项目任务默认带写权限，仅分析要求由执行器按指令遵守",
    });
  }
  if (direct && effectiveApprovalPolicy === "full_auto") {
    composerFootnotes.push({
      tone: "neutral",
      text: "直接开发使用工作区自动审批，跳过审批仅适用于隔离开发",
    });
  } else if (deliveryMode !== "direct" && effectiveApprovalPolicy === "full_auto") {
    composerFootnotes.push({
      tone: "rose",
      text: "已开启完全跳过审批（仅 Git 独立分支沙箱内生效，不逐条弹窗）",
    });
  }

  const composerBoxNode = (
    <div className="composer-stack">
      <div className={`composer-box ${isEmptyState ? "composer-box--hero" : ""}`} {...uploads.handlers}>
        {uploads.strip}
        {attachedTask && (
          <div className="composer-context-bar">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minInlineSize: 0 }}>
              <CornerDownRight size={13} style={{ flexShrink: 0 }} aria-hidden="true" />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                将补充至子代理「{attachedTask.title}」（运行中将排入下一轮）
              </span>
            </span>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ minBlockSize: 24, padding: "2px 7px", fontSize: "12px" }}
              onClick={onDetachTask}
            >
              <X size={12} aria-hidden="true" />
              <span>取消补充</span>
            </button>
          </div>
        )}

        {error && (
          <div style={{ fontSize: "12.5px", color: "var(--rose)", paddingBlockEnd: 4 }}>{error}</div>
        )}

        <div className="composer-row">
          <label htmlFor="global-composer-input" className="visually-hidden">
            向超级助理发消息
          </label>
          <textarea
            title={effectiveScope === "project" ? activeProject?.rootPath : undefined}
            id="global-composer-input"
            className="composer-input"
            rows={isEmptyState ? 3 : 2}
            placeholder={
              attachedTask
                ? `补充要求或约束给「${attachedTask.title}」（点上方「取消补充」可发起新任务）…`
                : effectiveScope === "project" && activeProject
                  ? `在「${projectLabel(activeProject, projects)}」内安排新工作、分析需求或控制子代理…`
                  : "跨项目提问、查询进度或通过 @项目名 派发子代理…"
            }
            value={draft}
            onChange={(e) => onChangeDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
        </div>

        <details className="run-options">
          <summary>
            运行选项 · 影子监督{options.shadow ? "开" : "关"} · TaskKernel {options.kernel ? "开" : "关"}
            {Object.keys(runOverrides).length ? "（本次）" : "（默认）"}
            {canSplit && split && " · 分段发送"}
          </summary>
          <fieldset disabled={sending || !!pendingKey}>
            {runOptionFields.map(({ key, label, note }) => (
              <div key={key}>
                <label>
                  {label}
                  <select aria-label={label} value={String(runOverrides[key] ?? "default")}
                    onChange={e => {
                      const next = { ...runOverrides };
                      if (e.target.value === "default") delete next[key];
                      else next[key] = e.target.value === "true";
                      onRunOverrides(next);
                    }}>
                    <option value="default">跟随默认（{runDefaults[key] ? "开" : "关"}）</option>
                    <option value="true">本次开启</option>
                    <option value="false">本次关闭</option>
                  </select>
                </label>
                <p>{note}</p>
              </div>
            ))}
            <button type="button" className="btn btn-ghost" disabled={!Object.keys(runOverrides).length}
              onClick={() => onRunOverrides({})}>恢复默认</button>
            <p>仅影响新任务。对话和补充已有任务不会更改任务配置。</p>
            {!attachedTask&&<details>
              <summary>预检目标文件（可选）{targets.trim()?" · 已指定":""}</summary>
              <textarea aria-label="预检目标文件" rows={2} value={targets} onChange={e=>setTargets(e.target.value)}
                placeholder="每行一个项目相对文件路径，最多 64 项" />
              <p>仅检查已声明路径。分段时每个新任务共用此列表，不会创建目录。</p>
            </details>}
            {!canSplit && !attachedTask && !uploads.files.length &&
              <p>多项需求可用独占一行的 --- 分隔，再勾选分段发送。</p>}
            {canSplit && <label>
              <input type="checkbox" checked={split} onChange={e => setSplit(e.target.checked)} />
              按独占一行的 --- 分段发送，每段独立路由
            </label>}
          </fieldset>
        </details>
        <div className="composer-subbar">
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {projectSupportsIsolation && activeProject && !attachedTask && (
              <select
                className="agent-select"
                aria-label="本次开发模式"
                title={`${activeProject.rootPath} · ${activeProject.directAuthorized ? activeProject.currentBranch ?? "未绑定分支" : activeProject.defaultBranch}（${deliveryMode === "isolated" ? "新建独立工作树" : "写入原目录"}）`}
                value={deliveryMode}
                onChange={(e) => setOverride({ id: activeProject.id, mode: e.target.value as "direct" | "isolated" })}
              >
                <option value="isolated">隔离开发</option>
                {activeProject.directAuthorized && <option value="direct">直接开发</option>}
              </select>
            )}
            {!direct && projectSupportsIsolation && activeProject && !attachedTask && (
              <BasePicker
                key={activeProject.id}
                client={client}
                projectId={activeProject.id}
                placement={isEmptyState ? "down" : "up"}
                selected={base?.projectId === activeProject.id ? base : undefined}
                onSelect={setBase}
              />
            )}
            <select
              aria-label="权限审批方式"
              className="agent-select"
              title="选择工具调用与命令执行的权限审批方式"
              value={selectedPolicy}
              onChange={(e) => onChangeApprovalPolicy(e.target.value as ApprovalPolicy | "")}
            >
              <option value="">
                {friendlyApprovalPolicyLabel(approvalForDelivery(effectiveScope === "project" && activeProject ? activeProject.defaultApprovalPolicy : "on_request", direct))}
              </option>
              {APPROVAL_POLICY_OPTIONS.map((opt) => {
                const isolatedOnly = direct && opt.value === "full_auto";
                const disabled = isolatedOnly || (opt.requiresGitIsolation && !projectSupportsIsolation);
                return (
                  <option key={opt.value} value={opt.value} disabled={disabled}>
                    {opt.shortLabel}
                    {isolatedOnly ? "（仅隔离开发）" : disabled ? "（仅 Git 仓库）" : ""}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="composer-tools">
            {uploads.button}
            <ModelPickerPopover
              executors={executors}
              allowAuto
              executorId={executorId}
              modelId={modelId}
              reasoningEffort={reasoningEffort}
              onChange={onChangeModelSelection}
              onRefreshModels={onRefreshModels}
              brainProvider={brainProvider}
              brainModelLabel={brainModelLabel}
              onChangeBrainProvider={onChangeBrainProvider}
              onOpenSettings={onOpenSettings}
            />
            <button
              type="button"
              className="send-circle-btn"
              aria-label={pendingKey ? "停止生成" : "发送"}
              disabled={!pendingKey && (sending || uploads.loading || (!draft.trim() && !uploads.files.length))}
              onClick={() => (pendingKey ? void stop() : void handleSend())}
            >
              {pendingKey ? "■" : <ArrowUp size={16} aria-hidden="true" />}
            </button>
          </div>
        </div>
      </div>

      {composerFootnotes.length > 0 && (
        <div className="composer-footnotes" role="note">
          {composerFootnotes.map((note) => (
            <span key={note.text} className={`composer-footnote ${note.tone === "rose" ? "is-rose" : ""}`}>
              <span className={`dot ${note.tone === "rose" ? "rose" : ""}`} aria-hidden="true" />
              <span>{note.text}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );

  if (isEmptyState) {
    return (
      <>
        <div className="canvas-top-strip" />
        <div className="assistant-hero-stage">
          <div className="assistant-hero-inner">
            <div className="assistant-hero-head">
              {scopeSegmentNode}
              <h1 className="assistant-hero-title">
                {effectiveScope === "project" && activeProject
                  ? activeProject.name
                  : "超级助理"}
              </h1>
              {effectiveScope === "project" && activeProject && !activeProject.isGitRepo && (
                <p className="assistant-hero-sub">普通目录（非 Git），任务将直接修改原目录</p>
              )}
            </div>

            {projectBannerNode}

            {composerBoxNode}

            {draft.trim().length === 0 && (
              <div className="suggestion-grid">
                {suggestionCards.map((card) => (
                  <button
                    key={card.text}
                    type="button"
                    className="suggestion-card"
                    onClick={() => onChangeDraft(card.text)}
                  >
                    <span className="suggestion-card-kicker">
                      {card.icon}
                      <span>{card.kicker}</span>
                    </span>
                    <span className="suggestion-card-text">{card.text}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-body-wrap">
      <div className="canvas-scroll" ref={scrollRef} onScroll={handleScroll}>
        <div className="reading-column">
          <header className="doc-header">
            <div className="doc-title-row">
              <h1 className="doc-title">超级助理</h1>
              {feed.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ fontSize: "12.5px" }}
                  onClick={() => setClearConfirmOpen(true)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>
                    {effectiveScope === "project" && activeProject
                      ? `清空「${activeProject.name}」记录`
                      : "清空全局记录"}
                  </span>
                </button>
              )}
            </div>
            <div className="doc-meta-line">
              <span>
                {effectiveScope === "project" && activeProject
                  ? activeProject.isGitRepo
                    ? `在「${activeProject.name}」内发起新任务或问答；新任务按所选开发模式推进，补充旧任务可进入左侧任务线程`
                    : `在普通目录「${activeProject.name}」（非 Git）内工作；直接修改原目录（串行互斥）`
                  : "跨项目统一问答、查询进度或通过 @项目名 / 控制指令调度子代理"}
              </span>
            </div>
            {scopeSegmentNode && <div style={{ marginBlockStart: 4 }}>{scopeSegmentNode}</div>}
          </header>

          {projectBannerNode}

          <section className="dialogue-stream" aria-label="超级助理对话">
            {feed.map((entry) => {
              const r = entry.result;
              const liveCreatedTask =
                r?.action === "task_created" ? tasks.find((t) => t.id === r.task.id) ?? null : null;
              const liveAppendedTask =
                r?.action === "task_appended" ? tasks.find((t) => t.id === r.taskId) ?? null : null;
              const liveControlTask =
                r?.action === "control_executed" ? tasks.find((t) => t.id === r.taskId) ?? null : null;

              return (
                <div key={entry.id} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <div className="msg-user-wrap">
                    <div className="msg-user-bubble">
                      <div style={{ fontSize: "11px", color: "var(--ink-muted)", marginBlockEnd: 3 }}>
                        {entry.scopeLabel}
                      </div>
                      {entry.inputText}
                      <FileStrip files={entry.attachments}/>
                      {!entry.attachments && !!entry.fileNames?.length && (r?.action==="task_created"||r?.action==="task_appended") &&
                        <button type="button" className="btn btn-ghost" onClick={()=>onOpenTask(r.action==="task_created"?r.task.id:r.taskId)}>查看附件 · {entry.fileNames.join("、")}</button>}
                    </div>
                  </div>

                  <div className="msg-assistant-block">
                    {entry.status === "pending" && (
                      <div className="thinking-row" role="status" aria-live="polite">
                        <span className="thinking-dot" aria-hidden="true" />
                        <span>正在理解意图并思考回复…</span>
                      </div>
                    )}

                    {entry.status === "error" && (
                      <div className="delivery-bar rose" role="alert">
                        <span style={{ fontSize: "13px" }}>发送失败：{entry.error ?? "未知错误"}</span>
                        <button
                          type="button"
                          className="btn"
                          disabled={sending || !!pendingKey}
                          onClick={() => {
                            onChangeDraft(entry.inputText);
                            if (entry.requestMeta?.runOptions) onRunOverrides(entry.requestMeta.runOptions);
                          }}
                        >
                          编辑重发
                        </button>
                        <button type="button" className="btn" disabled={sending || !!pendingKey}
                          onClick={async () => {
                            const sent = await onSubmitAssistant({
                              ...entry.requestMeta, text: entry.inputText, attachments: entry.attachments,
                              scopeLabel: entry.scopeLabel, previewKey: entry.id,
                            });
                            if (!sent) return;
                            if (latestDraft.current !== draft) {
                              setError("重试已成功。草稿在等待期间有修改，已保留，请删除已受理的内容后再发送。");
                              return;
                            }
                            if (split && draft.startsWith(entry.inputText + partSeparator)) {
                              onChangeDraft(draft.slice(entry.inputText.length + partSeparator.length));
                            } else if (draft === entry.inputText) {
                              onChangeDraft("");
                              onRunOverrides({});
                              setTargets("");
                              uploads.reset();
                            }
                          }}>原样重试</button>
                      </div>
                    )}

                    {r?.action === "context_preview" && (
                      <ContextPreview direct={entry.requestMeta?.deliveryMode==="direct"} preview={r} onCancel={() => onCancelPreview(entry.id)} onConfirm={contextSelection =>
                        onSubmitAssistant({
                          ...entry.requestMeta,
                          attachments: entry.attachments,
                          text:entry.inputText, scopeLabel:entry.scopeLabel,
                          previewKey:entry.id, contextSelection,
                        }).then(() => undefined)
                      } />
                    )}
                    {r?.action === "task_created" && (
                      <SubtaskReceiptCard
                        result={r}
                        liveTask={liveCreatedTask}
                        canAttach={Boolean(
                          liveCreatedTask &&
                            liveCreatedTask.status !== "archived" &&
                            liveCreatedTask.status !== "cancelled" &&
                            effectiveScope === "project"
                        )}
                        canDevelopFromResult={Boolean(
                          liveCreatedTask?.latestResult?.delivery?.reviewed &&
                            liveCreatedTask.latestResult.delivery.status === "complete" &&
                            liveCreatedTask.latestResult.summary &&
                            activeProject?.id === liveCreatedTask.projectId &&
                            effectiveScope === "project"
                        )}
                        receiptActionLabel={liveCreatedTask ? receiptActionLabel(liveCreatedTask.status) : "已删除"}
                        onAttachTask={onAttachTask}
                        onOpenTask={onOpenTask}
                        onDevelopFromResult={() => {
                          if (!liveCreatedTask) return;
                          void onSubmitAssistant({
                            projectId: liveCreatedTask.projectId ?? undefined,
                            runOptions: options,
                            referenceRunId: liveCreatedTask.latestResult?.runId,
                            text: "基于这份分析结果开发并验证修复",
                            scopeLabel,
                            executorId: executorId || undefined,
                            modelId: modelId || undefined,
                            reasoningEffort: reasoningEffort || undefined,
                            approvalPolicy: selectedPolicy || undefined,
                            expectedBranch: deliveryMode === "direct" ? activeProject?.currentBranch ?? "" : undefined,
                            deliveryMode,
                          }).then(sent => onRunOverrides(sent ? {} : options));
                        }}
                      />
                    )}

                    {r?.action === "task_appended" && (
                      <div className="delivery-bar neutral">
                        <div className="delivery-bar-text" style={{ flexWrap: "wrap" }}>
                          <span>{r.message}</span>
                          {r.queued && <span className="pill">已排入下一轮</span>}
                          {liveAppendedTask ? (
                            <span className={`pill ${statusTone(liveAppendedTask.status)}`}>
                              {friendlyStatusLabel(liveAppendedTask.status)}
                            </span>
                          ) : (
                            <span className="pill">任务已删除</span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn"
                          disabled={!liveAppendedTask}
                          onClick={() => onOpenTask(r.taskId)}
                        >
                          <span>{liveAppendedTask ? receiptActionLabel(liveAppendedTask.status) : "已删除"}</span>
                          {liveAppendedTask && <ArrowUpRight size={14} aria-hidden="true" />}
                        </button>
                      </div>
                    )}

                    {r?.action === "control_executed" && (
                      <div className="delivery-bar neutral">
                        <div className="delivery-bar-text" style={{ flexWrap: "wrap" }}>
                          <span>
                            已处理：子代理现在处于「
                            {friendlyStatusLabel((liveControlTask?.status ?? r.status) as Task["status"])}」
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn"
                          disabled={!liveControlTask}
                          onClick={() => onOpenTask(r.taskId)}
                        >
                          <span>{liveControlTask ? "查看子代理" : "已删除"}</span>
                        </button>
                      </div>
                    )}

                    {r?.action === "disambiguation_required" && (
                      <div className="approval-box">
                        <div className="approval-title">
                          <span>{r.prompt}</span>
                          {entry.disambiguationResolved && (
                            <span className="pill sage" style={{ fontSize: "11.5px" }}>
                              已选择
                            </span>
                          )}
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          {r.candidates.map((c) => {
                            const projName = projectNameById(c.projectId);
                            const statusText = friendlyStatusLabel(c.status as Task["status"]);
                            return (
                              <button
                                key={c.taskId}
                                type="button"
                                className="btn"
                                disabled={sending || Boolean(entry.disambiguationResolved)}
                                onClick={() =>
                                  void onSubmitAssistant({
                                    text: entry.inputText,
                                    runOptions: entry.requestMeta?.runOptions ?? r.runOptions,
                                    taskId: c.taskId,
                                    projectId: c.projectId ?? entry.requestMeta?.projectId,
                                    controlAction: r.kind === "control" ? r.controlAction : undefined,
                                    disambiguationId: r.disambiguationId,
                                    executorId: entry.requestMeta?.executorId,
                                    modelId: entry.requestMeta?.modelId,
                                    reasoningEffort: entry.requestMeta?.reasoningEffort,
                                    baseline: entry.requestMeta?.baseline,
                                    expectedBranch: entry.requestMeta?.expectedBranch,
                                    deliveryMode: entry.requestMeta?.deliveryMode,
                                    permLevel: entry.requestMeta?.permLevel,
                                    approvalPolicy: entry.requestMeta?.approvalPolicy,
                                    scopeLabel: entry.scopeLabel,
                                    resolvedEntryId: entry.id,
                                  })
                                }
                              >
                                <span>{c.title}</span>
                                <span style={{ fontSize: "11.5px", color: "var(--ink-muted)" }}>
                                  {projName ? `${projName} · ${statusText}` : statusText}
                                </span>
                              </button>
                            );
                          })}
                          {r.kind !== "control" && r.allowCreateNew !== false && (
                            <button
                              type="button"
                              className="btn btn-ghost"
                              disabled={sending || Boolean(entry.disambiguationResolved)}
                              onClick={() =>
                                void onSubmitAssistant({
                                  text: entry.inputText,
                                  projectId: entry.requestMeta?.projectId,
                                  executorId: entry.requestMeta?.executorId,
                                  modelId: entry.requestMeta?.modelId,
                                  reasoningEffort: entry.requestMeta?.reasoningEffort,
                                  baseline: entry.requestMeta?.baseline,
                                  expectedBranch: entry.requestMeta?.expectedBranch,
                                  deliveryMode: entry.requestMeta?.deliveryMode,
                                  permLevel: entry.requestMeta?.permLevel,
                                  approvalPolicy: entry.requestMeta?.approvalPolicy,
                                  runOptions: entry.requestMeta?.runOptions ?? r.runOptions,
                                  forceNewTask: true,
                                  scopeLabel: entry.scopeLabel,
                                  resolvedEntryId: entry.id,
                                })
                              }
                            >
                              作为新子代理派发
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {r?.action === "direct_reply" && <><MarkdownContent content={r.reply} />
                      {r.evidence?.map(e=><button type="button" key={e.taskId} className="btn" onClick={()=>onOpenTask(e.taskId)}>
                        {e.title} · 查看依据 {e.seq?"#"+e.seq:""}</button>)}</>}
                  </div>
                </div>
              );
            })}
            <div ref={bottomRef} />
          </section>
        </div>
      </div>
      {showJumpButton && (
        <button type="button" className="scroll-bottom-fab" onClick={() => scrollToBottom()}>
          <ArrowDown size={13} aria-hidden="true" />
          <span>回到底部</span>
        </button>
      )}
      </div>

      <ConfirmDialog
        open={clearConfirmOpen}
        title={
          effectiveScope === "project" && activeProject
            ? `清空「${activeProject.name}」的助理对话？`
            : "清空全部项目的助理对话？"
        }
        tone="danger"
        confirmLabel="确认清空"
        busy={clearingFeed}
        onCancel={() => setClearConfirmOpen(false)}
        onConfirm={async () => {
          setClearingFeed(true);
          try {
            await onClearFeed();
            setClearConfirmOpen(false);
          } finally {
            setClearingFeed(false);
          }
        }}
        description={
          <p>
            仅清除当前范围的主对话历史记录，不会删除已派发的子代理任务或本地代码文件。
          </p>
        }
      />

      <footer className="composer-dock">{composerBoxNode}</footer>
    </>
  );
}
