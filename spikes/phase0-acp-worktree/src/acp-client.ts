import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, readFileSync, statSync } from "node:fs";
import { selectPermissionOption, type PermissionOption, type PermissionOutcome } from "./permission.ts";

export type { PermissionOption, PermissionOutcome };

export interface PermissionRequestParams {
  sessionId: string;
  toolCall?: Record<string, unknown>;
  options: PermissionOption[];
  [key: string]: unknown;
}

export type PermissionHandler = (
  params: PermissionRequestParams,
  requestId: string
) => Promise<PermissionOutcome>;

export interface SessionUpdateParams {
  sessionId: string;
  update: {
    sessionUpdate: string;
    [key: string]: unknown;
  };
}

export interface UpstreamDiagnostic {
  code?: number;
  kind: "quota_exhausted" | "rate_limited" | "model_not_found" | "upstream_error";
  rawLine: string;
}

export type RunLifecycleState = "idle" | "running" | "stop_requested" | "stop_confirmed";

export interface StopEvidence {
  confirmed: boolean;
  pid: number | undefined;
  cancelSent: boolean;
  method: "already_exited" | "sigterm_group" | "sigkill_group" | "unconfirmed_alive";
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  confirmedAt: string;
}

export interface AcpClientOptions {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  useOfficialSubscription?: boolean;
  cliDirName?: string;
  settingsOverride?: Record<string, unknown>;
  logFile?: string;
  defaultTimeoutMs?: number;
  onUpdate?: (params: SessionUpdateParams) => void;
  onPermissionRequest?: PermissionHandler;
  onUpstreamDiagnostic?: (diag: UpstreamDiagnostic) => void;
  onStderr?: (text: string) => void;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  method: string;
  timer?: NodeJS.Timeout;
}

export function buildOfficialAgyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k === "GEMINI_API_KEY" || k === "GOOGLE_GEMINI_BASE_URL" || k === "GOOGLE_API_KEY") continue;
    clean[k] = v;
  }
  return clean;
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

/**
 * F02 Fix: Checks whether any process in the child's process group (`-pgid`) is still alive.
 */
export function isProcessGroupAlive(pgid: number | undefined): boolean {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err: any) {
    // EPERM means process exists but owned by another user; ESRCH means no processes in group
    return err?.code === "EPERM";
  }
}

export function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (err: any) {
    if (err?.code !== "ESRCH") {
      try {
        process.kill(pgid, signal);
      } catch {
        // already exited
      }
    }
  }
}

export class AcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private opts: AcpClientOptions;
  private logPollTimer: NodeJS.Timeout | null = null;
  private logReadOffset = 0;

  public state: RunLifecycleState = "idle";
  public cancelSent = false;
  public exited = false;
  public exitCode: number | null = null;
  public exitSignal: NodeJS.Signals | null = null;
  public lastStopEvidence: StopEvidence | null = null;

  constructor(opts: AcpClientOptions = {}) {
    this.opts = opts;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): void {
    const command = this.opts.command ?? "agy";
    const useOfficial = this.opts.useOfficialSubscription ?? command === "agy";
    const mergedSettings: Record<string, unknown> = {
      ...(useOfficial ? { modelProvider: "", toolPermission: "request-review" } : {}),
      ...(this.opts.settingsOverride ?? {}),
    };

    let args = this.opts.args ? [...this.opts.args] : ["acp", "--stdio"];

    if (command === "agy" && this.opts.cliDirName && !args.includes("--cli_dir_name")) {
      args.push("--cli_dir_name", this.opts.cliDirName);
    }
    if (command === "agy" && Object.keys(mergedSettings).length > 0 && !args.includes("--settings")) {
      args = ["--settings", JSON.stringify(mergedSettings), ...args];
    }
    if (this.opts.logFile && !args.includes("--log-file")) {
      args.push("--log-file", this.opts.logFile);
    }

    const env = this.opts.env ?? (useOfficial ? buildOfficialAgyEnv() : process.env);

    // F02 Fix: Spawn in a dedicated process group (`detached: true` on POSIX) so
    // confirmStop() can reliably terminate the entire process tree (child + grandchildren).
    this.child = spawn(command, args, {
      cwd: this.opts.cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.state = "running";
    this.cancelSent = false;
    this.exited = false;

    if (this.opts.logFile && this.opts.onUpstreamDiagnostic) {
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
        this.opts.onStderr?.(`[handleMessage error] ${String(err)}\n`);
      });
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
          new Error(
            `ACP process exited (code=${code}, signal=${signal}) while awaiting ${req.method} (id=${id})`
          )
        );
      }
      this.pending.clear();
    });
  }

  private startLogWatcher(logFile: string): void {
    this.logReadOffset = 0;
    this.logPollTimer = setInterval(() => {
      if (!existsSync(logFile)) return;
      try {
        const size = statSync(logFile).size;
        if (size <= this.logReadOffset) return;
        const buf = readFileSync(logFile);
        const chunk = buf.subarray(this.logReadOffset).toString("utf8");
        this.logReadOffset = buf.length;
        for (const line of chunk.split("\n")) {
          const diag = parseAgyLogLine(line);
          if (diag) {
            this.opts.onUpstreamDiagnostic?.(diag);
          }
        }
      } catch {
        // ignore transient read errors
      }
    }, 300);
  }

  private stopLogWatcher(): void {
    if (this.logPollTimer) {
      clearInterval(this.logPollTimer);
      this.logPollTimer = null;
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
        const requestId = String(msg.id);
        let outcome: PermissionOutcome;
        if (this.opts.onPermissionRequest) {
          try {
            outcome = await this.opts.onPermissionRequest(msg.params, requestId);
          } catch {
            // F01 Fix: fail-closed on handler exception
            outcome = { outcome: "cancelled", reason: "permission_handler_error" };
          }
        } else {
          // F01 Fix: fail-closed default using shared selector
          outcome = selectPermissionOption(msg.params?.options, "reject_once");
        }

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

    if (typeof msg.method === "string" && msg.method === "session/update") {
      this.opts.onUpdate?.(msg.params);
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child || this.exited) {
      throw new Error("ACP process is not running");
    }
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.opts.defaultTimeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      const timer =
        effectiveTimeout > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              // F02 Fix: Mark stop_requested on timeout so caller knows writer is NOT yet confirmed stopped
              if (method === "session/prompt") {
                this.state = "stop_requested";
                if (typeof params.sessionId === "string" && !this.exited) {
                  try {
                    this.cancel(params.sessionId);
                  } catch {
                    // ignore
                  }
                }
              }
              reject(new Error(`ACP ${method} timed out after ${effectiveTimeout}ms (state=${this.state})`));
            }, effectiveTimeout)
          : undefined;

      this.pending.set(id, { resolve, reject, method, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  async initialize(): Promise<any> {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: "personal-agent-phase0-spike",
        version: "0.2.0",
      },
    });
  }

  async authenticate(methodId = "oauth-personal"): Promise<any> {
    return this.request("authenticate", { methodId });
  }

  async newSession(cwd: string, extra: Record<string, unknown> = {}): Promise<any> {
    return this.request("session/new", {
      cwd,
      mcpServers: [],
      ...extra,
    });
  }

  async loadSession(sessionId: string, cwd: string): Promise<any> {
    return this.request("session/load", {
      sessionId,
      cwd,
      mcpServers: [],
    });
  }

  async setModel(sessionId: string, modelId: string): Promise<any> {
    return this.request("session/set_model", { sessionId, modelId });
  }

  async setMode(sessionId: string, modeId: string): Promise<any> {
    return this.request("session/set_mode", { sessionId, modeId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
    return this.request("session/set_config_option", { sessionId, configId, value });
  }

  async prompt(sessionId: string, text: string, timeoutMs = 120_000): Promise<any> {
    return this.request(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text }],
      },
      timeoutMs
    );
  }

  cancel(sessionId: string): void {
    this.state = "stop_requested";
    this.cancelSent = true;
    this.notify("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<any> {
    return this.request("session/close", { sessionId });
  }

  /**
   * F02 Fix: Two-phase confirmed stop.
   * Terminates the entire process group (`-pid`), escalates to SIGKILL if needed,
   * and actively verifies the entire process group is gone before transitioning to `stop_confirmed`.
   */
  async confirmStop(gracefulTimeoutMs = 2500, killWaitMs = 2500): Promise<StopEvidence> {
    this.stopLogWatcher();
    const pid = this.child?.pid;
    if (!this.child || !pid) {
      this.state = "stop_confirmed";
      const ev: StopEvidence = {
        confirmed: true,
        pid,
        cancelSent: this.cancelSent,
        method: "already_exited",
        exitCode: this.exitCode,
        exitSignal: this.exitSignal,
        confirmedAt: new Date().toISOString(),
      };
      this.lastStopEvidence = ev;
      return ev;
    }

    this.state = "stop_requested";
    let method: StopEvidence["method"] = "sigterm_group";

    if (!this.exited || isProcessGroupAlive(pid)) {
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      signalProcessGroup(pid, "SIGTERM");

      const deadline = Date.now() + gracefulTimeoutMs;
      while (Date.now() < deadline && (!this.exited || isProcessGroupAlive(pid))) {
        await new Promise((r) => setTimeout(r, 40));
      }

      if (!this.exited || isProcessGroupAlive(pid)) {
        method = "sigkill_group";
        signalProcessGroup(pid, "SIGKILL");
        const killDeadline = Date.now() + killWaitMs;
        while (Date.now() < killDeadline && (!this.exited || isProcessGroupAlive(pid))) {
          await new Promise((r) => setTimeout(r, 40));
        }
      }
    } else {
      method = "already_exited";
    }

    const stillAlive = isProcessGroupAlive(pid);
    const confirmed = this.exited && !stillAlive;
    if (confirmed) {
      this.state = "stop_confirmed";
    } else {
      method = "unconfirmed_alive";
    }

    const ev: StopEvidence = {
      confirmed,
      pid,
      cancelSent: this.cancelSent,
      method,
      exitCode: this.exitCode,
      exitSignal: this.exitSignal,
      confirmedAt: new Date().toISOString(),
    };
    this.lastStopEvidence = ev;
    return ev;
  }

  async stop(timeoutMs = 3000): Promise<StopEvidence> {
    return this.confirmStop(timeoutMs, 2000);
  }
}
