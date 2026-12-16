import { spawnSync } from "node:child_process";
import type { ExecutorCapabilities } from "@personal-agent/shared";
import { AcpTransport } from "./acp-transport.ts";
import type {
  ExecutorAdapter,
  ExecutorHealth,
  ExecutorRunHandle,
  ExecutorRunRequest,
  ExecutorRunResult,
} from "./types.ts";

/**
 * OpenCode ACP Adapter (for running DeepSeek / custom OpenAI-compatible models as a full coding agent).
 * Reuses the exact same hardened AcpTransport as AGY.
 * Honestly marked `unverified` in capabilities until locally verified in M2.
 */
export class OpenCodeAcpAdapter implements ExecutorAdapter {
  public readonly id = "opencode-acp";
  public readonly displayName = "OpenCode ACP (DeepSeek / 多模型编码)";
  public readonly defaultModel = "deepseek/deepseek-chat";
  public readonly capabilities: ExecutorCapabilities = {
    streaming: true,
    approvalGate: true,
    cooperativeCancel: true,
    sessionResume: false,
    worktreeWrite: true,
    structuredOutput: false,
    quotaQuery: false,
    verifiedLevel: "unverified",
  };

  async checkHealth(): Promise<ExecutorHealth> {
    const verRes = spawnSync("opencode", ["--version"], { encoding: "utf8" });
    if (verRes.status !== 0) {
      return {
        executorId: this.id,
        available: false,
        error: "opencode CLI not installed (install opencode to run DeepSeek coding tasks via ACP)",
      };
    }
    return {
      executorId: this.id,
      available: true,
      version: (verRes.stdout || "").trim(),
      authSummary: process.env.DEEPSEEK_API_KEY ? "DEEPSEEK_API_KEY detected" : "Configure provider API key in opencode",
    };
  }

  async startRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
    let activeSessionId: string | undefined;
    let replyText = "";

    const transport = new AcpTransport({
      onIdleChange: req.onIdleChange ?? (() => {}),
      command: "opencode",
      args: ["acp"],
      cwd: req.cwd,
      onUpdate: (params) => {
        const u = params.update;
        const kind = u?.sessionUpdate;
        if (kind === "agent_message_chunk") {
          const text = String((u.content as any)?.text ?? "");
          replyText += text;
          req.onStream({ channel: "text", data: { text } });
        } else if (kind === "agent_thought_chunk") {
          req.onStream({ channel: "thought", data: { text: (u.content as any)?.text ?? "" } });
        } else if (kind === "tool_call") {
          req.onStream({ channel: "tool_call", data: u });
        }
      },
      onPermissionRequest: async (params, requestId) => {
        const tc = (params.toolCall ?? {}) as Record<string, unknown>;
        return req.onPermissionRequest({
          externalRequestId: requestId,
          toolName: String(tc.name ?? tc.kind ?? "tool"),
          toolSummary: String(tc.title ?? tc.name ?? "Tool permission requested"),
          toolArgs: (tc.args as Record<string, unknown>) ?? {},
          options: params.options ?? [],
        });
      },
    });

    transport.start();
    req.onRuntimeInfo?.({ pid: transport.pid });
    const startedAt = Date.now();

    const done: Promise<ExecutorRunResult> = (async () => {
      try {
        await transport.initialize();
        const sess = await transport.newSession(req.cwd);
        activeSessionId = sess.sessionId;
        req.onRuntimeInfo?.({ pid: transport.pid, externalSessionId: activeSessionId });
        if (req.modelId && activeSessionId) {
          await transport.setModel(activeSessionId, req.modelId).catch(() => undefined);
        }
        const promptRes = await transport.prompt(activeSessionId!, req.prompt, req.timeoutMs ?? 180_000);
        return {
          stopReason: promptRes?.stopReason === "cancelled" ? "cancelled" : "completed",
          summary: replyText.trim(),
          usage: { durationMs: Date.now() - startedAt },
        };
      } catch (err: any) {
        return {
          stopReason: transport.cancelSent ? "cancelled" : "failed",
          summary: replyText.trim(),
          errorMessage: err?.message ?? String(err),
          usage: { durationMs: Date.now() - startedAt },
        };
      }
    })();

    return {
      pid: transport.pid,
      done: done.finally(() => req.onIdleChange?.()),
      requestCancel: () => {
        if (activeSessionId && !transport.exited) {
          try {
            transport.cancel(activeSessionId);
          } catch {
            // ignore
          }
        }
      },
      confirmStop: () => transport.confirmStop(),
    };
  }
}
