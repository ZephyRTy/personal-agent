import {metering} from "../runtime/cost.ts";
import {shadowReview,makePlan} from "./acceptance.ts";
import {progressQuery} from "../runtime/supervision.ts";
import {
  CONTEXT_LIMIT,
  DEFAULT_DEEPSEEK_MODEL,
  detectExecutorDirective,
  executorForAlias,
  selectExecutorByPolicy,
  type CommandRouteResult,
  type PermissionLevel,
  type Project,
  type SubmitCommandInput,
  type Task,
} from "@personal-agent/shared";
import { DirectLlmAdapter } from "../executors/direct-llm.ts";
import { detectReadOnlyConstraint, isAnalysisRequest, TaskRuntimeEngine } from "../runtime/engine.ts";
import type { AssistantBrain, BrainProviderPref } from "./assistant-brain.ts";

import { createHash, randomBytes } from "node:crypto";
import { requestsResult, buildContextPreview, independentRequest, referencesHistory } from "./dispatch-context.ts";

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

export function explicitDispatchRequest(text:string){
  return /^(?:请|你|帮我|给我|麻烦|现在|直接|立即|先|再|新|重新|\s)*(?:派发|创建|新建|启动|派|调用)(?:一个|个|新的|新|子|多个|该|此|后台|开发|\s)*(?:任务|子代理)/.test(text)
}

function forbidsDispatch(text: string) {
  return /(?:不要|不需要|无需|别|禁止|不得|不允许|先不|暂不|不用)\s*(?:再|去|自动|帮我|给我|实际|直接|进行|继续)*\s*(?:派发|下发|分派|调度|(?:分配|创建|新建|启动|开启|调用|派|开|执行|运行|交给|使用).{0,10}(?:任务|子代理|子智能体|agent|codex|agy))|(?:仅|只)在(?:当前)?对话|(?:do not|don't|never)\s+(?:dispatch|delegate|spawn|create a task)/i.test(text);
}

import {fileId,checkFiles} from "../runtime/attachments.ts";
function computeCommandFingerprint(input: SubmitCommandInput): string {
  // WP-04 (C2): Include normalized constraints, controlAction, and disambiguationId so altered requests never reuse old receipts
  const normalizedConstraints = (input.constraints ?? []).map((c) => c.trim()).filter(Boolean);
  return JSON.stringify({
    targetPaths: input.targetPaths,
    runOptions: input.runOptions && [input.runOptions.shadow, input.runOptions.kernel],
    attachments:input.attachments?.map(f=>[f.name,fileId(f)]),
    text: input.text.trim(),
    projectId: input.projectId ?? null,
    taskId: input.taskId ?? null,
    executorId: input.executorId ?? null,
    modelId: input.modelId ?? null,
    reasoningEffort: input.reasoningEffort ?? null,
    baseline:input.baseline,parent:input.parent,contextNote:input.contextNote,
    expectedBranch: input.expectedBranch,
    deliveryMode: input.deliveryMode,
    permLevel: input.permLevel ?? null,
    approvalPolicy: input.approvalPolicy ?? null,
    constraints: normalizedConstraints,
    referenceRunId: input.referenceRunId,
    forceNewTask: Boolean(input.forceNewTask),
    controlAction: input.controlAction ?? null,
    disambiguationId: input.disambiguationId ?? null,
    ...(input.contextSelection ? { selectionHash: createHash("sha256").update(JSON.stringify(input.contextSelection)).digest("hex") } : {}),
  });
}

interface PendingControlChoice {
  id: string;
  control: "pause" | "resume" | "cancel";
  text: string;
  candidateTaskIds: string[];
  projectId: string | null;
  permLevel?: PermissionLevel;
  createdAt: number;
}

export class CommandRouter {
  private readonly runtime: TaskRuntimeEngine;
  private readonly previewSecret = randomBytes(32);
  private readonly directLlm?: DirectLlmAdapter;
  private readonly brain?: AssistantBrain;
  private recentTurnsByScope = new Map<string, Array<{ role: "user" | "assistant"; text: string }>>();
  private scopeEpoch = new Map<string, number>();
  private globalClearEpoch = 0;
  private inflightCommands = new Map<string, { fingerprint: string; promise: Promise<CommandRouteResult> }>(); // R3 + S4
  private readonly thinking = new Map<string, AbortController>();

  private previewKey(key:string, stage:string) {
    return "preview:" + createHash("sha256").update(JSON.stringify([key,stage])).digest("hex");
  }

  cancelPreview(key:string) {
    const shown = this.runtime.store.getEventByIdempotencyKey(this.previewKey(key,"shown"));
    const idempotencyKey = this.previewKey(key,"cancelled");
    if (!shown || this.runtime.store.getEventByIdempotencyKey(this.previewKey(key,"confirmed"))) return false;
    if (!this.runtime.store.getEventByIdempotencyKey(idempotencyKey)) {
      this.runtime.store.appendEvent({eventType:"route_decision", idempotencyKey,
        payload:{action:"context_preview",stage:"cancelled",count:shown.payload.count,reason:shown.payload.reason}});
    }
    return true;
  }

  planDelivery(id: string, extra: string) {
    const brain = this.brain;
    if (!brain?.consult) throw Error("未配置复核模型");
    return makePlan(
      this.runtime,
      id,
      (instruction, data, signal) =>
        metering.run({ store: this.runtime.store, task: id, role: "验收规划" }, () =>
          brain.consult!(instruction, data, this.getBrainPreference(), signal),
        ),
      extra,
    );
  }

  reviewDelivery(id:string) {
    const brain=this.brain;
    if(!brain?.consult) throw Error("未配置只读复核模型");
    return shadowReview(this.runtime,id,(instruction,data,signal)=>
      metering.run({store:this.runtime.store,task:id,role:"复核"},()=>brain.consult!(instruction,data,this.getBrainPreference(),signal)));
  }

  cancelAssistant(key: string) {
    const controller = this.thinking.get(key);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  private pendingControlChoices: PendingControlChoice[] = []; // WP-03 (C1)

  constructor(runtime: TaskRuntimeEngine, directLlm?: DirectLlmAdapter, brain?: AssistantBrain) {
    this.runtime = runtime;
    this.directLlm = directLlm;
    this.brain = brain;
    if (brain?.consult) {
      runtime.shadow.available = () => brain.canConsult?.(this.getBrainPreference()) ?? true;
      runtime.shadow.consult = (instruction, data, signal) =>
        brain.consult!(instruction, data, this.getBrainPreference(), signal);
    }
    if (brain?.review) {
      runtime.reviewAnswer = (goal, answer, signal) =>
        brain.review!(goal, answer, this.getBrainPreference(), signal);
    }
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

  private referenceTurns(projectId: string | null) {
    const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (const m of this.runtime.store.listAssistantMessages({ projectId, limit: 8 })) {
      if (m.result.action === "direct_reply" && m.result.executorId === "router") continue;
      turns.push({ role: "user", text: m.inputText.slice(0, CONTEXT_LIMIT) });
      if (m.result.action === "direct_reply") {
        turns.push({ role: "assistant", text: m.result.reply.slice(0, CONTEXT_LIMIT) });
      } else if (m.result.action === "task_created") {
        const run = this.runtime.store.listRunsByTask(m.result.task.id)[0];
        if (run?.delivery?.status === "complete" && run.resultSummary)
          turns.push({ role: "assistant", text: run.resultSummary.slice(0, CONTEXT_LIMIT) });
      }
    }
    return turns;
  }

  private getRecentTurns(scopeKey: string, projectId: string | null): Array<{ role: "user" | "assistant"; text: string }> {
    const cached = this.recentTurnsByScope.get(scopeKey);
    if (cached && cached.length > 0) return cached;

    // Hydrate from persisted assistant_messages so conversation context survives restarts
    const saved = this.runtime.store.listAssistantMessages({ projectId, limit: 6 });
    const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (const m of saved) {
      if (m.result.action === "direct_reply" && m.result.executorId === "router" && m.result.reply.startsWith("已中止本轮")) continue;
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
        ? `DeepSeek / 直连模型（\`${this.directLlm?.defaultModel ?? DEFAULT_DEEPSEEK_MODEL}\`）`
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

  private registerControlDisambiguation(
    control: "pause" | "resume" | "cancel",
    cleanText: string,
    candidates: Task[],
    projectId: string | null,
    permLevel?: PermissionLevel
  ): string {
    const now = Date.now();
    // Prune stale entries older than 15 minutes
    this.pendingControlChoices = this.pendingControlChoices
      .filter((e) => now - e.createdAt < 15 * 60_000)
      .slice(-20);
    const id = `dmb_${now.toString(36)}_${Math.random().toString(16).slice(2, 8)}`;
    this.pendingControlChoices.push({
      id,
      control,
      text: cleanText,
      candidateTaskIds: candidates.map((c) => c.id),
      projectId,
      permLevel,
      createdAt: now,
    });
    return id;
  }

  private consumeMatchingControlChoice(
    input: SubmitCommandInput,
    cleanText: string,
    explicitTaskId: string
  ): { status: "matched"; entry: PendingControlChoice } | { status: "expired" } | { status: "none" } {
    const now = Date.now();
    this.pendingControlChoices = this.pendingControlChoices.filter((e) => now - e.createdAt < 15 * 60_000);

    if (input.disambiguationId) {
      const idx = this.pendingControlChoices.findIndex((e) => e.id === input.disambiguationId);
      if (idx === -1) return { status: "expired" };
      const entry = this.pendingControlChoices[idx];
      if (!entry.candidateTaskIds.includes(explicitTaskId)) return { status: "expired" };
      this.pendingControlChoices.splice(idx, 1);
      return { status: "matched", entry };
    }

    // Legacy selection payload compatibility: match most recent pending control choice for the same text & candidate
    for (let i = this.pendingControlChoices.length - 1; i >= 0; i -= 1) {
      const entry = this.pendingControlChoices[i];
      if (entry.text === cleanText && entry.candidateTaskIds.includes(explicitTaskId)) {
        this.pendingControlChoices.splice(i, 1);
        return { status: "matched", entry };
      }
    }
    return { status: "none" };
  }

  private recordRouteDecisionEvent(
    input: SubmitCommandInput,
    result: CommandRouteResult,
    opts?: { taskId?: string; extraPayload?: Record<string, unknown> }
  ): void {
    // Selection cards can be confirmed after history hydration or an idempotent replay.
    if (result.action === "disambiguation_required" && input.runOptions) {
      result.runOptions = input.runOptions;
    }
    this.runtime.store.appendEvent({
      idempotencyKey: input.idempotencyKey,
      taskId: opts?.taskId,
      eventType: "route_decision",
      payload: {
        action: result.action,
        requestFingerprint: computeCommandFingerprint(input),
        ...(opts?.extraPayload ?? {}),
        cachedRouteResult: result,
      },
    });
  }

  async handleCommand(input: SubmitCommandInput): Promise<CommandRouteResult> {
    if (input.runOptions) input = { ...input, runOptions: { ...input.runOptions } };
    const key = input.idempotencyKey;
    const fingerprint = computeCommandFingerprint(input);

    // R3 + S4: Check in-flight command FIRST; reject if the same key is reused for a different target/operation!
    const inflight = this.inflightCommands.get(key);
    if (inflight) {
      if (inflight.fingerprint !== fingerprint) {
        throw new Error(
          `Idempotency key '${key}' conflicts with an in-flight command targeting a different request or task.`
        );
      }
      return inflight.promise;
    }

    // T01 + S4: Strict persisted idempotency check with request-fingerprint conflict verification
    const existingEvent = this.runtime.store.getEventByIdempotencyKey(key);
    if (existingEvent) {
      const savedFp =
        typeof existingEvent.payload?.requestFingerprint === "string"
          ? existingEvent.payload.requestFingerprint
          : null;
      if (savedFp && savedFp !== fingerprint) {
        throw new Error(
          `Idempotency key '${key}' was already used for a different command or target.`
        );
      }
      // Fallback guard for legacy events without requestFingerprint
      if (!savedFp && input.taskId && existingEvent.taskId && input.taskId !== existingEvent.taskId) {
        throw new Error(
          `Idempotency key '${key}' was already used for task '${existingEvent.taskId}' and cannot target '${input.taskId}'.`
        );
      }
      if (existingEvent.eventType === "task_created" && existingEvent.taskId) {
        const task = this.runtime.store.getTask(existingEvent.taskId);
        const receipt = task ? this.runtime.store.getInitialRouteDecision(task.id) : null;
        // A successful dispatch remains idempotent even after the run fails or is handed off.
        // Preserve WP-04 startup retry when execution never produced a receipt.
        if (task && (receipt || !(task.status === "failed" && !task.activeRunId))) {
          return this.replayTaskCreation(task, receipt);
        }
      }
      if (existingEvent.payload?.cachedRouteResult) {
        return {
          ...(existingEvent.payload.cachedRouteResult as CommandRouteResult),
          deduplicated: true,
        };
      }
    }

    const controller = new AbortController();
    if (input.source === "assistant") this.thinking.set(key, controller);
    const promise = metering.run({store:this.runtime.store,role:"主脑",project:input.projectId,request:key},
      ()=>this.handleCommandInternal(input, controller.signal)).then(result=>{
        const id="task" in result ? result.task?.id : "taskId" in result ? result.taskId : undefined;
        if(id && this.runtime.store.getTask(id)) this.runtime.store.database.db.prepare("UPDATE model_cost SET task_id=? WHERE request=? AND task_id IS NULL").run(id,key);
        return result;
      }).catch((err): CommandRouteResult => {
      if (!controller.signal.aborted) throw err;
      const stopped = {action:"direct_reply", deduplicated:false, executorId:"router", reply:"已中止本轮生成，未派发任务。"} as const;
      this.recordRouteDecisionEvent(input, stopped);
      return stopped;
    }).finally(() => {
      this.thinking.delete(key);
      if (this.inflightCommands.get(key)?.promise === promise) {
        this.inflightCommands.delete(key);
      }
    });
    this.inflightCommands.set(key, { fingerprint, promise });
    return promise;
  }

  private async handleCommandInternal(input: SubmitCommandInput, signal: AbortSignal): Promise<CommandRouteResult> {
    const anchors = parseAnchors(input.text);
    const explicitTaskId = input.taskId ?? anchors.taskAnchor;
    const directive = anchors.executorAnchor ?? detectExecutorDirective(anchors.cleanText);
    const explicitExecutorId = input.executorId ?? directive;
    const explicitDispatch = !!directive || explicitDispatchRequest(anchors.cleanText);

    // R4: Strictly distinguish "global mode (no project specified)" vs "specified project does not exist (stale/removed)"
    let resolvedProject: Project | null = null;
    if (anchors.projectAnchor) {
      const anchoredProject = this.runtime.store.findProjectByName(anchors.projectAnchor);
      if (!anchoredProject) {
        const res: CommandRouteResult = {
          action: "direct_reply",
          deduplicated: false,
          reply: `未找到项目「@${anchors.projectAnchor}」，为避免跨项目误操作，已中止本次请求；请确认项目名称或先添加该项目。`,
          executorId: "router",
        };
        this.recordRouteDecisionEvent(input, res, { extraPayload: { reason: "project_anchor_not_found" } });
        return res;
      }
      resolvedProject = anchoredProject;
    } else if (input.projectId) {
      const scopedProject = this.runtime.store.getProject(input.projectId);
      if (!scopedProject) {
        const res: CommandRouteResult = {
          action: "direct_reply",
          deduplicated: false,
          reply: `当前指定的项目（${input.projectId}）已移除或不存在，为避免跨项目误操作，已中止本次请求；请刷新并重新选择有效项目。`,
          executorId: "router",
        };
        this.recordRouteDecisionEvent(input, res, {
          extraPayload: { reason: "stale_project_id", projectId: input.projectId },
        });
        return res;
      }
      resolvedProject = scopedProject;
    }
    const scopeKey = resolvedProject?.id ?? "__global__";
    const reqEpoch = this.getScopeEpoch(scopeKey);

    const text = anchors.cleanText;
    const acceptance = /^(?:请|现在|帮我|直接|你|开始|继续|\s)*验收\s*([a-z][\w]*-\d+[a-z]?)\s*[。！!]?$/i.exec(
      text,
    );
    if (
      acceptance &&
      input.source === "assistant" &&
      !explicitTaskId &&
      !input.controlAction &&
      !input.forceNewTask &&
      !input.attachments?.length &&
      !input.contextSelection &&
      !input.referenceRunId &&
      !input.parent
    ) {
      const code = acceptance[1];
      const tasks = this.runtime.store
        .listTasks(resolvedProject ? { projectId: resolvedProject.id } : undefined)
        .filter((t) => new RegExp("(^|[^a-z0-9_-])" + code + "(?![a-z0-9_-])", "i").test(t.title));
      const reply = tasks.length
        ? "请打开对应任务，在交付检查中核对验收证据。\n" +
          tasks.map((t) => t.title + " · " + this.runtime.checkSummary(t)).join("\n")
        : "未找到 " + code + "，请核对工单号或切换项目。";
      const res: CommandRouteResult = {
        action: "direct_reply",
        reply,
        executorId: "router",
        deduplicated: false,
        evidence: tasks.map((t) => ({ taskId: t.id, title: t.title, seq: this.runtime.progress(t).seq })),
      };
      this.recordRouteDecisionEvent(input, res, { extraPayload: { reason: "acceptance_lookup" } });
      this.recordTurn(scopeKey, reqEpoch, text, reply);
      return res;
    }
    if(input.parent){
      if(!input.forceNewTask || explicitTaskId || forbidsDispatch(input.text) || input.constraints?.some(forbidsDispatch) || input.controlAction || detectControlIntent(text))
        throw Error("后续任务请单独发送明确的新需求");
      if(input.attachments?.length)checkFiles(input.attachments,explicitExecutorId);
      return this.dispatchNewSubagent(input,text,resolvedProject?.id??null,explicitExecutorId,deriveReadableTitle(text),scopeKey,reqEpoch);
    }
    const redispatch = input.source === "assistant" && !independentRequest(text) && !input.referenceRunId &&
      /^(?:请|帮我|麻烦|你|给我|再|把|将|现在|先|\s)*(?:重新派发|重新分派|重派|重新派个|重新派一个|重新指派)/.test(text) &&
      !detectControlIntent(text);
    if(input.attachments?.length) {
      if(forbidsDispatch(input.text)||input.constraints?.some(forbidsDispatch)||input.controlAction||detectControlIntent(text))
        throw Error("附件需要派发给执行器，请单独发送控制或不派发指令。");
      if(input.projectId && resolvedProject?.id!==input.projectId) throw Error("请切换到目标项目后再发送附件");
      checkFiles(input.attachments,explicitExecutorId);
      if (!explicitTaskId && !redispatch) {
        return this.dispatchNewSubagent(input, text, resolvedProject?.id ?? null, explicitExecutorId,
          deriveReadableTitle(text), scopeKey, reqEpoch);
      }
    }
    if (
      !input.forceNewTask &&
      !input.controlAction &&
      !input.contextSelection &&
      !input.referenceRunId &&
      !input.attachments?.length &&
      !explicitDispatch &&
      progressQuery(text)
    ) {
      let tasks = this.runtime.store
        .listTasks(resolvedProject ? { projectId: resolvedProject.id } : undefined)
        .filter((t) => (explicitTaskId ? t.id === explicitTaskId : !["archived", "cancelled"].includes(t.status)));
      const all = /需要我处理/.test(text);
      if (!all && !explicitTaskId && tasks.length > 1) {
        const term = text
          .replace(/(?:要求|补充|需求)?(?:采用了吗|采纳了吗|是否已采用|送达了吗|排队了吗)[？?。！!\s]*$/, "")
          .trim();
        const matches = tasks.filter(
          (t) => term && this.runtime.store.receipts(t.id).some((r) => String(r.text).includes(term)),
        );
        if (matches.length) tasks = matches;
      }
      const ambiguous = !all && tasks.length > 1;
      const rows = tasks.map((t) => ({ t, p: this.runtime.progress(t) })).filter(({ p }) => !all || p.needsAction);
      const reply = ambiguous
        ? "请指定要查询的任务。"
        : rows.map(({ t, p }) => t.title + " · " + p.summary).join("\n\n") ||
          (all ? "当前范围内没有待处理任务。" : "当前范围内没有匹配的任务。");
      const res: CommandRouteResult = {
        action: "direct_reply",
        executorId: "router",
        deduplicated: false,
        reply,
        evidence: rows.map(({ t, p }) => ({ taskId: t.id, title: t.title, seq: p.seq })),
      };
      this.recordRouteDecisionEvent(input, res);
      this.recordTurn(scopeKey, reqEpoch, text, reply);
      return res;
    }
    const manualPreview = /(?:先|让我|我要|请)(?:看|确认|预览)(?:一下)?派发内容/.test(text);
    const references = redispatch || referencesHistory(text) || (!independentRequest(text) && requestsResult.test(text));
    const explanation = /怎么|为什么|如何|是什么|什么意思|区别|建议|[?？]$/.test(text) &&
      !/^(?:请|帮我|麻烦).{0,4}(?:修改|修复|实现|开发)/.test(text);
    const conversational = input.source === "assistant" && !redispatch && !explicitDispatch && !explicitTaskId &&
      !input.forceNewTask && !input.contextSelection && !input.referenceRunId && !manualPreview &&
      !detectControlIntent(text) && references &&
      (explanation || !/(?:实现|开发|修复|改动|修改|写入|保存|生成文件|出.{0,5}分析文档|执行一下|实施一下)/.test(text.replace(/(?:整改|修复|开发|实施)方案/g, "")));
    const replyOnly = conversational || forbidsDispatch(input.text) || input.constraints?.some(forbidsDispatch);
    const inspectHistory = input.source === "assistant" && !explicitDispatch && !explicitTaskId &&
      !input.forceNewTask && !input.contextSelection && !input.referenceRunId &&
      /(?:查看|看下|看一下|看看|检查|分析).{0,24}(?:对话|会话|聊天)(?:日志|记录)/.test(anchors.cleanText) &&
      isAnalysisRequest(anchors.cleanText);
    if (replyOnly || inspectHistory) {
      const projectId = resolvedProject?.id ?? null;
      let executorId = "assistant-router";
      let reply = "本轮未派发任务。当前无法直接回答，已保留你的问题，可稍后重试。";
      if (inspectHistory) {
        const messages = this.runtime.store.listAssistantMessages({ projectId, limit: 12 });
        const findings: string[] = [];
        let count = 0;
        for (const m of messages) {
          if (m.result.action !== "task_created") continue;
          count++;
          if (forbidsDispatch(m.inputText)) findings.push("- " + m.createdAt + " 明确要求不派发，却创建了任务");
        }
        reply = "当前对话范围最近 " + messages.length + " 条记录中有 " + count +
          " 次新建任务。仅检查本地派发和权限记录。\n\n" + (findings.join("\n") || "未发现违反禁止派发要求的记录。");
      } else if (this.brain) {
        try {
          const decision = await this.brain.decide({
            signal, userText: anchors.cleanText, replyOnly: true, activeProject: resolvedProject,
            tasks: [], availableExecutors: [], preferredProvider: this.getBrainPreference(),
            historyKey: JSON.stringify([scopeKey, reqEpoch, "reply-only"]),
            recentTurns: references ? this.referenceTurns(projectId) : this.getRecentTurns(scopeKey, projectId),
          });
          if (decision?.intent === "direct_reply" && decision.reply?.trim()) {
            reply = decision.reply;
            executorId = decision.providerLabel ?? "assistant-brain";
          }
        } catch { /* Conversation-only requests must never fall back to execution. */ }
      }
      signal.throwIfAborted();
      const res = { action: "direct_reply", deduplicated: false, executorId, reply } as const;
      this.recordRouteDecisionEvent(input, res);
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, reply);
      return res;
    }

    // Once a concrete control/append operation starts it must be stopped through its task.
    if (explicitTaskId || input.controlAction || detectControlIntent(text)) this.thinking.delete(input.idempotencyKey);
    // 1. Explicit control intent fast-path (pause / resume / cancel) — scoped to active project when provided
    // U06: Respect forceNewTask so explicit "dispatch as new task" can never loop back into control disambiguation
    const control = input.forceNewTask ? null : detectControlIntent(anchors.cleanText);
    if ((input.contextSelection || input.referenceRunId) && (input.source !== "assistant" || control || (explicitTaskId && !redispatch) || input.controlAction)) {
      throw new Error("无效的上下文确认请求，请重新派发。");
    }
    if (control) {
      const res = await this.executeControl(
        control,
        explicitTaskId,
        resolvedProject?.id,
        explicitExecutorId,
        input,
        anchors.cleanText
      );
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, `control:${res.action}`);
      return res;
    }

    // 1b. WP-03 (C1): Control disambiguation selection preserves original semantic control action (pause/cancel/resume)
    if (explicitTaskId && !input.forceNewTask) {
      const matchedChoice = this.consumeMatchingControlChoice(input, anchors.cleanText, explicitTaskId);
      if (matchedChoice.status === "expired") {
        const res: CommandRouteResult = {
          action: "direct_reply",
          deduplicated: false,
          reply: "该控制选择卡片已过期或已处理，请重新发起指令。",
          executorId: "router",
        };
        this.recordRouteDecisionEvent(input, res, { extraPayload: { reason: "disambiguation_expired" } });
        return res;
      }
      if (matchedChoice.status === "matched") {
        const res = await this.executeControl(
          matchedChoice.entry.control,
          explicitTaskId,
          resolvedProject?.id,
          explicitExecutorId,
          input,
          anchors.cleanText,
          matchedChoice.entry.permLevel
        );
        this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, `control:${res.action}`);
        return res;
      }
      if (input.controlAction) {
        const res = await this.executeControl(
          input.controlAction,
          explicitTaskId,
          resolvedProject?.id,
          explicitExecutorId,
          input,
          anchors.cleanText
        );
        this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, `control:${res.action}`);
        return res;
      }
    }

    // 2. Explicit task supplement (from context pill, @tsk_xxx, or disambiguation click)
    // U04: Default to `queue` from Super Assistant so active runs are not interrupted and queued items are not silently wiped
    // M2-04: Reject/disambiguate cross-project target conflicts when scoped to a project
    if (explicitTaskId && !redispatch) {
      const explicitTask = this.runtime.store.getTask(explicitTaskId);
      if (explicitTask && resolvedProject && explicitTask.projectId !== resolvedProject.id) {
        const scopeRec = this.resolveRecentSupplementTarget(resolvedProject.id);
        const scopeCandidates =
          scopeRec.kind === "single" ? [scopeRec.task] : scopeRec.kind === "ambiguous" ? scopeRec.candidates : [];
        const res = this.buildProjectConflictDisambiguation(
          explicitTask,
          resolvedProject.id,
          "supplement",
          input,
          scopeCandidates
        );
        this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.prompt);
        return res;
      }
      const out = await this.runtime.appendInstruction(explicitTaskId, {
        supplementId:input.idempotencyKey,
        attachments:input.attachments,
        text: anchors.cleanText,
        mode: "queue",
        executorId: explicitExecutorId,
        modelId: input.modelId,
        reasoningEffort: input.reasoningEffort,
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
      this.recordRouteDecisionEvent(input, res, {
        taskId: out.task.id,
        extraPayload: { text: anchors.cleanText },
      });
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.message);
      return res;
    }

    // Resolve references before provider-specific and fallback routes. Never turn a
    // quote into a new command; control and explicit task anchors were handled above.
    const resolveContext = () => {
      if ((input.projectId ?? null) !== (resolvedProject?.id ?? null)) {
        throw new Error("请先切换到目标项目，再引用该项目的对话。");
      }
      const useResult = input.referenceRunId || (requestsResult.test(anchors.cleanText) && !independentRequest(anchors.cleanText));
      // A receipt button can refer to any item visible in the 80-message feed.
      const messages = this.runtime.store.listAssistantMessages({
        projectId: resolvedProject?.id ?? null, limit: input.referenceRunId ? 80 : 12,
      })
        .reverse().filter(m => {
          if (m.result.action !== "direct_reply" && m.result.action !== "task_created") return false;
          const source = parseAnchors(m.inputText);
          return !source.projectAnchor && !source.taskAnchor && !detectSimpleMetaChat(source.cleanText) &&
            !detectControlIntent(source.cleanText) && (useResult || !(m.result.action === "task_created" && m.result.task.dispatchContext)) &&
            !(m.result.action === "direct_reply" && m.result.executorId === "router");
        }).slice(0, input.referenceRunId ? 80 : useResult ? 12 : 6);
      const binding = JSON.stringify([input.idempotencyKey, reqEpoch, computeCommandFingerprint({...input, contextSelection:undefined})]);
      const referencedRun = input.referenceRunId ? this.runtime.store.getRun(input.referenceRunId) : null;
      const results = useResult ? messages.flatMap(m => {
        if (m.result.action === "direct_reply" && !input.referenceRunId) {
          return [{ id: "reply:" + m.id, inputText: m.result.reply, createdAt: m.createdAt, projectId: m.projectId }];
        }
        if (m.result.action !== "task_created") return [];
        if (input.referenceRunId && referencedRun?.taskId !== m.result.task.id) return [];
        const task = this.runtime.store.getTask(m.result.task.id);
        if (!task || task.projectId !== (resolvedProject?.id ?? null) || task.status !== "ready_for_review") return [];
        const run = referencedRun ?? this.runtime.store.listRunsByTask(task.id)[0];
        if (run?.delivery?.status !== "complete" || !run.resultSummary?.trim() || run.stopState !== "stop_confirmed" || run.errorMessage ||
            run.leaseVersion !== task.leaseVersion) return [];
        return [{ id: "run:" + run.id, inputText: run.resultSummary, createdAt: run.endedAt ?? run.startedAt, projectId: task.projectId }];
      }) : [];
      // Consecutive additions belong to the same feedback list. Never merge across a topic boundary.
      const group = messages.slice(0, 1);
      while (group.length < messages.length && /^(?:还有|补充|另外|再加|再补充)/.test(group.at(-1)!.inputText.trim()) &&
          !independentRequest(messages[group.length].inputText)) group.push(messages[group.length]);
      const grouped = group.length > 1 && !manualPreview ? [{
        ...group[0], id: JSON.stringify(group.map(m => m.id)),
        inputText: group.slice().reverse().map(m => m.inputText).join("\n"),
      }] : messages;
      // Re-dispatch inherits user-authored requirements only, never a cancelled
      // executor's answer. Resolve against the project, not the recent chat window.
      const prior = redispatch && resolvedProject ? this.redispatchSources(resolvedProject.id, text, explicitTaskId) : [];
      const preview = buildContextPreview(redispatch ? prior : useResult ? results : grouped, anchors.cleanText,
        this.previewSecret, binding);
      const trace = (stage:string) => {
        const idempotencyKey = this.previewKey(input.idempotencyKey,stage);
        if (!this.runtime.store.getEventByIdempotencyKey(idempotencyKey)) {
          this.runtime.store.appendEvent({eventType:"route_decision",idempotencyKey,
            payload:{action:"context_preview", stage, count:preview.sources.length,
              reason: manualPreview ? "manual" : useResult ? "result" : "history"}});
        }
      };
      if (this.runtime.store.getEventByIdempotencyKey(this.previewKey(input.idempotencyKey,"cancelled"))) {
        throw new Error("这次派发已取消，请重新发起。");
      }
      let selection = input.contextSelection;
      if (!selection) {
        if (!preview.sources.length) return {
          action: "direct_reply", deduplicated:false, executorId:"router",
          reply: useResult ? "找不到可引用的已完成结果，请回到原任务检查最新回答。本轮未派发任务。" :
            "当前范围内没有可引用的用户反馈。请贴出要处理的内容或切换回原项目，尚未派发任务。",
        } as const;
        const candidates = preview.sources.filter(s => !s.warning && s.excerpt.trim());
        const single = candidates.length === 1 ? candidates[0] : undefined;
        const needsWrite = redispatch || /写入|开发|实现|修改|修复|(?:生成|出|写).{0,5}文档/.test(text);
        const authorized = single && (!needsWrite || input.permLevel === "worktree_write");
        if (!manualPreview && !prior[0]?.requiresChoice && single && authorized && single.excerpt.length <= CONTEXT_LIMIT &&
            (explicitDispatch || input.forceNewTask || input.referenceRunId || /实现|开发|修复|修改|执行|实施/.test(text))) {
          selection = {sourceId: single.sourceId, digest: single.digest, excerpt: single.excerpt};
        } else if (!redispatch && !manualPreview && !input.referenceRunId && !needsWrite) {
          return {action: "direct_reply", deduplicated: false, executorId: "router", reply:
            candidates.length > 1 ? "你想处理哪一项？请说明主题或直接贴出内容。\n" +
              candidates.slice(0, 4).map(s => "• " + s.original.slice(0, 50)).join("\n") :
              "请明确要处理的内容或范围，当前未派发。也可以说“先看派发内容”手动选择。"} as const;
        } else {
          trace("shown");
          return preview;
        }
      }
      const source = preview.sources.find(s => s.sourceId === selection.sourceId && s.digest === selection.digest);
      if (!source || !selection.excerpt.trim() || selection.excerpt.length > CONTEXT_LIMIT) {
        trace("expired");
        throw new Error("引用来源已失效或超出范围，请重新发起并确认。");
      }
      trace(input.contextSelection ? "confirmed" : "automatic");
      const context: NonNullable<Task["dispatchContext"]> = {
        version:1, instruction:input.text, sourceId:source.sourceId, excerpt:selection.excerpt.trim(),
        digest:createHash("sha256").update(JSON.stringify([source.sourceId,source.objective,selection.excerpt.trim()])).digest("hex"),
      };
      const title = deriveReadableTitle(anchors.cleanText + " · " + context.excerpt);
      return this.dispatchNewSubagent(input, source.objective, resolvedProject?.id ?? null,
        explicitExecutorId, title, scopeKey, reqEpoch, undefined, context);
    };
    if (redispatch || input.contextSelection || input.referenceRunId || (input.source === "assistant" && (manualPreview || references))) {
      return resolveContext();
    }

    // 3. Explicit @deepseek direct Q&A (WP-06 E5: strictly enforce enabled + cooldown before calling direct-llm)
    if (explicitExecutorId === "direct-llm") {
      const directCfg = this.runtime.store.getExecutorConfig("direct-llm");
      if (directCfg && !directCfg.enabled) {
        throw new Error("Executor 'direct-llm' is disabled");
      }
      if (directCfg?.cooldownUntil && Date.parse(directCfg.cooldownUntil) > Date.now()) {
        throw new Error(`Executor 'direct-llm' is in rate-limit cooldown until ${directCfg.cooldownUntil}`);
      }
      if (this.directLlm?.isConfigured()) {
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
        const cancel = () => handle.requestCancel();
        if (signal.aborted) cancel();
        signal.addEventListener("abort", cancel, { once:true });
        const out = await handle.done.finally(() => signal.removeEventListener("abort", cancel));
        signal.throwIfAborted();
        const res: CommandRouteResult = {
          action: "direct_reply",
          deduplicated: false,
          reply: out.summary || out.errorMessage || "(empty reply)",
          executorId: this.directLlm.id,
        };
        this.recordRouteDecisionEvent(input, res);
        this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.reply);
        return res;
      }
    }

    // 4. Semantic LLM Brain Routing (only when not forced to create a new task directly and no explicit non-brain executor forced)
    if (!input.forceNewTask && this.brain && !explicitDispatch && (!input.executorId || input.source === "assistant")) {
      const projectTasks = independentRequest(anchors.cleanText) ? [] :
        this.runtime.store.listTasks(resolvedProject ? { projectId: resolvedProject.id } : undefined);
      const decision = await this.brain.decide({
        signal, userText: anchors.cleanText,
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
        historyKey: JSON.stringify([scopeKey, reqEpoch, independentRequest(anchors.cleanText) ? input.idempotencyKey : null]),
        recentTurns: independentRequest(anchors.cleanText) ? [] : this.getRecentTurns(scopeKey, resolvedProject?.id ?? null),
        preferredProvider: this.getBrainPreference(),
        availableExecutors: this.runtime.store
          .listExecutorConfigs()
          .filter((e) => e.enabled)
          .map((e) => e.displayName),
      });

      signal.throwIfAborted();
      if (decision?.intent === "new_task" && decision.needsContext && !explicitDispatch &&
          !independentRequest(text) && input.source === "assistant" && !/开发|修改|实现|修复|写入|保存/.test(text)) {
        const answer = await this.brain.decide({
          signal, userText:text, replyOnly:true, activeProject:resolvedProject, tasks:[], availableExecutors:[],
          preferredProvider:this.getBrainPreference(), historyKey:JSON.stringify([scopeKey,reqEpoch,"reply-only"]),
          recentTurns:this.referenceTurns(resolvedProject?.id ?? null),
        });
        signal.throwIfAborted();
        const reply = answer?.intent === "direct_reply" && answer.reply?.trim() ? answer.reply : "请说明要处理的具体内容，本轮未派发。";
        const result = {action:"direct_reply",deduplicated:false,executorId:answer?.providerLabel ?? "router",reply} as const;
        this.recordRouteDecisionEvent(input,result);
        this.recordTurn(scopeKey,reqEpoch,text,reply);
        return result;
      }
      this.thinking.delete(input.idempotencyKey);
      if (decision) {
        if (decision.intent === "direct_reply" && decision.reply) {
          const res: CommandRouteResult = {
            action: "direct_reply",
            deduplicated: false,
            reply: decision.reply,
            executorId: decision.providerLabel ?? "assistant-brain",
          };
          this.recordRouteDecisionEvent(input, res, { extraPayload: { brain: decision.providerLabel } });
          this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.reply);
          return res;
        }

        if (decision.intent === "append_task" && decision.targetTaskId) {
          const target = this.runtime.store.getTask(decision.targetTaskId);
          // S5: Never fall through to auto-matching another task if the brain named a missing/removed targetTaskId!
          if (!target) {
            const res: CommandRouteResult = {
              action: "direct_reply",
              deduplicated: false,
              reply: `目标任务（${decision.targetTaskId}）已不存在或已移除，为避免误操作其他任务，已中止本次补充；请确认要操作的具体任务。`,
              executorId: "router",
            };
            this.recordRouteDecisionEvent(input, res, {
              extraPayload: { reason: "stale_semantic_target", targetTaskId: decision.targetTaskId },
            });
            return res;
          }
          if (target.status !== "archived" && target.status !== "cancelled") {
            if (resolvedProject && target.projectId !== resolvedProject.id) {
              const scopeRec = this.resolveRecentSupplementTarget(resolvedProject.id);
              const scopeCandidates =
                scopeRec.kind === "single" ? [scopeRec.task] : scopeRec.kind === "ambiguous" ? scopeRec.candidates : [];
              const res = this.buildProjectConflictDisambiguation(
                target,
                resolvedProject.id,
                "supplement",
                input,
                scopeCandidates
              );
              this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.prompt);
              return res;
            }
            const out = await this.runtime.appendInstruction(target.id, {
        supplementId:input.idempotencyKey,
              text: anchors.cleanText,
              mode: "queue",
              executorId: explicitExecutorId,
              modelId: input.modelId,
              reasoningEffort: input.reasoningEffort,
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
            this.recordRouteDecisionEvent(input, res, {
              taskId: out.task.id,
              extraPayload: { text: anchors.cleanText, brain: decision.providerLabel },
            });
            this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.message);
            return res;
          }
        }

        if (decision.intent === "control_task" && decision.control) {
          // S5: Strictly distinguish "no target specified" vs "targetTaskId specified but does not exist"!
          // Never erase a missing semantic targetTaskId to `undefined` (which would auto-select another task).
          const semanticTargetId = decision.targetTaskId?.trim() || undefined;
          if (semanticTargetId && !this.runtime.store.getTask(semanticTargetId)) {
            const scopeCandidates = this.runtime.store
              .listTasks(resolvedProject ? { projectId: resolvedProject.id } : undefined)
              .filter((t) =>
                decision.control === "resume"
                  ? t.status === "paused" || t.status === "rate_limited"
                  : t.status === "running" || t.status === "needs_input" || t.status === "queued"
              )
              .slice(0, 5);
            const disambiguationId =
              scopeCandidates.length > 0
                ? this.registerControlDisambiguation(
                    decision.control,
                    anchors.cleanText,
                    scopeCandidates,
                    resolvedProject?.id ?? null,
                    input.permLevel ?? decision.permLevel ?? undefined
                  )
                : undefined;
            const res: CommandRouteResult =
              scopeCandidates.length > 0
                ? {
                    action: "disambiguation_required",
                    deduplicated: false,
                    kind: "control",
                    controlAction: decision.control,
                    disambiguationId,
                    allowCreateNew: false,
                    prompt: `语义识别的目标任务（${semanticTargetId}）已不存在或已移除，为避免误操作其他任务，请明确选择要${
                      decision.control === "pause" ? "暂停" : decision.control === "resume" ? "恢复" : "取消"
                    }的任务：`,
                    candidates: scopeCandidates.map((t) => ({
                      taskId: t.id,
                      title: t.title,
                      status: t.status,
                      projectId: t.projectId,
                    })),
                  }
                : {
                    action: "direct_reply",
                    deduplicated: false,
                    reply: `语义识别的目标任务（${semanticTargetId}）已不存在或已移除，已中止本次操作。`,
                    executorId: "router",
                  };
            this.recordRouteDecisionEvent(input, res, {
              extraPayload: {
                reason: "stale_semantic_control_target",
                control: decision.control,
                targetTaskId: semanticTargetId,
              },
            });
            return res;
          }
          const res = await this.executeControl(
            decision.control,
            semanticTargetId,
            resolvedProject?.id,
            explicitExecutorId,
            input,
            anchors.cleanText,
            decision.permLevel ?? undefined
          );
          this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, `control:${res.action}`);
          return res;
        }

        if (decision.intent === "disambiguate") {
          const candidates = (decision.candidateTaskIds ?? [])
            .map((id) => this.runtime.store.getTask(id))
            .filter((t): t is Task => Boolean(t) && (!resolvedProject || t!.projectId === resolvedProject.id));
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
            this.recordRouteDecisionEvent(input, res, { extraPayload: { brain: decision.providerLabel } });
            this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.prompt);
            return res;
          }
        }

        if (decision.intent === "new_task") {
          if (decision.needsContext && input.source === "assistant" && !independentRequest(anchors.cleanText)) {
            return resolveContext();
          }
          // WP-02 (A3): Deterministic user read-only text constraint ALWAYS overrides brain write inference
          return this.dispatchNewSubagent(
            input,
            anchors.cleanText,
            resolvedProject?.id ?? null,
            explicitExecutorId,
            decision.suggestedTitle || deriveReadableTitle(anchors.cleanText),
            scopeKey,
            reqEpoch,
            decision.suggestedExecutorId ?? undefined
          );
        }
      }
    }

    // 5. Fallback heuristics (when LLM brain is disabled, offline, or user explicitly specified an executor)
    if (!input.forceNewTask && !explicitDispatch && detectSimpleMetaChat(anchors.cleanText)) {
      const res: CommandRouteResult = {
        action: "direct_reply",
        deduplicated: false,
        reply: this.buildMetaReply(),
        executorId: "assistant-router",
      };
      this.recordRouteDecisionEvent(input, res);
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.reply);
      return res;
    }

    if (!input.forceNewTask && !explicitDispatch && detectFollowUpSupplementIntent(anchors.cleanText)) {
      const target = this.resolveRecentSupplementTarget(resolvedProject?.id);
      if (target.kind === "single") {
        const out = await this.runtime.appendInstruction(target.task.id, {
        supplementId:input.idempotencyKey,
          text: anchors.cleanText,
          mode: "queue",
          executorId: explicitExecutorId,
          modelId: input.modelId,
          reasoningEffort: input.reasoningEffort,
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
        this.recordRouteDecisionEvent(input, res, {
          taskId: out.task.id,
          extraPayload: { text: anchors.cleanText, autoAttached: true },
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
        this.recordRouteDecisionEvent(input, res);
        return res;
      }
    }

    if (input.source === "assistant" && !input.forceNewTask && !explicitDispatch &&
        /[?？]$|你觉得|为什么|有什么问题|能不能解释/.test(anchors.cleanText) &&
        !/(?:帮我|请)(?:修改|实现|修复|编写|创建)/.test(anchors.cleanText)) {
      const res = { action: "direct_reply", deduplicated: false, executorId: "assistant-router",
        reply: "主对话暂时无法回答，未派发任务。如果需要检查项目，请明确指定子代理。" } as const;
      this.recordRouteDecisionEvent(input, res);
      this.recordTurn(scopeKey, reqEpoch, anchors.cleanText, res.reply);
      return res;
    }

    // 6. Default: dispatch a new subagent task
    return this.dispatchNewSubagent(
      input,
      anchors.cleanText,
      resolvedProject?.id ?? null,
      explicitExecutorId,
      deriveReadableTitle(anchors.cleanText),
      scopeKey,
      reqEpoch
    );
  }

  private replayTaskCreation(
    task: Task,
    receipt = this.runtime.store.getInitialRouteDecision(task.id)
  ): CommandRouteResult {
    const saved = receipt?.payload;
    // Legacy explicit dispatches have no route event. Recover only recorded facts.
    const firstRun = receipt
      ? receipt.runId ? this.runtime.store.getRun(receipt.runId) : null
      : this.runtime.store.listRunsByTask(task.id).at(-1);
    return {
      action: "task_created",
      deduplicated: true,
      task,
      runId: receipt?.runId ?? this.runtime.store.listRunsByTask(task.id).at(-1)?.id ?? null,
      executorId: typeof saved?.executorId === "string" ? saved.executorId : firstRun?.executorId,
      modelId: typeof saved?.modelId === "string" ? saved.modelId : firstRun?.modelId ?? null,
      routingReason: typeof saved?.reason === "string" ? saved.reason : undefined,
    };
  }

  private resolveAutoExecutor(
    cleanText: string,
    projectId: string | null,
    input: SubmitCommandInput,
    suggestedExecutorId?: string
  ): { executorId: string; reason: string; category: string; fallbackUsed: boolean } {
    const project = projectId ? this.runtime.store.getProject(projectId) : null;
    if (project && project.autoRouteEnabled === false) {
      return {
        executorId: project.defaultExecutorId,
        reason: `项目「${project.name}」已关闭自动分流，固定使用默认助理 ${project.defaultExecutorId}`,
        category: "project_fixed_default",
        fallbackUsed: false,
      };
    }
    const attachmentKind = input.attachments?.length
      ? input.attachments.some(file => file.mime !== "text/plain") ? "image" : "text"
      : undefined;
    const registeredIds = new Set(this.runtime.registry.list().map((a) => a.id));
    const candidates = this.runtime.store
      .listExecutorConfigs()
      .filter((cfg) => registeredIds.has(cfg.executorId))
      .map((cfg) => ({
        executorId: cfg.executorId,
        enabled: cfg.enabled,
        worktreeWrite: cfg.capabilities.worktreeWrite,
        acceptsImages: attachmentKind === "image" && ["agy-acp", "codex-exec"].includes(cfg.executorId)
          ? this.runtime.resolveInitialModel(cfg.executorId, project, input).acceptsImages : undefined,
        cooldownUntil: cfg.cooldownUntil,
        configured: cfg.executorId === "direct-llm" ? Boolean(this.directLlm?.isConfigured()) : true,
        verifiedLevel: cfg.capabilities.verifiedLevel,
      }));
    const decision = selectExecutorByPolicy({
      text: cleanText,
      permLevel: "worktree_write",
      candidates,
      defaultExecutorId: project?.defaultExecutorId ?? null,
      suggestedExecutorId: suggestedExecutorId ?? null,
      attachmentKind,
    });
    return decision;
  }

  private redispatchSources(projectId: string, text: string, taskId?: string) {
    const topic = text.toLowerCase()
      .replace(/重新派发|重新分派|重派|重新派个|重新派一个|重新指派|子任务|子代理|任务|完成|继续|后续|修复|整改|之前|刚才|上次|那个|这个|问题|bug|帮我|麻烦|请|把|的|[\s，。！、]/g, "");
    const tasks = this.runtime.store.listTasks({projectId}).filter(t => !taskId || taskId === t.id);
    const matched = tasks.filter(t => taskId || (t.title + " " + t.goal).toLowerCase().includes(topic));
    // A request without a unique topic requires an explicit choice, even
    // when there is only one unrelated task in scope.
    return (matched.length ? matched : tasks).slice(0, 20).map(t => {
      const feedback = this.runtime.store.taskFeedback(t.id)
        .map(e => e.text).filter(s => s && !progressQuery(s));
      const inputText = [...new Set([t.goal, t.dispatchContext?.excerpt, ...t.constraints, ...feedback])]
        .filter(Boolean).join("\n");
      return {id:"task:"+t.id, projectId, createdAt:t.updatedAt, inputText,
        requiresChoice: (!topic && !taskId) || matched.length !== 1};
    });
  }

  private async dispatchNewSubagent(
    input: SubmitCommandInput,
    cleanText: string,
    projectId: string | null,
    executorId: string | undefined,
    title: string,
    scopeKey: string,
    reqEpoch: string,
    suggestedExecutorId?: string,
    dispatchContext?: Task["dispatchContext"]
  ): Promise<CommandRouteResult> {
    if(input.parent){
      const parent=this.runtime.store.getTask(input.parent);
      if(!parent || parent.projectId!==projectId || !["accepted","archived"].includes(parent.status))
        throw Error("来源任务已变化或不属于此项目");
      const excerpt=input.contextNote??"";
      dispatchContext={version:1,sourceId:"task:"+input.parent,digest:createHash("sha256").update(excerpt).digest("hex"),instruction:cleanText,excerpt};
    }
    const initialConstraints = [...(input.constraints ?? [])];
    if (!projectId) throw Error("请先选择项目目录后再派发任务。");
    const finalPermLevel = "worktree_write";

    const route = executorId
      ? {
          executorId,
          category: input.executorId ? "explicit_selection" : "explicit_directive",
          reason: `按你的显式指定派发给 ${executorId}（${input.executorId ? "请求中选择的执行器" : "消息中的执行器指令"}）`,
          fallbackUsed: false,
        }
      : this.resolveAutoExecutor(cleanText, projectId, input, suggestedExecutorId);
    const chosenExecutorId = route.executorId;

    this.thinking.delete(input.idempotencyKey);
    if (dispatchContext && this.getScopeEpoch(scopeKey) !== reqEpoch) throw new Error("引用来源已失效。");
    const created = await this.runtime.createAndStartTask({
      targetPaths: input.targetPaths,
      runOptions: input.runOptions,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: computeCommandFingerprint(input),
      projectId,
      title,
      attachments:input.attachments,
      goal: cleanText,
      baseline:input.baseline,parent:input.parent,
      dispatchContext,
      constraints: initialConstraints,
      executorId: chosenExecutorId,
      modelId: input.modelId,
      reasoningEffort: input.reasoningEffort,
      expectedBranch: input.expectedBranch,
      deliveryMode: input.deliveryMode,
      permLevel: finalPermLevel,
      approvalPolicy: input.approvalPolicy,
    });

    if (created.deduplicated) return this.replayTaskCreation(created.task);

    const runId = created.run?.id ?? null;
    const dispatchedExecutor = created.run?.executorId ?? chosenExecutorId;
    const modelId = created.run ? created.run.modelId ?? null
      : this.runtime.store.meta<{wireModelId:string|null}>(created.task.id,"pin")?.wireModelId ?? null;
    const routingReason = dispatchedExecutor === chosenExecutorId ? route.reason
      : `${route.reason}。运行记录中的实际执行器为 ${dispatchedExecutor}`;
    this.runtime.store.appendEvent({
      taskId: created.task.id,
      runId,
      eventType: "route_decision",
      payload: {
        action: "task_created",
        executorId: dispatchedExecutor,
        modelId,
        effort: created.run?.reasoningEffort ?? this.runtime.store.meta<{wireEffort:string|null}>(created.task.id,"pin")?.wireEffort,
        category: route.category,
        fallbackUsed: route.fallbackUsed,
        reason: routingReason,
      },
    });

    this.recordTurn(scopeKey, reqEpoch, cleanText, `已派发子代理「${created.task.title}」(${created.task.id})`);
    return {
      action: "task_created",
      deduplicated: false,
      task: created.task,
      runId,
      executorId: dispatchedExecutor,
      modelId,
      routingReason,
    };
  }

  private buildProjectConflictDisambiguation(
    conflictTask: Task,
    scopeProjectId: string,
    kind: "control" | "supplement",
    input: SubmitCommandInput,
    scopeCandidates: Task[] = []
  ): Extract<CommandRouteResult, { action: "disambiguation_required" }> {
    const scopeProject = this.runtime.store.getProject(scopeProjectId);
    const taskProject = conflictTask.projectId ? this.runtime.store.getProject(conflictTask.projectId) : null;
    const dedup = new Map<string, Task>();
    for (const c of scopeCandidates) dedup.set(c.id, c);
    dedup.set(conflictTask.id, conflictTask);
    const candidates = Array.from(dedup.values()).slice(0, 5);
    const res: Extract<CommandRouteResult, { action: "disambiguation_required" }> = {
      action: "disambiguation_required",
      deduplicated: false,
      kind,
      allowCreateNew: kind === "supplement",
      prompt: `当前位于项目「${scopeProject?.name ?? scopeProjectId}」，但目标任务「${conflictTask.title}」属于项目「${taskProject?.name ?? "未绑定项目"}」。请确认操作目标，避免跨项目误操作：`,
      candidates: candidates.map((t) => ({
        taskId: t.id,
        title: t.title,
        status: t.status,
        projectId: t.projectId,
      })),
    };
    this.recordRouteDecisionEvent(input, res, {
      extraPayload: {
        reason: "cross_project_target_conflict",
        scopeProjectId,
        conflictTaskId: conflictTask.id,
        conflictTaskProjectId: conflictTask.projectId,
      },
    });
    return res;
  }

  private async executeControl(
    control: "pause" | "resume" | "cancel",
    explicitTaskId: string | undefined,
    projectId: string | undefined,
    explicitExecutorId: string | undefined,
    input: SubmitCommandInput,
    cleanText: string,
    semanticPermLevel?: PermissionLevel
  ): Promise<CommandRouteResult> {
    const target = this.resolveControlTarget(control, explicitTaskId, projectId);
    if (target.kind === "project_conflict") {
      const res = this.buildProjectConflictDisambiguation(
        target.task,
        target.scopeProjectId,
        "control",
        input,
        target.scopeCandidates
      );
      const disambiguationId = this.registerControlDisambiguation(
        control,
        cleanText,
        [...target.scopeCandidates, target.task],
        projectId ?? null,
        input.permLevel ?? semanticPermLevel
      );
      return { ...res, controlAction: control, disambiguationId };
    }
    if (target.kind === "ambiguous") {
      const disambiguationId = this.registerControlDisambiguation(
        control,
        cleanText,
        target.candidates,
        projectId ?? null,
        input.permLevel ?? semanticPermLevel
      );
      const res: CommandRouteResult = {
        action: "disambiguation_required",
        deduplicated: false,
        kind: "control",
        controlAction: control,
        disambiguationId,
        allowCreateNew: false,
        prompt: `当前有多个任务可${control === "pause" ? "暂停" : control === "resume" ? "恢复" : "取消"}，请选择具体任务：`,
        candidates: target.candidates.map((t) => ({
          taskId: t.id,
          title: t.title,
          status: t.status,
          projectId: t.projectId,
        })),
      };
      this.recordRouteDecisionEvent(input, res);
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
      // WP-04 (B8): Repeated "resume" on an already-running task must NOT implicitly cancel/re-dispatch it
      if (target.task.status === "running" || target.task.status === "needs_input") {
        const latestRun = this.runtime.store.listRunsByTask(target.task.id)[0];
        if (!explicitExecutorId || explicitExecutorId === latestRun?.executorId) {
          const res: CommandRouteResult = {
            action: "direct_reply",
            deduplicated: false,
            reply: `任务「${target.task.title}」已经在运行中，无需重复继续。`,
            executorId: "router",
          };
          this.recordRouteDecisionEvent(input, res, {
            taskId: target.task.id,
            extraPayload: { reason: "already_running_resume_ignored" },
          });
          return res;
        }
      }
      await this.runtime.handoffOrResumeTask(target.task.id, {
        idempotencyKey: `cmd_run:${input.idempotencyKey}`,
        executorId: explicitExecutorId,
        modelId: input.modelId,
        reasoningEffort: input.reasoningEffort,
        approvalPolicy: input.approvalPolicy,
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
    this.recordRouteDecisionEvent(input, res, {
      taskId: updated.id,
      extraPayload: { control },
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
  ):
    | { kind: "single"; task: Task }
    | { kind: "ambiguous"; candidates: Task[] }
    | { kind: "project_conflict"; task: Task; scopeProjectId: string; scopeCandidates: Task[] }
    | { kind: "none" } {
    const scopeTasks = this.runtime.store.listTasks(projectId ? { projectId } : undefined);
    const scopeCandidates =
      control === "resume"
        ? scopeTasks.filter((t) => t.status === "paused" || t.status === "rate_limited")
        : scopeTasks.filter((t) => t.status === "running" || t.status === "needs_input" || t.status === "queued");

    if (explicitTaskId) {
      const t = this.runtime.store.getTask(explicitTaskId);
      if (!t) return { kind: "none" };
      if (projectId && t.projectId !== projectId) {
        return { kind: "project_conflict", task: t, scopeProjectId: projectId, scopeCandidates: scopeCandidates.slice(0, 4) };
      }
      return { kind: "single", task: t };
    }

    if (scopeCandidates.length === 0) return { kind: "none" };
    if (scopeCandidates.length === 1) return { kind: "single", task: scopeCandidates[0] };
    return { kind: "ambiguous", candidates: scopeCandidates.slice(0, 5) };
  }
}
