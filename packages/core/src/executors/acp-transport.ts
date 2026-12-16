import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  selectPermissionOption,
  type PermissionOption,
  type PermissionOutcome,
  type StopEvidence,
} from "@personal-agent/shared";
import { confirmProcessGroupExit } from "../utils/process.ts";
import type { UpstreamDiagnostic } from "./types.ts";

export interface AcpPermissionParams {
  sessionId: string;
  toolCall?: Record<string, unknown>;
  options: PermissionOption[];
  [key: string]: unknown;
}

export interface AcpSessionUpdate {
  sessionId: string;
  update: {
    sessionUpdate: string;
    [key: string]: unknown;
  };
}

export interface AcpTransportOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  logFile?: string;
  defaultTimeoutMs?: number;
  /** Opt-in for long-running task executors. Brain RPCs keep their absolute deadline. */
  onIdleChange?: (resume?: () => void) => void;
  onUpdate?: (params: AcpSessionUpdate) => void;
  onPermissionRequest?: (params: AcpPermissionParams, requestId: string) => Promise<PermissionOutcome>;
  onDiagnostic?: (diag: UpstreamDiagnostic) => void;
  onStderr?: (text: string) => void;
}

interface PendingRpc {
  resolve: (val: any) => void;
  reject: (err: Error) => void;
  method: string;
  timer?: NodeJS.Timeout;
  sessionId?: string;
  activity?: (permissionDelta: number) => void;
}

export function parseAgyLogLine(line: string): UpstreamDiagnostic | null {
  if (!line.includes("Error ") && !line.includes("attempt ") && !line.includes("配额")) {
    return null;
  }
  if (line.includes("Error 429") || line.includes("限流")) {
    return { code: 429, kind: "rate_limited", rawLine: line.trim() };
  }
  if (line.includes("配额耗尽") || (line.includes("Error 502") && line.includes("配额"))) {
    return { code: 502, kind: "quota_exhausted", rawLine: line.trim() };
  }
  if (line.includes("Error 404") || line.includes("model not exist")) {
    return { code: 404, kind: "model_not_found", rawLine: line.trim() };
  }
  if (line.includes("attempt ") && line.includes("failed")) {
    return { kind: "upstream_error", rawLine: line.trim() };
  }
  return null;
}

export class AcpTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private opts: AcpTransportOptions;
  private logPollTimer: NodeJS.Timeout | null = null;
  private logOffset = 0;

  public cancelSent = false;
  public exited = false;
  public exitCode: number | null = null;
  public exitSignal: string | null = null;

  constructor(opts: AcpTransportOptions) {
    this.opts = opts;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): void {
    this.child = spawn(this.opts.command, this.opts.args, {
      cwd: this.opts.cwd,
      env: this.opts.env ?? process.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = false;
    this.cancelSent = false;

    if (this.opts.logFile && this.opts.onDiagnostic) {
      this.startLogWatcher(this.opts.logFile);
    }

    const rl = createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.opts.onStderr?.(`[non-json stdout] ${trimmed}\n`);
        return;
      }
      this.handleMessage(msg).catch((err) => {
        this.opts.onStderr?.(`[acp handleMessage error] ${String(err)}\n`);
      });
    });

    // The peer may exit between a writable check and the asynchronous write.
    // Reject outstanding calls instead of letting the stream error kill Core.
    this.child.stdin.on("error", (err) => {
      for (const req of this.pending.values()) {
        if (req.timer) clearTimeout(req.timer);
        req.reject(err);
      }
      this.pending.clear();
      this.opts.onStderr?.("[acp stdin] " + err.message);
    });

    this.child.stderr.on("data", (chunk) => {
      this.opts.onStderr?.(chunk.toString());
    });

    this.child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      this.stopLogWatcher();
      for (const [id, req] of this.pending.entries()) {
        if (req.timer) clearTimeout(req.timer);
        req.reject(
          new Error(`ACP process exited (code=${code}, signal=${signal}) while awaiting ${req.method} (id=${id})`)
        );
      }
      this.pending.clear();
    });
  }

  private startLogWatcher(logFile: string): void {
    this.logOffset = 0;
    this.logPollTimer = setInterval(() => {
      if (!existsSync(logFile)) return;
      try {
        const size = statSync(logFile).size;
        if (size <= this.logOffset) return;
        const buf = readFileSync(logFile);
        const chunk = buf.subarray(this.logOffset).toString("utf8");
        this.logOffset = buf.length;
        for (const line of chunk.split("\n")) {
          const diag = parseAgyLogLine(line);
          if (diag) this.opts.onDiagnostic?.(diag);
        }
      } catch {
        // ignore transient errors
      }
    }, 300);
  }

  private stopLogWatcher(): void {
    if (this.logPollTimer) {
      clearInterval(this.logPollTimer);
      this.logPollTimer = null;
    }
  }

  private activePrompt(sessionId: unknown) {
    if (typeof sessionId !== "string") return;
    for (const req of this.pending.values()) {
      if (req.sessionId === sessionId && req.activity) return req;
    }
  }

  private async handleMessage(msg: any): Promise<void> {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const req = this.pending.get(msg.id);
      if (!req) return;
      this.pending.delete(msg.id);
      if (req.timer) clearTimeout(req.timer);
      if (msg.error) {
        req.reject(new Error(`ACP ${req.method} error (${msg.error.code}): ${msg.error.message}`));
      } else {
        req.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === "string") {
      if (msg.method === "session/request_permission") {
        const owner = this.child;
        const reqId = String(msg.id);
        const prompt = this.activePrompt(msg.params?.sessionId);
        prompt?.activity?.(1);
        let outcome: PermissionOutcome;
        if (this.opts.onPermissionRequest) {
          try {
            outcome = await this.opts.onPermissionRequest(msg.params, reqId);
          } catch {
            outcome = { outcome: "cancelled", reason: "permission_handler_error" };
          }
        } else {
          outcome = selectPermissionOption(msg.params?.options, "reject_once");
        }
        prompt?.activity?.(-1);
        // Stop releases approval waiters and closes stdin in the same turn.
        if (this.child !== owner || this.exited || !owner?.stdin.writable) return;
        const wireOutcome =
          outcome.outcome === "selected"
            ? { outcome: "selected", optionId: outcome.optionId }
            : { outcome: "cancelled" };
        this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: { outcome: wireOutcome } });
        return;
      }

      this.sendRaw({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
      });
      return;
    }

    if (msg.method === "session/update") {
      const update = msg.params?.update;
      if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update" ||
          (["agent_message_chunk", "agent_thought_chunk"].includes(update?.sessionUpdate) &&
           update?.content?.text?.length)) {
        this.activePrompt(msg.params.sessionId)?.activity?.(0);
      }
      this.opts.onUpdate?.(msg.params);
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child?.stdin.writable || this.exited) {
      throw new Error("ACP process is not running");
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.opts.defaultTimeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      const req: PendingRpc = { resolve, reject, method };
      this.pending.set(id, req);
      const prompt = method === "session/prompt" && typeof params.sessionId === "string";
      const onIdle = prompt ? this.opts.onIdleChange : undefined;
      let reminder: (() => void) | undefined;
      const expire = () => {
        if (onIdle) {
          if (!this.pending.has(id)) return;
          req.timer = undefined;
          const resume = () => {
            if (reminder === resume) req.activity?.(0);
          };
          reminder = resume;
          onIdle(resume);
          return;
        }
        if (!this.pending.delete(id)) return;
        if (prompt && !this.exited) {
          try { this.cancel(params.sessionId as string); } catch { /* already closing */ }
        }
        reject(new Error(`ACP ${method} timed out after ${effectiveTimeout}ms`));
      };
      if (effectiveTimeout > 0) {
        req.timer = setTimeout(expire, effectiveTimeout);
        if (onIdle) {
          req.sessionId = params.sessionId as string;
          let awaitingPermissions = 0;
          req.activity = (delta) => {
            if (!this.pending.has(id)) return;
            if (reminder) {
              reminder = undefined;
              onIdle();
            }
            awaitingPermissions += delta;
            if (awaitingPermissions > 0) {
              clearTimeout(req.timer);
              req.timer = undefined;
            } else if (req.timer) {
              req.timer.refresh();
            } else {
              req.timer = setTimeout(expire, effectiveTimeout);
            }
          };
        }
      }
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (req.timer) clearTimeout(req.timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  initialize(): Promise<any> {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "personal-agent-harness-core", version: "0.1.0" },
    });
  }

  authenticate(methodId = "oauth-personal"): Promise<any> {
    return this.request("authenticate", { methodId });
  }

  newSession(cwd: string): Promise<any> {
    return this.request("session/new", { cwd, mcpServers: [] });
  }

  loadSession(sessionId: string, cwd: string): Promise<any> {
    return this.request("session/load", { sessionId, cwd, mcpServers: [] });
  }

  setModel(sessionId: string, modelId: string): Promise<any> {
    return this.request("session/set_model", { sessionId, modelId });
  }

  setMode(sessionId: string, modeId: string): Promise<any> {
    return this.request("session/set_mode", { sessionId, modeId });
  }

  prompt(sessionId: string, text: string, timeoutMs = 180_000,images:import("@personal-agent/shared").Attachment[] = []): Promise<any> {
    return this.request("session/prompt", { sessionId, prompt: [{ type: "text", text },...images.map(f=>({type:"image",mimeType:f.mime,data:f.data}))] }, timeoutMs);
  }

  cancel(sessionId: string): void {
    this.cancelSent = true;
    this.notify("session/cancel", { sessionId });
  }

  closeSession(sessionId: string): Promise<any> {
    return this.request("session/close", { sessionId });
  }

  async confirmStop(): Promise<StopEvidence> {
    this.stopLogWatcher();
    return confirmProcessGroupExit({
      pid: this.child?.pid,
      isExited: () => this.exited,
      getExitInfo: () => ({ exitCode: this.exitCode, exitSignal: this.exitSignal }),
      cancelSent: this.cancelSent,
      onBeforeTerm: () => this.child?.stdin.end(),
    });
  }
}
