import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, readFileSync, statSync } from "node:fs";

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface PermissionRequestParams {
  sessionId: string;
  toolCall?: Record<string, unknown>;
  options: PermissionOption[];
  [key: string]: unknown;
}

export type PermissionHandler = (
  params: PermissionRequestParams
) => Promise<{ outcome: "selected"; optionId: string } | { outcome: "cancelled" }>;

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

export interface AcpClientOptions {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** When true (default for `agy`), strips custom Gemini API env vars and uses an isolated CLI profile (`--cli_dir_name`) so global custom API / always-proceed settings never hijack official OAuth or safety gates. */
  useOfficialSubscription?: boolean;
  /** Isolated subdirectory under `~/.gemini/antigravity-cli/` for Harness-managed settings.json */
  cliDirName?: string;
  /** Session-only settings.json override passed via `--settings` (never saved globally). */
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

export class AcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private opts: AcpClientOptions;
  private logPollTimer: NodeJS.Timeout | null = null;
  private logReadOffset = 0;
  public exited = false;
  public exitCode: number | null = null;
  public exitSignal: NodeJS.Signals | null = null;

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

    this.child = spawn(command, args, {
      cwd: this.opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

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
        // ignore transient file read errors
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
        if (this.opts.onPermissionRequest) {
          try {
            const outcome = await this.opts.onPermissionRequest(msg.params);
            this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
          } catch (err) {
            this.sendRaw({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: String(err) },
            });
          }
        } else {
          const rejectOpt = (msg.params?.options ?? []).find((o: PermissionOption) =>
            o.kind.startsWith("reject")
          );
          const outcome = rejectOpt
            ? { outcome: "selected", optionId: rejectOpt.optionId }
            : { outcome: "cancelled" };
          this.sendRaw({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
        }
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
              reject(new Error(`ACP ${method} timed out after ${effectiveTimeout}ms`));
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
        version: "0.1.0",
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
    this.notify("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<any> {
    return this.request("session/close", { sessionId });
  }

  async stop(timeoutMs = 3000): Promise<void> {
    this.stopLogWatcher();
    if (!this.child || this.exited) return;
    const child = this.child;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.exited) {
          child.kill("SIGKILL");
        }
        resolve();
      }, timeoutMs);

      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });

      child.stdin.end();
      child.kill("SIGTERM");
    });
  }
}
