import {
  detectExecutorDirective,
  executorForAlias,
  selectExecutorByPolicy,
  type CommandRouteResult,
  type PermissionLevel,
  type SubmitCommandInput,
  type Task,
} from "@personal-agent/shared";
import { DirectLlmAdapter } from "../executors/direct-llm.ts";
import { detectReadOnlyConstraint, TaskRuntimeEngine } from "../runtime/engine.ts";
import type { AssistantBrain, BrainProviderPref } from "./assistant-brain.ts";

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
      const executorId = executorForAlias(name);
      if (executorId) {
        executorAnchor = executorId;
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

export function detectControlIntent(text: string): "pause" | "resume" | "cancel" | null {
  const t = text.trim();
  const lower = t.toLowerCase();
  // Guard against normal technical questions or dev requests mentioning "暂停/取消/继续" (CR-04)
  const looksLikeDevQuery =
    t.length > 48 ||
    /(功能|接口|逻辑|机制|原理|怎么|如何|为什么|实现|设计|修复|重构|代码|方案|文档|订单|按钮|状态|流程|测试)/.test(t);

  // CR-04: Never use ASCII \b after CJK characters; require explicit end/whitespace/punctuation boundary
  // U06: Also support natural Chinese control commands targeting a task/subagent (e.g. "先暂停当前进行中的子代理")
  const hasTaskTargetObject = /(?:当前|刚才|刚刚|这个|那个|上面|正在|进行中|活跃|运行中)?.*(?:子代理|任务|代理|它)$/.test(
    t.replace(/[。！!？?.]+$/, "")
  );

  if (
    /^(?:先?暂停|先停(?:一下)?|暂停一下)(?:$|[\s，,。.!！?？])/.test(t) ||
    /(?:先暂停|先停一下|暂停一下)$/.test(t) ||
    (!looksLikeDevQuery && hasTaskTargetObject && /^(?:帮我|请)?(?:先?暂停|先停(?:一下)?|暂停一下)/.test(t)) ||
    /^(?:pause|stop)(?:$|[\s,.!?])/.test(lower)
  ) {
    return "pause";
  }
  if (
    /^(?:继续|恢复|接着做|继续执行|继续吧)(?:$|[\s，,。.!！?？])/.test(t) ||
    (!looksLikeDevQuery && hasTaskTargetObject && /^(?:帮我|请)?(?:继续|恢复|接着做|继续执行)/.test(t)) ||
    /^(?:resume|continue)(?:$|[\s,.!?])/.test(lower)
  ) {
    return "resume";
  }
  if (
    /^(?:取消|中止|别做了|停止任务|算了不做了)(?:$|[\s，,。.!！?？])/.test(t) ||
    (!looksLikeDevQuery && hasTaskTargetObject && /^(?:帮我|请)?(?:取消|中止|停止)/.test(t)) ||
    /^(?:cancel|abort)(?:$|[\s,.!?])/.test(lower)
  ) {
    return "cancel";
  }
  return null;
}

function detectSimpleMetaChat(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (t.length > 40) return false;
  return /^(你好|hi|hello|在吗|你是谁|你是什么模型|你用的什么模型|当前是什么模型|你能做什么|帮我介绍一下你自己|what model are you|who are you)[？?！!。.]*$/.test(
    t
  );
}

/**
 * Detects conversational follow-up constraints / supplements (including common typos like "支出方案，不改代码")
 * that should attach to the active/recent subagent instead of spawning a bogus second subagent.
 */
export function detectFollowUpSupplementIntent(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 120) return false;
  if (/https?:\/\//i.test(t)) return false;
  if (detectReadOnlyConstraint(t)) return true;
  return /^(补充|另外|顺便|还有|再加|加上|改成|改用|换成|先别|别|不要|不改|只出|支出方案|注意|记住|等等|顺带|帮我再|对了|把刚才|上面的|这个任务)/.test(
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
  const isAnalysisRequest = /(分析一下|分析|看下|看看|梳理|评估|调研|拆解需求|评审|审计|审查|复核|出方案|\baudit\b)/.test(t);
  const hasWriteIntent = /(修改|修复|实现|编写|新增|重构|写一个|开发|改动|改一下|补齐|加一个|删除|fix|implement|refactor|write:)/.test(
    t
  );
  if (isAnalysisRequest && !hasWriteIntent) return "read_only";
  return undefined;
}

export class CommandRouter {
  private readonly runtime: TaskRuntimeEngine;
  private readonly directLlm?: DirectLlmAdapter;
  private readonly brain?: AssistantBrain;
  private recentTurnsByScope = new Map<string, Array<{ role: "user" | "assistant"; text: string }>>();
  private scopeEpoch = new Map<string, number>();
  private globalClearEpoch = 0;

  constructor(runtime: TaskRuntimeEngine, directLlm?: DirectLlmAdapter, brain?: AssistantBrain) {
    this.runtime = runtime;
    this.directLlm = directLlm;
    this.brain = brain;
  }

  private getScopeEpoch(scopeKey: string): string {
    return `${this.globalClearEpoch}:${this.scopeEpoch.get(scopeKey) ?? 0}`;
  }

  getScopeEpochForProject(projectId?: string | null): string {
    return this.getScopeEpoch(projectId ?? "__global__");
  }

  /** CR-06: Synchronously invalidates in-memory conversation cache and bumps global or per-scope epoch. */
  clearScopeHistory(projectId?: string | null): void {
    if (projectId === undefined) {
      // Global clear invalidates EVERY scope, including brand-new projects whose first request is still in flight!
      this.globalClearEpoch += 1;
      this.recentTurnsByScope.clear();
      return;
    }
    const key = projectId ?? "__global__";
    this.scopeEpoch.set(key, (this.scopeEpoch.get(key) ?? 0) + 1);
    this.recentTurnsByScope.delete(key);
  }

  private getRecentTurns(scopeKey: string, projectId: string | null): Array<{ role: "user" | "assistant"; text: string }> {
    const cached = this.recentTurnsByScope.get(scopeKey);
    if (cached && cached.length > 0) return cached;

    // Hydrate from persisted assistant_messages so conversation context survives restarts
    const saved = this.runtime.store.listAssistantMessages({ projectId, limit: 6 });
    const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (const m of saved) {
      turns.push({ role: "user", text: m.inputText.slice(0, 300) });
      const summary =
        m.result.action === "direct_reply"
          ? m.result.reply
          : m.result.action === "task_created"
            ? `已派发子代理「${m.result.task.title}」(${m.result.task.id})`
            : m.result.action === "task_appended"
              ? m.result.message
              : m.result.action;
      turns.push({ role: "assistant", text: summary.slice(0, 300) });
    }
    if (turns.length > 0) {
      this.recentTurnsByScope.set(scopeKey, turns.slice(-12));
    }
    return turns;
  }

  private recordTurn(scopeKey: string, expectedEpoch: string, userText: string, assistantSummary: string): void {
    if (this.getScopeEpoch(scopeKey) !== expectedEpoch) return;
    const turns = this.recentTurnsByScope.get(scopeKey) ?? [];
    turns.push({ role: "user", text: userText.slice(0, 300) });
    turns.push({ role: "assistant", text: assistantSummary.slice(0, 300) });
    this.recentTurnsByScope.set(scopeKey, turns.slice(-12));
  }

  private getBrainPreference(): BrainProviderPref {
    const cfg = this.runtime.store.getExecutorConfig("direct-llm");
    const raw = cfg?.config?.assistantBrainProvider;
    if (raw === "agy" || raw === "direct-llm" || raw === "auto") return raw;
    return "auto";
  }

  private buildMetaReply(): string {
    const pref = this.getBrainPreference();
    const directReady = Boolean(this.directLlm?.isConfigured());
    const brainLabel =
      pref === "direct-llm" || (pref === "auto" && directReady)
        ? `DeepSeek / 直连模型（\`${this.directLlm?.defaultModel ?? "deepseek-chat"}\`）`
        : "AGY 官方订阅常驻对话主脑（`gemini-4-neon-low`）";
    const enabled = this.runtime.store
      .listExecutorConfigs()
      .filter((e) => e.enabled)
      .map((e) => `- **${e.displayName}**（默认模型：\`${e.defaultModel ?? "默认"}\`）`)
      .join("\n");
    return [
      `我是你的本地研发工作台 **超级助理**，负责理解你的意图、直接解答问题，并在需要读写代码仓库时为你派发和管理隔离运行的子代理。`,
      `- **当前对话主脑**：${brainLabel}`,
      `- **可调度的执行器**：\n${enabled}`,
      `你可以直接在这里讨论方案、让我分析需求文档，或者派发子代理去修改代码。你可以在「设置」中切换主脑模型。`,
    ].join("\n\n");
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
    const explicitExecutorId = input.executorId ?? anchors.executorAnchor ?? detectExecutorDirective(anchors.cleanText);
    const anchoredProject = anchors.projectAnchor
      ? this.runtime.store.findProjectByName(anchors.projectAnchor)
      : null;
    const resolvedProject =
      anchoredProject ?? (input.projectId ? this.runtime.store.getProject(input.projectId) : null);
    const scopeKey = resolvedProject?.id ?? "__global__";
    const reqEpoch = this.getScopeEpoch(scopeKey);

    // 1. Explicit control intent fast-path (pause / resume / cancel) — scoped to active project when provided
    // U06: Respect forceNewTask so explicit "dispatch as new task" can never loop back into control disambiguation
    const control = input.forceNewTask ? null : detectControlIntent(anchors.cleanText);
    if (control) {
      const res = await this.executeControl(control, explicitTaskId, resolvedProject?.id, explicitExecutorId, input);
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, `control:${res.action}`);
      return res;
    }

    // 2. Explicit task supplement (from context pill, @tsk_xxx, or disambiguation click)
    // U04: Default to `queue` from Super Assistant so active runs are not interrupted and queued items are not silently wiped
    if (explicitTaskId) {
      const out = await this.runtime.appendInstruction(explicitTaskId, {
        text: anchors.cleanText,
        mode: "queue",
        executorId: explicitExecutorId,
        modelId: input.modelId,
        reasoningEffort: input.reasoningEffort,
        permLevelOverride: input.permLevel,
        approvalPolicy: input.approvalPolicy,
        addAsConstraint: detectReadOnlyConstraint(anchors.cleanText),
      });
      const res: CommandRouteResult = {
        action: "task_appended",
        deduplicated: false,
        taskId: out.task.id,
        queued: out.queued,
        message: out.queued
          ? `已将补充说明排入「${out.task.title}」下一轮执行`
          : `已将补充说明传达给「${out.task.title}」`,
      };
      this.runtime.store.appendEvent({
        idempotencyKey: input.idempotencyKey,
        taskId: out.task.id,
        eventType: "route_decision",
        payload: { action: res.action, text: anchors.cleanText, cachedRouteResult: res },
      });
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.message);
      return res;
    }

    // 3. Explicit @deepseek direct Q&A
    if (explicitExecutorId === "direct-llm" && this.directLlm?.isConfigured()) {
      const handle = await this.directLlm.startRun({
        taskId: "direct",
        runId: "direct",
        cwd: resolvedProject?.rootPath ?? this.runtime.scratchReadOnlyDir,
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
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.reply);
      return res;
    }

    // 4. Semantic LLM Brain Routing (only when not forced to create a new task directly and no explicit non-brain executor forced)
    if (!input.forceNewTask && this.brain && !explicitExecutorId) {
      const projectTasks = this.runtime.store.listTasks(resolvedProject ? { projectId: resolvedProject.id } : undefined);
      const decision = await this.brain.decide({
        userText: anchors.cleanText,
        activeProject: resolvedProject
          ? {
              id: resolvedProject.id,
              name: resolvedProject.name,
              rootPath: resolvedProject.rootPath,
              defaultBranch: resolvedProject.defaultBranch,
            }
          : null,
        tasks: projectTasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          permLevel: t.permLevel,
          goal: t.goal,
          constraints: t.constraints,
        })),
        recentTurns: this.getRecentTurns(scopeKey, resolvedProject?.id ?? null),
        preferredProvider: this.getBrainPreference(),
        availableExecutors: this.runtime.store
          .listExecutorConfigs()
          .filter((e) => e.enabled)
          .map((e) => e.displayName),
      });

      if (decision) {
        if (decision.intent === "direct_reply" && decision.reply) {
          const res: CommandRouteResult = {
            action: "direct_reply",
            deduplicated: false,
            reply: decision.reply,
            executorId: decision.providerLabel ?? "assistant-brain",
          };
          this.runtime.store.appendEvent({
            idempotencyKey: input.idempotencyKey,
            eventType: "route_decision",
            payload: { action: res.action, brain: decision.providerLabel, cachedRouteResult: res },
          });
          this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.reply);
          return res;
        }

        if (decision.intent === "append_task" && decision.targetTaskId) {
          const target = this.runtime.store.getTask(decision.targetTaskId);
          if (target && target.status !== "archived" && target.status !== "cancelled") {
            const out = await this.runtime.appendInstruction(target.id, {
              text: anchors.cleanText,
              mode: "queue",
              executorId: explicitExecutorId,
              modelId: input.modelId,
              reasoningEffort: input.reasoningEffort,
              permLevelOverride: input.permLevel ?? decision.permLevel ?? undefined,
              approvalPolicy: input.approvalPolicy,
              addAsConstraint: Boolean(decision.addAsConstraint || detectReadOnlyConstraint(anchors.cleanText)),
            });
            const res: CommandRouteResult = {
              action: "task_appended",
              deduplicated: false,
              taskId: out.task.id,
              queued: out.queued,
              message: out.queued
                ? `已识别为对「${out.task.title}」的补充说明并排入下一轮`
                : `已识别为对「${out.task.title}」的补充说明并传达给子代理`,
            };
            this.runtime.store.appendEvent({
              idempotencyKey: input.idempotencyKey,
              taskId: out.task.id,
              eventType: "route_decision",
              payload: {
                action: res.action,
                text: anchors.cleanText,
                brain: decision.providerLabel,
                cachedRouteResult: res,
              },
            });
            this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.message);
            return res;
          }
        }

        if (decision.intent === "control_task" && decision.control) {
          const validTargetId =
            decision.targetTaskId && this.runtime.store.getTask(decision.targetTaskId)
              ? decision.targetTaskId
              : undefined;
          const res = await this.executeControl(
            decision.control,
            validTargetId,
            resolvedProject?.id,
            explicitExecutorId,
            input
          );
          this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, `control:${res.action}`);
          return res;
        }

        if (decision.intent === "disambiguate") {
          const candidates = (decision.candidateTaskIds ?? [])
            .map((id) => this.runtime.store.getTask(id))
            .filter((t): t is Task => Boolean(t));
          if (candidates.length > 0) {
            const res: CommandRouteResult = {
              action: "disambiguation_required",
              deduplicated: false,
              kind: "supplement",
              allowCreateNew: true,
              prompt: decision.prompt || "请确认这条消息要交给哪个子代理，还是另起新任务：",
              candidates: candidates.map((t) => ({
                taskId: t.id,
                title: t.title,
                status: t.status,
                projectId: t.projectId,
              })),
            };
            this.runtime.store.appendEvent({
              idempotencyKey: input.idempotencyKey,
              eventType: "route_decision",
              payload: { action: res.action, brain: decision.providerLabel, cachedRouteResult: res },
            });
            this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.prompt);
            return res;
          }
        }

        if (decision.intent === "new_task") {
          return this.dispatchNewSubagent(
            input,
            anchors.cleanText,
            resolvedProject?.id ?? null,
            explicitExecutorId,
            decision.suggestedTitle || deriveReadableTitle(anchors.cleanText),
            input.permLevel ?? decision.permLevel ?? inferInitialPermLevel(anchors.cleanText),
            scopeKey,
            reqEpoch,
            decision.suggestedExecutorId ?? undefined
          );
        }
      }
    }

    // 5. Fallback heuristics (when LLM brain is disabled, offline, or user explicitly specified an executor)
    if (!input.forceNewTask && !explicitExecutorId && detectSimpleMetaChat(anchors.cleanText)) {
      const res: CommandRouteResult = {
        action: "direct_reply",
        deduplicated: false,
        reply: this.buildMetaReply(),
        executorId: "assistant-router",
      };
      this.runtime.store.appendEvent({
        idempotencyKey: input.idempotencyKey,
        eventType: "route_decision",
        payload: { action: res.action, cachedRouteResult: res },
      });
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.reply);
      return res;
    }

    if (!input.forceNewTask && detectFollowUpSupplementIntent(anchors.cleanText)) {
      const target = this.resolveRecentSupplementTarget(resolvedProject?.id);
      if (target.kind === "single") {
        const out = await this.runtime.appendInstruction(target.task.id, {
          text: anchors.cleanText,
          mode: "queue",
          executorId: explicitExecutorId,
          modelId: input.modelId,
          reasoningEffort: input.reasoningEffort,
          permLevelOverride: input.permLevel,
          approvalPolicy: input.approvalPolicy,
          addAsConstraint: true,
        });
        const res: CommandRouteResult = {
          action: "task_appended",
          deduplicated: false,
          taskId: out.task.id,
          queued: out.queued,
          message: out.queued
            ? `已自动将补充说明排入子代理「${out.task.title}」下一轮`
            : `已自动将补充说明追加给子代理「${out.task.title}」`,
        };
        this.runtime.store.appendEvent({
          idempotencyKey: input.idempotencyKey,
          taskId: out.task.id,
          eventType: "route_decision",
          payload: { action: res.action, text: anchors.cleanText, autoAttached: true, cachedRouteResult: res },
        });
        this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.message);
        return res;
      }
      if (target.kind === "ambiguous") {
        const res: CommandRouteResult = {
          action: "disambiguation_required",
          deduplicated: false,
          kind: "supplement",
          allowCreateNew: true,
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

    // 6. Default: dispatch a new subagent task
    return this.dispatchNewSubagent(
      input,
      anchors.cleanText,
      resolvedProject?.id ?? null,
      explicitExecutorId,
      deriveReadableTitle(anchors.cleanText),
      input.permLevel ?? inferInitialPermLevel(anchors.cleanText),
      scopeKey,
      reqEpoch
    );
  }

  private resolveAutoExecutor(
    cleanText: string,
    projectId: string | null,
    permLevel: PermissionLevel | undefined,
    suggestedExecutorId?: string
  ): { executorId: string; reason: string; category: string } {
    const project = projectId ? this.runtime.store.getProject(projectId) : null;
    if (project && project.autoRouteEnabled === false) {
      return {
        executorId: project.defaultExecutorId,
        reason: `项目「${project.name}」已关闭自动分流，固定使用默认助理 ${project.defaultExecutorId}`,
        category: "project_fixed_default",
      };
    }
    const effectivePerm: PermissionLevel =
      permLevel ?? project?.defaultPermLevel ?? (project?.isGitRepo ? "worktree_write" : "read_only");
    const registeredIds = new Set(this.runtime.registry.list().map((a) => a.id));
    const candidates = this.runtime.store
      .listExecutorConfigs()
      .filter((cfg) => registeredIds.has(cfg.executorId))
      .map((cfg) => ({
        executorId: cfg.executorId,
        enabled: cfg.enabled,
        worktreeWrite: cfg.capabilities.worktreeWrite,
        cooldownUntil: cfg.cooldownUntil,
        configured: cfg.executorId === "direct-llm" ? Boolean(this.directLlm?.isConfigured()) : true,
      }));
    const decision = selectExecutorByPolicy({
      text: cleanText,
      permLevel: effectivePerm,
      candidates,
      defaultExecutorId: project?.defaultExecutorId ?? null,
      suggestedExecutorId: suggestedExecutorId ?? null,
    });
    return {
      executorId: decision.executorId,
      reason: decision.reason,
      category: decision.category,
    };
  }

  private async dispatchNewSubagent(
    input: SubmitCommandInput,
    cleanText: string,
    projectId: string | null,
    executorId: string | undefined,
    title: string,
    permLevel: PermissionLevel | undefined,
    scopeKey: string,
    reqEpoch: string,
    suggestedExecutorId?: string
  ): Promise<CommandRouteResult> {
    const initialConstraints = [...(input.constraints ?? [])];
    if (detectReadOnlyConstraint(cleanText) && !initialConstraints.includes(cleanText)) {
      initialConstraints.push(cleanText);
    }

    const autoRouted = executorId ? null : this.resolveAutoExecutor(cleanText, projectId, permLevel, suggestedExecutorId);
    const chosenExecutorId = executorId ?? autoRouted?.executorId;

    const created = await this.runtime.createAndStartTask({
      idempotencyKey: input.idempotencyKey,
      projectId,
      title,
      goal: cleanText,
      constraints: initialConstraints,
      executorId: chosenExecutorId,
      modelId: input.modelId,
      reasoningEffort: input.reasoningEffort,
      permLevel,
      approvalPolicy: input.approvalPolicy,
    });

    if (autoRouted && !created.deduplicated) {
      this.runtime.store.appendEvent({
        taskId: created.task.id,
        runId: created.run?.id ?? null,
        eventType: "route_decision",
        payload: {
          action: "task_created",
          executorId: autoRouted.executorId,
          category: autoRouted.category,
          reason: autoRouted.reason,
        },
      });
    }

    this.recordTurn(scopeKey, reqEpoch, cleanText, `已派发子代理「${created.task.title}」(${created.task.id})`);
    return {
      action: "task_created",
      deduplicated: created.deduplicated,
      task: created.task,
      runId: created.run?.id ?? null,
      executorId: created.run?.executorId ?? chosenExecutorId,
      modelId: created.run?.modelId ?? input.modelId ?? null,
      routingReason: autoRouted
        ? autoRouted.reason
        : executorId
          ? `按你的显式指定派发给 ${executorId}`
          : undefined,
    };
  }

  private async executeControl(
    control: "pause" | "resume" | "cancel",
    explicitTaskId: string | undefined,
    projectId: string | undefined,
    explicitExecutorId: string | undefined,
    input: SubmitCommandInput
  ): Promise<CommandRouteResult> {
    const target = this.resolveControlTarget(control, explicitTaskId, projectId);
    if (target.kind === "ambiguous") {
      const res: CommandRouteResult = {
        action: "disambiguation_required",
        deduplicated: false,
        kind: "control",
        allowCreateNew: false,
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

  private resolveRecentSupplementTarget(
    projectId?: string
  ): { kind: "single"; task: Task } | { kind: "ambiguous"; candidates: Task[] } | { kind: "none" } {
    const all = this.runtime.store.listTasks(projectId ? { projectId } : undefined);
    const active = all.filter(
      (t) => t.status === "running" || t.status === "needs_input" || t.status === "queued" || t.status === "paused"
    );
    if (active.length === 1) return { kind: "single", task: active[0] };
    if (active.length > 1) return { kind: "ambiguous", candidates: active.slice(0, 5) };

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
