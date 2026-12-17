import {
  formatVerificationLabel,
  friendlyEffortLabel,
  type ApprovalPolicy,
  type Delivery,
  type TaskStatus,
  type VerificationStatus,
} from "@personal-agent/shared";

export const APPROVAL_POLICY_OPTIONS: Array<{
  value: ApprovalPolicy;
  label: string;
  shortLabel: string;
  description: string;
  requiresGitIsolation: boolean;
}> = [
  {
    value: "strict",
    label: "每步确认",
    shortLabel: "每步确认",
    description: "写文件与执行命令都弹出审批卡",
    requiresGitIsolation: false,
  },
  {
    value: "on_request",
    label: "高风险确认（推荐）",
    shortLabel: "高风险确认",
    description: "隔离区内文件编辑自动通过，执行命令与敏感操作需确认",
    requiresGitIsolation: false,
  },
  {
    value: "auto_workspace",
    label: "工作区自动审批",
    shortLabel: "工作区自动审批",
    description: "Git 直接开发和隔离开发均适用。常规查询、编辑、构建和测试自动通过并留账，删除、越界和未知命令需确认。",
    requiresGitIsolation: true,
  },
  {
    value: "full_auto",
    label: "完全跳过审批（高危）",
    shortLabel: "跳过审批",
    description: "仅限 Git 独立分支沙箱：直接透传 CLI 跳过审批，不推荐用于主力分支",
    requiresGitIsolation: true,
  },
];

export function friendlyApprovalPolicyLabel(policy?: ApprovalPolicy | null): string {
  return APPROVAL_POLICY_OPTIONS.find((p) => p.value === policy)?.shortLabel ?? "高风险确认";
}

export function approvalPolicyTone(policy?: ApprovalPolicy | null): "neutral" | "amber" | "rose" | "blue" {
  if (policy === "full_auto") return "rose";
  if (policy === "auto_workspace") return "amber";
  if (policy === "strict") return "blue";
  return "neutral";
}

export { friendlyEffortLabel };

/**
 * U05: Single source of truth for grouping tasks across Sidebar, Kanban Board, and project badges.
 * - `failed` and `rate_limited` are surfaced under "待我处理" (never buried in archived/completed).
 * - `archived` and `cancelled` live under "已结束" (never conflated with failures).
 */
export const TASK_GROUPS: Array<{
  key: "needs_attention" | "active" | "answers" | "review" | "closed";
  label: string;
  dot: "amber" | "blue" | "sage" | "neutral";
  statuses: TaskStatus[];
}> = [
  { key: "needs_attention", label: "待我处理", dot: "amber", statuses: ["needs_input", "failed", "rate_limited"] },
  { key: "active", label: "执行与等待", dot: "blue", statuses: ["running", "queued", "paused"] },
  { key: "answers", label: "分析完成", dot: "sage", statuses: ["answered"] },
  { key: "review", label: "验收", dot: "sage", statuses: ["ready_for_review","accepted"] },
  { key: "closed", label: "已结束", dot: "neutral", statuses: ["archived", "cancelled"] },
];

export const ACTIVE_TASK_GROUPS = TASK_GROUPS.filter((g) => g.key !== "closed");
export const CLOSED_TASK_STATUSES: TaskStatus[] = ["archived", "cancelled"];

export function isProjectBadgeTaskStatus(status: TaskStatus): boolean {
  return (
    status === "needs_input" ||
    status === "failed" ||
    status === "rate_limited" ||
    status === "running" ||
    status === "ready_for_review"
  );
}

export function friendlyExecutorName(executorId: string | null | undefined): string {
  if (!executorId) return "默认助理";
  const map: Record<string, string> = {
    "agy-acp": "AGY",
    "codex-exec": "Codex",
    "direct-llm": "DeepSeek",
    "opencode-acp": "OpenCode",
  };
  return map[executorId] ?? executorId;
}

export function friendlyStatusLabel(status: TaskStatus, delivery?: Delivery): string {
  if (status === "failed" && delivery) {
    if (delivery.status === "partial") return "部分完成";
    if (delivery.status === "blocked") return "执行受阻";
    if (delivery.status === "unverified") return "未确认完成";
  }
  const map: Record<TaskStatus, string> = {
    needs_input: "待我处理",
    running: "进行中",
    queued: "排队中",
    answered: "分析完成",
    accepted: "已验收",
    ready_for_review: "待验收",
    paused: "已暂停",
    rate_limited: "限流等待",
    archived: "已归档",
    cancelled: "已取消",
    failed: "遇到问题",
  };
  return map[status] ?? status;
}

export function statusTone(status: TaskStatus): "amber" | "blue" | "sage" | "rose" | "neutral" {
  if (status === "needs_input") return "amber";
  if (status === "running" || status === "queued") return "blue";
  if (status === "accepted" || status === "ready_for_review" || status === "archived") return "sage";
  if (status === "failed" || status === "rate_limited") return "rose";
  return "neutral";
}

export function friendlyVerificationLabel(
  status: VerificationStatus,
  evidence?: string | null,
  executorSelfReport?: string | null
): string {
  return formatVerificationLabel(status, evidence, executorSelfReport);
}

export function friendlyMergeAdvice(reason?: string, detail?: string): string {
  switch (reason) {
    case "candidate_changed_since_review":
      return "工作区或暂存区与审阅快照不一致，请重新核对改动后再交付。";
    case "staged_content_conflict":
      return "同一文件的暂存版本与磁盘版本不同，已暂停交付。请在任务工作区核对并保存两个版本，确认内容后重新审阅。";
    case "target_repo_dirty":
      return "你的本地主目录有尚未提交的改动，为避免覆盖你的代码已暂停合并。建议先提交或暂存本地改动，或点击「在 IDE 打开」处理。";
    case "target_branch_changed":
      return "你当前切换到了其他分支，请切回任务原来的分支后再操作。";
    case "worktree_branch_changed":
      return "任务隔离目录内的 Git 分支已被切换或处于游离状态，为防止漏交文件已中止合并，已完整保留现场。";
    case "merge_conflict":
      return "与目标分支存在代码冲突，已安全中止合并且双方改动均完整保留。建议点击「在 IDE 打开」解决冲突，或让助理继续处理。";
    case "apply_conflict":
      return "目标工作区里的部分文件与这份改动存在冲突，已安全中止且未改动你的本地文件。建议先处理本地修改，或点击「在 IDE 打开」对照处理。";
    case "apply_verification_mismatch":
      return "补丁已写入目标目录，但交付后的检查未通过。任务工作区已保留，请先核对两处改动，避免重复应用。";
    case "empty_diff":
      return "当前没有可应用的代码文件改动。";
    default:
      return detail ?? "操作未完成，任务改动已完整保留。";
  }
}

export function friendlyEventSummary(eventType: string, payload: Record<string, unknown>): string | null {
  switch (eventType) {
    case "task_created":
      return "派发了子代理任务";
    case "task_supplemented":
      return payload.queued ? "已排队追加一条补充说明" : "已立即补充新要求";
    case "run_started": {
      const modelNote = payload.modelId ? ` · ${String(payload.modelId)}` : "";
      const effortNote = payload.reasoningEffort ? ` (${friendlyEffortLabel(String(payload.reasoningEffort))})` : "";
      return `${friendlyExecutorName(String(payload.executorId ?? ""))}${modelNote}${effortNote} 开始处理`;
    }
    case "route_decision":
      return payload.reason ? `自动分流：${String(payload.reason)}` : null;
    case "approval_requested":
      return `等待你的确认：${String(payload.toolSummary ?? payload.toolName ?? "敏感操作")}`;
    case "approval_resolved":
      if (payload.status === "auto_approved_by_policy") {
        return `规则自动放行：${String(payload.toolSummary ?? payload.toolName ?? "安全操作")}`;
      }
      if (payload.status === "approved_for_task") {
        return "你已允许并设为本任务放行同类操作";
      }
      return payload.status === "approved_once" ? "你已允许执行这次操作" : `已拒绝本次操作${payload.reason ? `（${String(payload.reason)}）` : ""}`;
    case "cancel_requested":
      return "已请求暂停/停止当前操作";
    case "handoff_started":
      return `交接给 ${friendlyExecutorName(String(payload.toExecutor ?? ""))} 继续`;
    case "snapshot_captured":
      return `已整理本次改动（共 ${Number(payload.changedFileCount ?? 0)} 个文件）`;
    case "merge_attempted":
      return payload.mergeStatus === "applied"
        ? "已将改动应用到本地工作区（未自动提交）"
        : payload.mergeStatus === "merged"
          ? "已合并改动到目标分支"
          : "应用/合并暂未完成，已保留改动";
    case "run_progress":
      return String(payload.text ?? "");
    case "plan_updated": {
      const steps = Array.isArray(payload.steps) ? payload.steps : [];
      if (steps.length === 0) return null;
      const done = steps.filter(
        (s) => s && typeof s === "object" && ((s as { status?: string }).status === "done" || (s as { status?: string }).status === "skipped")
      ).length;
      return `更新执行步骤（${done}/${steps.length} 已完成）`;
    }
    case "upstream_diagnostic":
      if (payload.kind === "shadow_switch") return payload.enabled ? "已开启影子监督" : "已关闭影子监督";
      if (payload.kind === "shadow_result") return "影子监督记录 · " + payload.summary;
      if (payload.kind === "shadow_evidence") return "监督线索 · " + payload.trigger;
      if (payload.kind === "report_unavailable") return "未能归档原始报告，已保留回答";
      if (payload.kind === "write_denied") return "只读模式已拒绝文件写入";
      if (payload.kind === "upstream_error") return "执行器报告错误";
      return "检测到外部订阅限流或配额波动";
    default:
      return null;
  }
}
