import type { Task } from "@personal-agent/shared";
import type { HarnessStore } from "../db/store.ts";

const statusLabels: Record<Task["status"], string> = {
  queued: "等待执行",
  running: "执行中，具体步骤未知",
  needs_input: "等待输入",
  paused: "已暂停",
  rate_limited: "执行器限流",
  accepted: "本轮已验收，可继续补充",
  ready_for_review: "待人工验收",
  answered: "已答复",
  archived: "已归档",
  cancelled: "已取消",
  failed: "执行失败",
};

export function supervise(store: HarnessStore, task: Task, verification: string,
  empty?:{kernel:number;requirements:number;reason?:string}) {
  const control = empty ?? store.coordination(task.id);
  const run = empty ? undefined : store.listRunsByTask(task.id).find((r) => r.leaseVersion === task.leaseVersion);
  const event = run ? store.latestActivity(task.id, run.id) : null;
  const approval = !task.activeRunId ? undefined : store
    .listApprovals(task.id)
    .find((a) => a.runId === task.activeRunId && a.status === "pending");
  const blocked = approval
    ? "等待审批 · " + approval.toolName
    : run?.stopState === "stop_requested"
      ? "等待确认进程退出"
      : task.status === "needs_input"
        ? "等待用户决定是否继续"
        : task.status === "failed" || task.status === "rate_limited"
          ? run?.errorMessage?.slice(0, 120) || "原因未知"
          : "";
  const step =
    task.status === "running" && event?.eventType === "run_progress"
      ? String(event.payload.text || "具体步骤未知").slice(0, 150)
      : statusLabels[task.status];
  const receipts = empty ? [] : store.receipts(task.id);
  const needsAction =
    verification !== "验证中" &&
    (!!approval || ["needs_input", "ready_for_review", "failed", "paused", "rate_limited"].includes(task.status));
  const summary = [
    step,
    blocked,
    task.status==="paused" && !run ? empty?.reason ?? store.meta<string>(task.id,"queueError") : "",
    needsAction ? "待你处理" : "",
    event ? "最后活动 " + event.createdAt + " #" + event.seq : "最后活动未知",
    ...receipts
      .slice(-3)
      .map(
        (r) =>
          "补充「" +
          String(r.text).slice(0, 40) +
          "」" +
          r.state +
          (r.evidence ? " #" + r.evidence : "（无采用回执）"),
      ),
    verification,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    summary,
    needsAction,
    seq: event?.seq,
    verification,
    kernel: !!control.kernel,
    requirements: control.requirements,
  };
}

export function progressQuery(text: string) {
  if (/^(?:请问|问一下|告诉我|帮我看看)?(?:你|你们|子代理|子任务|这个任务)?(?:现在|目前|当前|这会儿)?(?:正在|在)?(?:干嘛|干啥|干什么|做什么|做啥|忙什么|到哪一步了|进行到哪一步了|卡住了吗|完成了吗|做完了吗|有什么进展)(?:呢|了)?[？?。！!\s]*$/u.test(text.replace(/\s+/g, ""))) return true;
  return /^(?:请|帮我|看看|查一下|现在|当前|这个|该|任务|我的|子任务|项目|的|一下|\s)*(?:进度(?:如何|怎样|怎么样|到哪了)?|进展(?:如何|怎样|怎么样|到哪了)?|做到哪(?:里)?了|卡在哪(?:里)?了?|有什么阻塞|哪个任务需要我处理|哪些任务需要我处理|有什么需要我处理的|(?:[^，。！？,!?]{0,30})(?:采用了吗|采纳了吗|是否已采用|送达了吗|排队了吗))[？?。！!\s]*$/.test(
    text,
  );
}
