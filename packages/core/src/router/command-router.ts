import type { CommandRouteResult, PermissionLevel, SubmitCommandInput, Task } from "@personal-agent/shared";
import { DirectLlmAdapter } from "../executors/direct-llm.ts";
import { detectReadOnlyConstraint, TaskRuntimeEngine } from "../runtime/engine.ts";

const EXECUTOR_ALIASES: Record<string, string> = {
  agy: "agy-acp",
  "agy-acp": "agy-acp",
  codex: "codex-exec",
  "codex-exec": "codex-exec",
  deepseek: "direct-llm",
  "direct-llm": "direct-llm",
  opencode: "opencode-acp",
  "opencode-acp": "opencode-acp",
};

interface ParsedAnchors {
  cleanText: string;
  projectAnchor?: string;
  taskAnchor?: string;
  executorAnchor?: string;
}

export function parseAnchors(raw: string): ParsedAnchors {
  let executorAnchor: string | undefined;
  let projectAnchor: string | undefined;
  let taskAnchor: string | undefined;

  const tokens = raw.split(/\s+/);
  const kept: string[] = [];

  for (const tok of tokens) {
    if (tok.startsWith("@") && tok.length > 1) {
      const name = tok.slice(1).toLowerCase();
      if (EXECUTOR_ALIASES[name]) {
        executorAnchor = EXECUTOR_ALIASES[name];
        continue;
      }
      if (name.startsWith("tsk_")) {
        taskAnchor = tok.slice(1);
        continue;
      }
      if (!projectAnchor) {
        projectAnchor = tok.slice(1);
        continue;
      }
    }
    kept.push(tok);
  }

  return {
    cleanText: kept.join(" ").trim() || raw.trim(),
    projectAnchor,
    taskAnchor,
    executorAnchor,
  };
}

function detectControlIntent(text: string): "pause" | "resume" | "cancel" | null {
  const t = text.trim().toLowerCase();
  if (/^(暂停|先停|先暂停|pause|stop)\b/.test(t) || /(先暂停|先停一下|暂停一下)$/.test(t)) {
    return "pause";
  }
  if (/^(继续|恢复|接着做|resume|continue)\b/.test(t)) {
    return "resume";
  }
  if (/^(取消|中止|别做了|cancel|abort)\b/.test(t)) {
    return "cancel";
  }
  return null;
}

/**
 * Detects conversational follow-up constraints / supplements (e.g. "先出方案，不要改代码", "补充一下...", "顺便...")
 * that should attach to the active/recent subagent instead of spawning a bogus second subagent.
 */
export function detectFollowUpSupplementIntent(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 120) return false;
  if (/https?:\/\//i.test(t)) return false;
  if (detectReadOnlyConstraint(t)) return true;
  return /^(补充|另外|顺便|还有|再加|加上|改成|改用|换成|先别|别|不要|注意|记住|等等|顺带|帮我再|对了|把刚才|上面的|这个任务)/.test(
    t
  );
}

/**
 * Extracts a clean, human-readable task title without ugly truncated URLs.
 */
export function deriveReadableTitle(raw: string): string {
  const trimmed = raw.trim();
  const urlMatch = trimmed.match(/https?:\/\/\S+/i);
  if (urlMatch) {
    const url = urlMatch[0];
    const withoutUrls = trimmed.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " ").trim();
    const sourceLabel = /larksuite\.com|feishu\.cn/i.test(url)
      ? "飞书文档"
      : /github\.com/i.test(url)
        ? "GitHub 链接"
        : /notion\.so/i.test(url)
          ? "Notion 文档"
          : "外部链接";
    if (withoutUrls) {
      const cleaned = withoutUrls.replace(/一下|这个|这份/g, "").trim() || withoutUrls;
      const candidate = `${cleaned}（${sourceLabel}）`;
      return candidate.length > 42 ? `${candidate.slice(0, 42)}…` : candidate;
    }
    return `查看${sourceLabel}`;
  }
  const singleLine = trimmed.replace(/\s+/g, " ");
  return singleLine.length > 42 ? `${singleLine.slice(0, 42)}…` : singleLine;
}

function inferInitialPermLevel(text: string): PermissionLevel | undefined {
  if (detectReadOnlyConstraint(text)) return "read_only";
  const t = text.trim().toLowerCase();
  const isAnalysisRequest = /(分析一下|梳理一下|帮我看看|评估一下|先看下|调研|拆解需求|评审)/.test(t);
  const hasWriteIntent = /(修改|修复|实现|编写|新增|重构|写一个|开发|改动|改一下|补齐|加一个|删除|fix|implement|refactor|write:)/.test(
    t
  );
  if (isAnalysisRequest && !hasWriteIntent) return "read_only";
  return undefined;
}

export class CommandRouter {
  private readonly runtime: TaskRuntimeEngine;
  private readonly directLlm?: DirectLlmAdapter;

  constructor(runtime: TaskRuntimeEngine, directLlm?: DirectLlmAdapter) {
    this.runtime = runtime;
    this.directLlm = directLlm;
  }

  async handleCommand(input: SubmitCommandInput): Promise<CommandRouteResult> {
    // T01: Strict idempotency check before doing any work
    const existingEvent = this.runtime.store.getEventByIdempotencyKey(input.idempotencyKey);
    if (existingEvent) {
      if (existingEvent.eventType === "task_created" && existingEvent.taskId) {
        const task = this.runtime.store.getTask(existingEvent.taskId);
        if (task) {
          return {
            action: "task_created",
            deduplicated: true,
            task,
            runId: task.activeRunId,
          };
        }
      }
      if (existingEvent.payload?.cachedRouteResult) {
        return {
          ...(existingEvent.payload.cachedRouteResult as CommandRouteResult),
          deduplicated: true,
        };
      }
    }

    const anchors = parseAnchors(input.text);
    const explicitTaskId = input.taskId ?? anchors.taskAnchor;
    const explicitExecutorId = input.executorId ?? anchors.executorAnchor;
    const anchoredProject = anchors.projectAnchor
      ? this.runtime.store.findProjectByName(anchors.projectAnchor)
      : null;
    const resolvedProject =
      anchoredProject ?? (input.projectId ? this.runtime.store.getProject(input.projectId) : null);

    // 1. Control intent fast-path (pause / resume / cancel) — scoped to active project when provided
    const control = detectControlIntent(anchors.cleanText);
    if (control) {
      const target = this.resolveControlTarget(control, explicitTaskId, resolvedProject?.id);
      if (target.kind === "ambiguous") {
        const res: CommandRouteResult = {
          action: "disambiguation_required",
          deduplicated: false,
          prompt: `当前有多个任务可${control === "pause" ? "暂停" : control === "resume" ? "恢复" : "取消"}，请选择具体任务：`,
          candidates: target.candidates.map((t) => ({
            taskId: t.id,
            title: t.title,
            status: t.status,
            projectId: t.projectId,
          })),
        };
        this.runtime.store.appendEvent({
          idempotencyKey: input.idempotencyKey,
          eventType: "route_decision",
          payload: { action: res.action, cachedRouteResult: res },
        });
        return res;
      }
      if (target.kind === "none") {
        return {
          action: "direct_reply",
          deduplicated: false,
          reply: "当前没有可操作的对应任务。",
          executorId: "router",
        };
      }

      if (control === "pause") {
        await this.runtime.pauseTask(target.task.id, "command_router_pause");
      } else if (control === "cancel") {
        await this.runtime.cancelTask(target.task.id, "command_router_cancel");
      } else {
        await this.runtime.handoffOrResumeTask(target.task.id, {
          executorId: explicitExecutorId,
          modelId: input.modelId,
        });
      }

      const updated = this.runtime.store.getTask(target.task.id)!;
      const res: CommandRouteResult = {
        action: "control_executed",
        deduplicated: false,
        control,
        taskId: updated.id,
        status: updated.status,
      };
      this.runtime.store.appendEvent({
        idempotencyKey: input.idempotencyKey,
        taskId: updated.id,
        eventType: "route_decision",
        payload: { action: res.action, control, cachedRouteResult: res },
      });
      return res;
    }

    // 2. Explicit task supplement -> append instruction & persist constraints cleanly
    if (explicitTaskId) {
      const out = await this.runtime.appendInstruction(explicitTaskId, {
        text: anchors.cleanText,
        mode: "interrupt",
        executorId: explicitExecutorId,
        modelId: input.modelId,
        permLevelOverride: input.permLevel,
        addAsConstraint: detectReadOnlyConstraint(anchors.cleanText),
      });
      const res: CommandRouteResult = {
        action: "task_appended",
        deduplicated: false,
        taskId: out.task.id,
        queued: out.queued,
        message: `已将补充说明传达给「${out.task.title}」`,
      };
      this.runtime.store.appendEvent({
        idempotencyKey: input.idempotencyKey,
        taskId: out.task.id,
        eventType: "route_decision",
        payload: { action: res.action, text: anchors.cleanText, cachedRouteResult: res },
      });
      return res;
    }

    // 3. Conversational follow-up / constraint detection (prevents spawning a bogus 2nd subagent!)
    if (!input.forceNewTask && detectFollowUpSupplementIntent(anchors.cleanText)) {
      const target = this.resolveRecentSupplementTarget(resolvedProject?.id);
      if (target.kind === "single") {
        const out = await this.runtime.appendInstruction(target.task.id, {
          text: anchors.cleanText,
          mode: "interrupt",
          executorId: explicitExecutorId,
          modelId: input.modelId,
          permLevelOverride: input.permLevel,
          addAsConstraint: true,
        });
        const res: CommandRouteResult = {
          action: "task_appended",
          deduplicated: false,
          taskId: out.task.id,
          queued: out.queued,
          message: `已自动将补充说明追加给子代理「${out.task.title}」`,
        };
        this.runtime.store.appendEvent({
          idempotencyKey: input.idempotencyKey,
          taskId: out.task.id,
          eventType: "route_decision",
          payload: { action: res.action, text: anchors.cleanText, autoAttached: true, cachedRouteResult: res },
        });
        return res;
      }
      if (target.kind === "ambiguous") {
        const res: CommandRouteResult = {
          action: "disambiguation_required",
          deduplicated: false,
          prompt: "这条补充说明要追加给哪个进行中的子代理？",
          candidates: target.candidates.map((t) => ({
            taskId: t.id,
            title: t.title,
            status: t.status,
            projectId: t.projectId,
          })),
        };
        this.runtime.store.appendEvent({
          idempotencyKey: input.idempotencyKey,
          eventType: "route_decision",
          payload: { action: res.action, cachedRouteResult: res },
        });
        return res;
      }
    }

    // 4. Direct read-only Q&A if user explicitly anchored @deepseek / direct-llm
    if (explicitExecutorId === "direct-llm" && this.directLlm?.isConfigured()) {
      const handle = await this.directLlm.startRun({
        taskId: "direct",
        runId: "direct",
        cwd: resolvedProject?.rootPath ?? process.cwd(),
        prompt: anchors.cleanText,
        modelId: input.modelId,
        permLevel: "read_only",
        logFilePath: "",
        onStream: () => undefined,
        onPermissionRequest: async () => ({ outcome: "cancelled", reason: "read_only" }),
      });
      const out = await handle.done;
      const res: CommandRouteResult = {
        action: "direct_reply",
        deduplicated: false,
        reply: out.summary || out.errorMessage || "(empty reply)",
        executorId: this.directLlm.id,
      };
      this.runtime.store.appendEvent({
        idempotencyKey: input.idempotencyKey,
        eventType: "route_decision",
        payload: { action: res.action, cachedRouteResult: res },
      });
      return res;
    }

    // 5. Default: dispatch a new subagent task from Super Assistant
    const title = deriveReadableTitle(anchors.cleanText);
    const inferredPermLevel = input.permLevel ?? inferInitialPermLevel(anchors.cleanText);
    const initialConstraints = [...(input.constraints ?? [])];
    if (detectReadOnlyConstraint(anchors.cleanText) && !initialConstraints.includes(anchors.cleanText)) {
      initialConstraints.push(anchors.cleanText);
    }

    const created = await this.runtime.createAndStartTask({
      idempotencyKey: input.idempotencyKey,
      projectId: resolvedProject?.id ?? null,
      title,
      goal: anchors.cleanText,
      constraints: initialConstraints,
      executorId: explicitExecutorId,
      modelId: input.modelId,
      permLevel: inferredPermLevel,
    });

    return {
      action: "task_created",
      deduplicated: created.deduplicated,
      task: created.task,
      runId: created.run?.id ?? null,
    };
  }

  private resolveRecentSupplementTarget(
    projectId?: string
  ): { kind: "single"; task: Task } | { kind: "ambiguous"; candidates: Task[] } | { kind: "none" } {
    const all = this.runtime.store.listTasks(projectId ? { projectId } : undefined);
    const active = all.filter(
      (t) => t.status === "running" || t.status === "needs_input" || t.status === "queued" || t.status === "paused"
    );
    if (active.length === 1) return { kind: "single", task: active[0] };
    if (active.length > 1) return { kind: "ambiguous", candidates: active.slice(0, 5) };

    // If none is actively running, check if one just finished within the last 15 minutes
    const cutoff = Date.now() - 15 * 60_000;
    const recentReview = all.filter(
      (t) => t.status === "ready_for_review" && Date.parse(t.updatedAt) >= cutoff
    );
    if (recentReview.length === 1) return { kind: "single", task: recentReview[0] };
    return { kind: "none" };
  }

  private resolveControlTarget(
    control: "pause" | "resume" | "cancel",
    explicitTaskId?: string,
    projectId?: string
  ): { kind: "single"; task: Task } | { kind: "ambiguous"; candidates: Task[] } | { kind: "none" } {
    if (explicitTaskId) {
      const t = this.runtime.store.getTask(explicitTaskId);
      return t ? { kind: "single", task: t } : { kind: "none" };
    }

    const all = this.runtime.store.listTasks(projectId ? { projectId } : undefined);
    const candidates =
      control === "resume"
        ? all.filter((t) => t.status === "paused" || t.status === "rate_limited")
        : all.filter((t) => t.status === "running" || t.status === "needs_input" || t.status === "queued");

    if (candidates.length === 0) return { kind: "none" };
    if (candidates.length === 1) return { kind: "single", task: candidates[0] };
    return { kind: "ambiguous", candidates: candidates.slice(0, 5) };
  }
}
