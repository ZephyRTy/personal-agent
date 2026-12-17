import {codexMeter} from "../runtime/cost.ts";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import {
  normalizeCodexModelList,
  type ApprovalPolicy,
  type ExecutorCapabilities,
  type ModelCatalogEntry,
  type PermissionOption,
  type PermissionOutcome,
} from "@personal-agent/shared";
import { confirmProcessGroupExit } from "../utils/process.ts";
import type {
  ExecutorAdapter,
  ExecutorHealth,
  ExecutorRunHandle,
  ExecutorRunRequest,
  ExecutorRunResult,
} from "./types.ts";

export function buildOfficialCodexEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k === "OPENAI_API_KEY" || k === "OPENAI_BASE_URL" || k === "OPENAI_ORG_ID") continue;
    clean[k] = v;
  }
  return clean;
}

function mapCodexApprovalPolicy(
  permLevel: "read_only" | "worktree_write",
  policy: ApprovalPolicy | undefined
): "untrusted" | "on-request" | "never" {
  if (permLevel === "read_only") return "on-request";
  if (policy === "strict") return "untrusted";
  if (policy === "full_auto") return "never";
  // Both `on_request` and `auto_workspace` route callbacks through Harness policy guard + blacklist
  return "on-request";
}

function outcomeToCodexDecision(outcome: PermissionOutcome): "accept" | "decline" | "cancel" {
  if (outcome.outcome !== "selected") return "cancel";
  if (outcome.optionId === "accept") return "accept";
  return "decline";
}

const CODEX_RATE_LIMIT_PATTERN =
  /(?:\bhttp\s*429\b|\bstatus(?:\s*code)?[:=\s]+429\b|\b429\s+too\s+many\s+requests\b|too\s+many\s+requests|rate[\s_-]?limit(?:ed|\s+exceeded|\s+reached)|usage[\s_-]?limit\s+(?:reached|exceeded)|quota[\s_-]?exceeded|insufficient_quota)/i;

const CODEX_STANDARD_APPROVAL_OPTIONS: PermissionOption[] = [
  { optionId: "accept", name: "允许这次", kind: "allow_once" },
  { optionId: "decline", name: "拒绝这次", kind: "reject_once" },
];

export interface CodexAdapterOptions {
  /** Defaults to duplex `app-server`; can be set to `exec` for legacy single-turn compatibility. */
  transportMode?: "app-server" | "exec";
}

/**
 * M2 Upgraded Codex Adapter:
 * - Uses `codex app-server` v2 JSON-RPC 2.0 duplex protocol over stdio by default.
 * - Unlocks real-time command & fileChange approvals, cooperative `turn/interrupt`,
 *   native `thread/resume`, official `model/list`, and per-turn `effort` reasoning control.
 * - Retains `codex-exec` id for seamless backwards compatibility with existing configs & `@codex` aliases.
 */
export class CodexExecAdapter implements ExecutorAdapter {
  public readonly id = "codex-exec";
  public readonly displayName = "Codex (ChatGPT 订阅 · App Server)";
  public readonly defaultModel: string | null = null;
  public readonly capabilities: ExecutorCapabilities;
  private readonly transportMode: "app-server" | "exec";

  constructor(opts: CodexAdapterOptions = {}) {
    this.transportMode = opts.transportMode ?? "app-server";
    const duplex = this.transportMode === "app-server";
    this.capabilities = {
      streaming: true,
      approvalGate: duplex,
      cooperativeCancel: duplex,
      sessionResume: duplex,
      worktreeWrite: true,
      structuredOutput: false,
      quotaQuery: false,
      verifiedLevel: "verified",
    };
  }

  async checkHealth(): Promise<ExecutorHealth> {
    const env = buildOfficialCodexEnv();
    const verRes = spawnSync("codex", ["--version"], { env, encoding: "utf8" });
    if (verRes.status !== 0) {
      return { executorId: this.id, available: false, error: verRes.stderr?.trim() || "codex binary not found" };
    }
    const version = (verRes.stdout || "").trim();

    const loginRes = spawnSync("codex", ["login", "status"], { env, encoding: "utf8" });
    const combined = `${loginRes.stdout ?? ""}\n${loginRes.stderr ?? ""}`.trim();
    if (loginRes.status !== 0 || !combined.includes("Logged in")) {
      return { executorId: this.id, available: false, version, error: combined || "Not signed in" };
    }

    return {
      executorId: this.id,
      available: true,
      version,
      authSummary: combined.split("\n").find((l) => l.includes("Logged in")) ?? "Logged in",
    };
  }

  async fetchModels(): Promise<{ source: "official_live" | "fallback"; models: ModelCatalogEntry[] }> {
    const env = buildOfficialCodexEnv();
    const child = spawn("codex", ["app-server"], {
      env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    child.once("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
    });

    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("codex model/list timed out")), 15_000);
        const rl = createInterface({ input: child.stdout });
        const send = (payload: Record<string, unknown>) => {
          if (!exited) child.stdin.write(JSON.stringify(payload) + "\n");
        };

        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          let msg: any;
          try {
            msg = JSON.parse(trimmed);
          } catch {
            return;
          }
          if (msg.id === 1) {
            if (msg.error) {
              clearTimeout(timer);
              reject(new Error(msg.error.message ?? "codex initialize failed"));
              return;
            }
            send({ jsonrpc: "2.0", method: "initialized" });
            send({ jsonrpc: "2.0", id: 2, method: "model/list", params: { limit: 50, includeHidden: false } });
          } else if (msg.id === 2) {
            clearTimeout(timer);
            if (msg.error) {
              reject(new Error(msg.error.message ?? "codex model/list failed"));
            } else {
              resolve(msg.result);
            }
          }
        });

        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", () => {
          clearTimeout(timer);
          reject(new Error("codex app-server exited before returning model/list"));
        });

        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "personal-agent-harness", title: "Personal Agent Harness", version: "0.1.0" },
            capabilities: null,
          },
        });
      });

      const models = normalizeCodexModelList(result);
      if (models.length > 0) {
        return { source: "official_live", models };
      }
      return { source: "fallback", models: [] };
    } catch {
      return { source: "fallback", models: [] };
    } finally {
      await confirmProcessGroupExit({
        pid: child.pid,
        isExited: () => exited,
        getExitInfo: () => ({ exitCode, exitSignal }),
        cancelSent: true,
        onBeforeTerm: () => child.stdin.end(),
      }).catch(() => undefined);
    }
  }

  async startRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
    if (this.transportMode === "exec") {
      if(req.images?.length) throw Error("Codex 旧执行模式不支持图片");
      return this.startLegacyExecRun(req);
    }
    return this.startAppServerRun(req);
  }

  private async startAppServerRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
    const env = buildOfficialCodexEnv();
    const sandbox = (req.directProposal || req.permLevel === "read_only") ? "read-only" : "workspace-write";
    const approvalPolicy = mapCodexApprovalPolicy(req.directProposal ? "read_only" : req.permLevel, req.approvalPolicy);

    const child: ChildProcessWithoutNullStreams = spawn("codex", ["app-server"], {
      cwd: req.cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    req.onRuntimeInfo?.({ pid: child.pid });
    child.stdin?.on("error", () => {
      // Ignore EPIPE / ERR_STREAM_WRITE_AFTER_END races during cooperative cancel or shutdown
    });

    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let cancelSent = false;
    let rateLimited = false;
    let nextId = 1;
    let activeThreadId: string | null = null;
    let activeTurnId: string | null = null;
    let deltaText = "";
    let usageUpdate=codexMeter(!!req.resumeSessionId);
    let tokens:import("@personal-agent/shared").RunUsage|undefined;
    let finalAnswer = "";
    let sawProgress = false;
    let fallbackItemText = "";
    let stderrBuf = "";
    const startedAt = Date.now();

    const pendingRpc = new Map<
      number,
      { resolve: (val: any) => void; reject: (err: Error) => void; method: string; timer?: NodeJS.Timeout }
    >();

    let resolveTurnDone!: (res: { status: string; errorMessage?: string }) => void;
    let turnResolved = false;
    const turnCompletedPromise = new Promise<{ status: string; errorMessage?: string }>((resolve) => {
      resolveTurnDone = (val) => {
        if (!turnResolved) {
          turnResolved = true;
          resolve(val);
        }
      };
    });

    const sendRaw = (payload: Record<string, unknown>) => {
      if (exited || child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) {
        throw new Error("Codex app-server process is not running");
      }
      child.stdin.write(JSON.stringify(payload) + "\n");
    };

    const trySendRaw = (payload: Record<string, unknown>) => {
      if (exited || child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) return;
      try {
        child.stdin.write(JSON.stringify(payload) + "\n");
      } catch {
        // Process exited or stdin closed while awaiting user approval
      }
    };

    const rpcRequest = (method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<any> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                pendingRpc.delete(id);
                reject(new Error(`Codex app-server ${method} timed out after ${timeoutMs}ms`));
              }, timeoutMs)
            : undefined;
        pendingRpc.set(id, { resolve, reject, method, timer });
        try {
          sendRaw({ jsonrpc: "2.0", id, method, params });
        } catch (err) {
          if (timer) clearTimeout(timer);
          pendingRpc.delete(id);
          reject(err as Error);
        }
      });
    };

    // Only silence counts. A pending approval belongs to the user, not to
    // the model's idle budget. Requests can arrive before turn/start resolves.
    const idleMs = req.timeoutMs ?? (req.onIdleChange ? 180_000 : 240_000);
    let timer: NodeJS.Timeout | undefined;
    let reminder: (() => void) | undefined;
    let awaiting = 0;
    let watching = false;
    let timedOut = false;
    const clearIdle = () => {
      clearTimeout(timer);
      timer = undefined;
      if (reminder) {
        reminder = undefined;
        req.onIdleChange?.();
      }
    };
    const activity = () => {
      if (!watching || turnResolved || cancelSent || awaiting) return;
      if (timer) {
        timer.refresh();
        return;
      }
      clearIdle();
      timer = setTimeout(() => {
        timer = undefined;
        if (turnResolved || cancelSent || awaiting || !watching) return;
        if (req.onIdleChange) {
          const resume = () => { if (reminder === resume) activity(); };
          reminder = resume;
          req.onIdleChange(resume);
          return;
        }
        timedOut = true;
        cancelSent = true;
        resolveTurnDone({ status: "failed", errorMessage: `Codex app-server idle for ${idleMs}ms` });
        if (activeThreadId && activeTurnId && !exited) {
          void rpcRequest("turn/interrupt", { threadId: activeThreadId, turnId: activeTurnId }, 3000)
            .catch(() => undefined);
        }
      }, idleMs);
    };
    const permission = async (payload: Parameters<typeof req.onPermissionRequest>[0]) => {
      awaiting++;
      clearIdle();
      try {
        return await req.onPermissionRequest(payload);
      } finally {
        awaiting--;
        activity();
      }
    };

    const handleServerRequest = async (msg: any) => {
      const id = msg.id;
      const method = String(msg.method ?? "");
      const params = (msg.params ?? {}) as Record<string, any>;

      if (method === "item/commandExecution/requestApproval") {
        const command = typeof params.command === "string" ? params.command : "";
        const reason = typeof params.reason === "string" ? params.reason : "";
        const externalRequestId = String(params.approvalId ?? params.itemId ?? id);
        let outcome: PermissionOutcome;
        try {
          outcome = await permission({
            externalRequestId,
            toolName: "commandExecution",
            toolSummary: command || reason || "运行命令",
            toolArgs: {
              command,
              cwd: params.cwd ?? req.cwd,
              reason: reason || undefined,
              kind: params.kind ?? "command",
            },
            options: CODEX_STANDARD_APPROVAL_OPTIONS,
          });
        } catch {
          outcome = { outcome: "cancelled", reason: "approval_callback_error" };
        }
        trySendRaw({ jsonrpc: "2.0", id, result: { decision: outcomeToCodexDecision(outcome) } });
        return;
      }

      if (method === "item/fileChange/requestApproval") {
        // Hard B03 fail-closed guard in read_only mode
        if (req.directProposal || req.permLevel === "read_only") {
          req.onDiagnostic?.({ kind: "write_denied", rawLine: method });
          trySendRaw({ jsonrpc: "2.0", id, result: { decision: "decline" } });
          return;
        }
        const reason = typeof params.reason === "string" ? params.reason : "";
        const grantRoot = typeof params.grantRoot === "string" ? params.grantRoot : undefined;
        let outcome: PermissionOutcome;
        try {
          outcome = await permission({
            externalRequestId: String(params.itemId ?? id),
            toolName: "fileChange",
            toolSummary: reason || (grantRoot ? `修改目录文件 (${grantRoot})` : "修改工作区文件"),
            toolArgs: {
              reason: reason || undefined,
              grantRoot,
              cwd: req.cwd,
            },
            options: CODEX_STANDARD_APPROVAL_OPTIONS,
          });
        } catch {
          outcome = { outcome: "cancelled", reason: "approval_callback_error" };
        }
        trySendRaw({ jsonrpc: "2.0", id, result: { decision: outcomeToCodexDecision(outcome) } });
        return;
      }

      if (method === "execCommandApproval" || method === "applyPatchApproval") {
        if (method === "applyPatchApproval" && (req.directProposal || req.permLevel === "read_only")) {
          req.onDiagnostic?.({ kind: "write_denied", rawLine: method });
          trySendRaw({ jsonrpc: "2.0", id, result: { decision: "denied" } });
          return;
        }
        let outcome: PermissionOutcome;
        try {
          outcome = await permission({
            externalRequestId: String(params.callId ?? id),
            toolName: method,
            toolSummary: String(params.reason ?? params.command ?? method),
            toolArgs: params,
            options: CODEX_STANDARD_APPROVAL_OPTIONS,
          });
        } catch {
          outcome = { outcome: "cancelled", reason: "approval_callback_error" };
        }
        trySendRaw({
          jsonrpc: "2.0",
          id,
          result: { decision: outcome.outcome === "selected" && outcome.optionId === "accept" ? "approved" : "denied" },
        });
        return;
      }

      // Fail-closed for any unsupported interactive/permission request
      if (method === "item/permissions/requestApproval") {
        trySendRaw({ jsonrpc: "2.0", id, result: { permissions: {}, scope: "turn" } });
        return;
      }
      trySendRaw({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unsupported Codex client request (fail-closed): ${method}` },
      });
    };

    const handleNotification = (msg: any) => {
      const method = String(msg.method ?? "");
      const params = (msg.params ?? {}) as Record<string, any>;

      if (activeThreadId && params.threadId && params.threadId !== activeThreadId) return;
      if (activeTurnId && params.turnId && params.turnId !== activeTurnId) return;
      if(method==="thread/tokenUsage/updated"){
        const next=usageUpdate(params.tokenUsage);
        if(next && (next.totalTokens??0)>(tokens?.totalTokens??-1)){tokens=next;req.onUsage?.(next)}
        return;
      }
      if (method === "item/started" || method === "item/completed" || method === "turn/diff/updated" ||
          method === "turn/plan/updated" ||
          (params.delta && ["item/agentMessage/delta", "item/reasoning/textDelta",
            "item/reasoning/summaryTextDelta", "item/commandExecution/outputDelta",
            "item/fileChange/outputDelta", "command/exec/outputDelta"].includes(method))) {
        activity();
      }

      if (method === "turn/plan/updated") {
        const rawPlan = params.plan ?? params.steps;
        if (Array.isArray(rawPlan) && rawPlan.length > 0) {
          req.onStream({
            channel: "plan",
            data: {
              steps: rawPlan,
              explanation: typeof params.explanation === "string" ? params.explanation : undefined,
            },
          });
        }
        return;
      }

      if (method === "item/agentMessage/delta") {
        const delta = String(params.delta ?? "");
        if (delta) {
          deltaText += delta;
          req.onStream({ channel: "text", data: { text: delta } });
        }
        return;
      }

      if (method === "item/completed") {
        const item = params.item as Record<string, any> | undefined;
        if (item?.type === "agentMessage" && typeof item.text === "string") {
          if (item.phase === "commentary") {
            sawProgress = true;
            if (deltaText && !deltaText.endsWith("\n\n")) {
              const sep = deltaText.endsWith("\n") ? "\n" : "\n\n";
              deltaText += sep;
              req.onStream({ channel: "text", data: { text: sep } });
            }
            req.onStream({ channel: "progress", data: { text: item.text } });
            return;
          }
          if (item.phase === "final_answer") finalAnswer = item.text;
          fallbackItemText = item.text;
          if (!deltaText) {
            req.onStream({ channel: "text", data: { text: item.text } });
          }
        } else if (item) {
          req.onStream({ channel: "tool_update", data: item });
        }
        return;
      }

      if (method === "item/started" || method === "command/exec/outputDelta" || method === "turn/diff/updated") {
        req.onStream({ channel: "tool_update", data: { method, ...params } });
        return;
      }

      if (method === "error") {
        const errMsg = String(params.error?.message ?? JSON.stringify(params.error ?? "Codex error"));
        if (CODEX_RATE_LIMIT_PATTERN.test(errMsg)) {
          rateLimited = true;
          req.onDiagnostic?.({ code: 429, kind: "rate_limited", rawLine: errMsg });
        } else {
          req.onDiagnostic?.({ kind: "upstream_error", rawLine: errMsg });
        }
        req.onStream({ channel: "diagnostic", data: { message: errMsg, willRetry: Boolean(params.willRetry) } });
        return;
      }

      if (method === "turn/completed") {
        const turn = params.turn as Record<string, any> | undefined;
        if (activeTurnId && turn?.id && turn.id !== activeTurnId) return;
        const status = String(turn?.status ?? "completed");
        const errMsg = turn?.error?.message ? String(turn.error.message) : undefined;
        if (errMsg && CODEX_RATE_LIMIT_PATTERN.test(errMsg)) {
          rateLimited = true;
          req.onDiagnostic?.({ code: 429, kind: "rate_limited", rawLine: errMsg });
        }
        resolveTurnDone({ status, errorMessage: errMsg });
      }
    };

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        req.onStream({ channel: "terminal", data: { text: trimmed } });
        return;
      }

      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const pending = pendingRpc.get(msg.id);
        if (!pending) return;
        pendingRpc.delete(msg.id);
        if (pending.timer) clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new Error(`Codex ${pending.method} error (${msg.error.code}): ${msg.error.message}`));
        } else {
          pending.resolve(msg.result);
        }
        return;
      }

      if (msg.id !== undefined && typeof msg.method === "string") {
        handleServerRequest(msg).catch((err) => {
          req.onStream({ channel: "terminal", data: { text: `[codex approval handler error] ${String(err)}` } });
        });
        return;
      }

      if (typeof msg.method === "string") {
        handleNotification(msg);
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderrBuf += text;
      if (CODEX_RATE_LIMIT_PATTERN.test(text)) {
        rateLimited = true;
        req.onDiagnostic?.({ code: 429, kind: "rate_limited", rawLine: text.trim() });
      }
      req.onStream({ channel: "terminal", data: { text } });
    });

    child.once("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      for (const [id, pending] of pendingRpc.entries()) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(
          new Error(`Codex app-server exited (code=${code}, signal=${signal}) while awaiting ${pending.method} (id=${id})`)
        );
      }
      pendingRpc.clear();
      resolveTurnDone({
        status: cancelSent ? "interrupted" : code === 0 ? "completed" : "failed",
        errorMessage: code === 0 ? undefined : stderrBuf.trim() || `Codex app-server exited with code ${code}`,
      });
    });

    const done: Promise<ExecutorRunResult> = (async () => {
      try {
        await rpcRequest("initialize", {
          clientInfo: { name: "personal-agent-harness", title: "Personal Agent Harness", version: "0.1.0" },
          capabilities: null,
        });
        sendRaw({ jsonrpc: "2.0", method: "initialized" });

        const threadParams: Record<string, unknown> = {
          cwd: req.cwd,
          sandbox,
          approvalPolicy,
        };
        if (req.modelId) threadParams.model = req.modelId;

        let threadRes: any = null;
        if (req.resumeSessionId) {
          try {
            threadRes = await rpcRequest("thread/resume", {
              ...threadParams,
              threadId: req.resumeSessionId,
              excludeTurns: true,
            });
          } catch {
            threadRes = null;
          }
        }
        if (!threadRes) {
          threadRes = await rpcRequest("thread/start", threadParams);
        }

        activeThreadId = String(threadRes?.thread?.id ?? "");
        if (!activeThreadId) {
          throw new Error("Codex app-server did not return a thread id");
        }
        const fresh = req.resumeSessionId && activeThreadId !== req.resumeSessionId;
        if (fresh) usageUpdate = codexMeter(false);
        req.onRuntimeInfo?.({ pid: child.pid, externalSessionId: activeThreadId });
        if (req.canSend && !req.canSend()) throw Error("任务授权已变化");

        const turnParams: Record<string, unknown> = {
          threadId: activeThreadId,
          input: [{ type: "text", text: fresh ? req.freshPrompt ?? req.prompt : req.prompt, text_elements: [] },...(req.images??[]).map(f=>({type:"image",url:"data:"+f.mime+";base64,"+f.data}))],
          cwd: req.cwd,
          approvalPolicy,
        };
        if (req.modelId) turnParams.model = req.modelId;
        if (req.reasoningEffort) turnParams.effort = req.reasoningEffort;

        // Cancellation may arrive while initializing, or while turn/start is in flight.
        if (cancelSent) return { stopReason: "cancelled", summary: "" };
        const turnRes = await rpcRequest("turn/start", turnParams);
        activeTurnId = turnRes?.turn?.id ? String(turnRes.turn.id) : null;
        if (cancelSent) {
          if (activeTurnId && !exited) {
            await rpcRequest("turn/interrupt", { threadId: activeThreadId, turnId: activeTurnId }, 3000)
              .catch(() => undefined);
          }
          return { stopReason: "cancelled", summary: "" };
        }

        watching = true;
        activity();
        const outcome = await turnCompletedPromise;

        const summary = (finalAnswer || fallbackItemText || (sawProgress ? "" : deltaText)).trim();
        if (sawProgress && !summary && outcome.status === "completed" && !outcome.errorMessage) {
          return { stopReason: "failed", summary: "", errorMessage: "仅收到进度消息，缺少最终回答。" };
        }
        const turnCompletedCleanly = outcome.status === "completed" && !outcome.errorMessage;
        const isRateLimited =
          !turnCompletedCleanly &&
          (rateLimited || Boolean(outcome.errorMessage && CODEX_RATE_LIMIT_PATTERN.test(outcome.errorMessage)));
        const stopReason: ExecutorRunResult["stopReason"] =
          timedOut ? "failed" : cancelSent || outcome.status === "interrupted"
            ? "cancelled"
            : turnCompletedCleanly
              ? "completed"
              : isRateLimited
                ? "rate_limited"
                : outcome.status === "failed"
                  ? "failed"
                  : "completed";

        return {
          stopReason,
          summary,
          errorMessage: outcome.errorMessage,
          usage: { ...tokens, durationMs: Date.now() - startedAt },
        };
      } catch (err: any) {
        const msg = err?.message ?? String(err);
        const isRateLimited = rateLimited || CODEX_RATE_LIMIT_PATTERN.test(msg);
        return {
          stopReason: cancelSent ? "cancelled" : isRateLimited ? "rate_limited" : "failed",
          summary: (finalAnswer || fallbackItemText || (sawProgress ? "" : deltaText)).trim(),
          errorMessage: msg,
          usage: { ...tokens, durationMs: Date.now() - startedAt },
        };
      } finally {
        watching = false;
        clearIdle();
      }
    })();

    return {
      pid: child.pid,
      done,
      requestCancel: () => {
        if (cancelSent) return;
        watching = false;
        clearIdle();
        cancelSent = true;
        if (activeThreadId && activeTurnId && !exited) {
          rpcRequest("turn/interrupt", { threadId: activeThreadId, turnId: activeTurnId }, 3000).catch(() => undefined);
        }
      },
      confirmStop: () =>
        confirmProcessGroupExit({
          pid: child.pid,
          isExited: () => exited,
          getExitInfo: () => ({ exitCode, exitSignal }),
          cancelSent,
          onBeforeTerm: () => {
            if (!child.stdin.destroyed) child.stdin.end();
          },
        }),
    };
  }

  private async startLegacyExecRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
    const env = buildOfficialCodexEnv();
    const sandbox = (req.directProposal || req.permLevel === "read_only") ? "read-only" : "workspace-write";
    const args = ["exec", "--json", "--ignore-user-config", "-C", req.cwd, "-s", sandbox];
    if (req.modelId) args.push("-m", req.modelId);
    args.push(req.prompt);

    const child = spawn("codex", args, {
      cwd: req.cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    req.onRuntimeInfo?.({ pid: child.pid });

    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: string | null = null;
    let cancelSent = false;
    let lastMessage = "";
    let stderrBuf = "";
    const startedAt = Date.now();

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
          lastMessage = ev.item.text;
          req.onStream({ channel: "text", data: { text: ev.item.text } });
        } else {
          req.onStream({ channel: "tool_update", data: ev });
        }
      } catch {
        req.onStream({ channel: "terminal", data: { text: trimmed } });
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderrBuf += text;
      req.onStream({ channel: "terminal", data: { text } });
    });

    const done = new Promise<ExecutorRunResult>((resolve) => {
      const timer = setTimeout(() => {
        cancelSent = true;
        resolve({
          stopReason: "failed",
          summary: lastMessage,
          errorMessage: `Codex exec timed out after ${req.timeoutMs ?? 180_000}ms`,
          usage: { durationMs: Date.now() - startedAt },
        });
      }, req.timeoutMs ?? 180_000);

      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        exited = true;
        exitCode = code;
        exitSignal = signal;
        const rateLimited = /429|rate limit|quota/i.test(stderrBuf);
        resolve({
          stopReason: cancelSent ? "cancelled" : rateLimited ? "rate_limited" : code === 0 ? "completed" : "failed",
          summary: lastMessage.trim(),
          errorMessage: code === 0 ? undefined : stderrBuf.trim() || `Codex exited with code ${code}`,
          usage: { durationMs: Date.now() - startedAt },
        });
      });
    });

    return {
      pid: child.pid,
      done,
      requestCancel: () => {
        cancelSent = true;
      },
      confirmStop: () =>
        confirmProcessGroupExit({
          pid: child.pid,
          isExited: () => exited,
          getExitInfo: () => ({ exitCode, exitSignal }),
          cancelSent,
        }),
    };
  }
}
