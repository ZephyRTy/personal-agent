import type { CommandRouteResult, SubmitCommandInput, Task } from "@personal-agent/shared";
import { DirectLlmAdapter } from "../executors/direct-llm.ts";
import { TaskRuntimeEngine } from "../runtime/engine.ts";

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

    // 2. Explicit task follow-up -> append instruction & handoff/resume
    if (explicitTaskId) {
      const task = this.runtime.store.getTask(explicitTaskId);
      if (!task) throw new Error(`Target task not found: ${explicitTaskId}`);
      this.runtime.store.updateTaskBrief(task.id, { nextStep: anchors.cleanText });
      await this.runtime.handoffOrResumeTask(task.id, {
        executorId: explicitExecutorId,
        modelId: input.modelId,
        additionalInstruction: anchors.cleanText,
      });
      const res: CommandRouteResult = {
        action: "task_appended",
        deduplicated: false,
        taskId: task.id,
        message: `已将补充指令投递至任务 ${task.title}`,
      };
      this.runtime.store.appendEvent({
        idempotencyKey: input.idempotencyKey,
        taskId: task.id,
        eventType: "route_decision",
        payload: { action: res.action, text: anchors.cleanText, cachedRouteResult: res },
      });
      return res;
    }

    // 3. Direct read-only Q&A if user explicitly anchored @deepseek / direct-llm without a write project
    if (explicitExecutorId === "direct-llm" && this.directLlm?.isConfigured()) {
      const handle = await this.directLlm.startRun({
        taskId: "direct",
        runId: "direct",
        cwd: process.cwd(),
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

    // 4. Default: create and dispatch a new independent task
    const title = anchors.cleanText.length > 48 ? `${anchors.cleanText.slice(0, 48)}…` : anchors.cleanText;
    const created = await this.runtime.createAndStartTask({
      idempotencyKey: input.idempotencyKey,
      projectId: resolvedProject?.id ?? null,
      title,
      goal: anchors.cleanText,
      constraints: input.constraints,
      executorId: explicitExecutorId,
      modelId: input.modelId,
      permLevel: input.permLevel,
    });

    return {
      action: "task_created",
      deduplicated: created.deduplicated,
      task: created.task,
      runId: created.run?.id ?? null,
    };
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
