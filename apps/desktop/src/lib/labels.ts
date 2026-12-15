import type { TaskStatus, VerificationStatus } from "@personal-agent/shared";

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

export function friendlyStatusLabel(status: TaskStatus): string {
  const map: Record<TaskStatus, string> = {
    needs_input: "待我处理",
    running: "进行中",
    queued: "排队中",
    ready_for_review: "待验收",
    paused: "已暂停",
    rate_limited: "限流等待",
    archived: "已完成",
    cancelled: "已取消",
    failed: "遇到问题",
  };
  return map[status] ?? status;
}

export function statusTone(status: TaskStatus): "amber" | "blue" | "sage" | "rose" | "neutral" {
  if (status === "needs_input") return "amber";
  if (status === "running" || status === "queued") return "blue";
  if (status === "ready_for_review" || status === "archived") return "sage";
  if (status === "failed" || status === "rate_limited") return "rose";
  return "neutral";
}

export function friendlyVerificationLabel(
  status: VerificationStatus,
  evidence?: string | null
): string {
  const kindMatch = evidence?.match(/^kind=(\w+)/m)?.[1];
  const cmdMatch = evidence?.match(/^command=(.+)$/m)?.[1]?.trim();
  const sourceMatch = evidence?.match(/^source=(\w+)/m)?.[1];
  const changedDuring = Boolean(evidence?.includes("校验期间工作区文件发生变化"));

  if (status === "verified_pass") {
    if (kindMatch === "test") return "测试已通过";
    if (kindMatch === "typecheck") return "类型检查已通过（未运行单测）";
    if (kindMatch === "build") return "构建校验已通过（未运行单测）";
    if (kindMatch === "custom" && cmdMatch) return `自定义命令已通过（${cmdMatch}）`;
    if (cmdMatch) return `校验已通过（${cmdMatch}）`;
    return sourceMatch === "harness_exec" ? "指定校验已通过" : "校验状态待确认";
  }
  if (status === "failed") {
    if (kindMatch === "test") return "测试未通过，请查看详情";
    if (kindMatch === "typecheck") return "类型检查未通过，请查看详情";
    if (kindMatch === "build") return "构建校验未通过，请查看详情";
    return cmdMatch ? `自定义命令未通过（${cmdMatch}）` : "校验未通过，请查看详情";
  }
  if (changedDuring) return "校验期间文件有变化，请重新校验";
  return "尚未运行校验";
}

export function friendlyMergeAdvice(reason?: string, detail?: string): string {
  switch (reason) {
    case "candidate_changed_since_review":
      return "检测到工作区文件刚刚有新改动，已为你自动更新右侧改动预览，确认无误后再点一次「合并改动」。";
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
      return "应用补丁后的文件内容字节校验与审阅快照不一致，已保留任务隔离工作区供你核对。";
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
    case "run_started":
      return `${friendlyExecutorName(String(payload.executorId ?? ""))} 开始处理`;
    case "approval_requested":
      return `等待你的确认：${String(payload.toolSummary ?? payload.toolName ?? "敏感操作")}`;
    case "approval_resolved":
      return payload.status === "approved_once" ? "你已允许执行这次操作" : "已拒绝本次操作";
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
    case "upstream_diagnostic":
      return "检测到外部订阅限流或配额波动";
    default:
      return null;
  }
}
