import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { isProcessGroupAlive, signalProcessGroup, type StopEvidence } from "./acp-client.ts";

export interface CodexEvent {
  type?: string;
  [key: string]: unknown;
}

export interface CodexExecOptions {
  cwd: string;
  prompt: string;
  model?: string;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  /** Strip OPENAI_API_KEY / OPENAI_BASE_URL so Codex uses official ChatGPT subscription. Default true. */
  useChatGptSubscription?: boolean;
  timeoutMs?: number;
  onEvent?: (event: CodexEvent) => void;
  onStderr?: (text: string) => void;
}

export interface CodexExecResult {
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  events: CodexEvent[];
  lastMessage: string;
  stopEvidence: StopEvidence;
}

export function buildOfficialCodexEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k === "OPENAI_API_KEY" || k === "OPENAI_BASE_URL" || k === "OPENAI_ORG_ID") continue;
    clean[k] = v;
  }
  return clean;
}

/**
 * Minimal Phase 0 adapter for `codex exec --json` using official ChatGPT subscription,
 * with F02 process-group isolation and confirmed stop semantics.
 */
export class CodexExecClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  public exited = false;
  public exitCode: number | null = null;
  public exitSignal: NodeJS.Signals | null = null;
  public cancelRequested = false;

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async run(opts: CodexExecOptions): Promise<CodexExecResult> {
    const useSub = opts.useChatGptSubscription ?? true;
    const args = [
      "exec",
      "--json",
      "--ignore-user-config",
      "-C",
      opts.cwd,
      "-s",
      opts.sandbox ?? "workspace-write",
    ];
    if (opts.model) {
      args.push("-m", opts.model);
    }
    args.push(opts.prompt);

    const env = useSub ? buildOfficialCodexEnv() : process.env;
    const events: CodexEvent[] = [];
    let lastMessage = "";

    this.child = spawn("codex", args, {
      cwd: opts.cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.exited = false;
    this.cancelRequested = false;

    const rl = createInterface({ input: this.child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const ev = JSON.parse(trimmed) as CodexEvent;
        events.push(ev);
        opts.onEvent?.(ev);

        // Extract final assistant text across Codex JSONL event formats
        if (ev.type === "item.completed" && (ev.item as any)?.type === "agent_message") {
          const text = (ev.item as any)?.text;
          if (typeof text === "string") lastMessage = text;
        } else if (typeof (ev as any).message === "string") {
          lastMessage = (ev as any).message;
        }
      } catch {
        opts.onStderr?.(`[codex non-json] ${trimmed}\n`);
      }
    });

    this.child.stderr.on("data", (chunk) => {
      opts.onStderr?.(chunk.toString());
    });

    const timeoutMs = opts.timeoutMs ?? 120_000;
    const timedOut = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.cancelRequested = true;
        resolve(true);
      }, timeoutMs);

      this.child!.once("exit", (code, signal) => {
        clearTimeout(timer);
        this.exited = true;
        this.exitCode = code;
        this.exitSignal = signal;
        resolve(false);
      });
    });

    const stopEvidence = await this.confirmStop();
    if (timedOut) {
      throw new Error(`Codex exec timed out after ${timeoutMs}ms (stopConfirmed=${stopEvidence.confirmed})`);
    }

    return {
      exitCode: this.exitCode,
      exitSignal: this.exitSignal,
      events,
      lastMessage,
      stopEvidence,
    };
  }

  async confirmStop(gracefulMs = 2000, killWaitMs = 2000): Promise<StopEvidence> {
    const pid = this.child?.pid;
    if (!this.child || !pid) {
      return {
        confirmed: true,
        pid,
        cancelSent: this.cancelRequested,
        method: "already_exited",
        exitCode: this.exitCode,
        exitSignal: this.exitSignal,
        confirmedAt: new Date().toISOString(),
      };
    }

    let method: StopEvidence["method"] = "already_exited";
    if (!this.exited || isProcessGroupAlive(pid)) {
      method = "sigterm_group";
      signalProcessGroup(pid, "SIGTERM");
      const deadline = Date.now() + gracefulMs;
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
    }

    const stillAlive = isProcessGroupAlive(pid);
    const confirmed = this.exited && !stillAlive;
    return {
      confirmed,
      pid,
      cancelSent: this.cancelRequested,
      method: confirmed ? method : "unconfirmed_alive",
      exitCode: this.exitCode,
      exitSignal: this.exitSignal,
      confirmedAt: new Date().toISOString(),
    };
  }
}
