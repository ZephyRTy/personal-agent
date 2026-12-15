import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import type { ExecutorCapabilities } from "@personal-agent/shared";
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

export class CodexExecAdapter implements ExecutorAdapter {
  public readonly id = "codex-exec";
  public readonly displayName = "Codex CLI (ChatGPT 订阅)";
  public readonly defaultModel: string | null = null;
  public readonly capabilities: ExecutorCapabilities = {
    streaming: true,
    approvalGate: false, // Unlocked once upgraded to codex app-server duplex protocol in M2
    cooperativeCancel: false,
    sessionResume: false,
    worktreeWrite: true,
    structuredOutput: false,
    quotaQuery: false,
    verifiedLevel: "verified",
  };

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

  async startRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
    const env = buildOfficialCodexEnv();
    const sandbox = req.permLevel === "read_only" ? "read-only" : "workspace-write";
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
