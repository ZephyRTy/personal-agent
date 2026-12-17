import { promisify } from "node:util";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  parseAgyModelsOutput,
  type ExecutorCapabilities,
  type ModelCatalogEntry,
} from "@personal-agent/shared";
import { AcpTransport } from "./acp-transport.ts";
import type {
  ExecutorAdapter,
  ExecutorHealth,
  ExecutorRunHandle,
  ExecutorRunRequest,
  ExecutorRunResult,
} from "./types.ts";

export const AGY_HARNESS_CLI_DIR = "personal-agent-harness";

export function buildOfficialAgyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k === "GEMINI_API_KEY" || k === "GOOGLE_GEMINI_BASE_URL" || k === "GOOGLE_API_KEY") continue;
    clean[k] = v;
  }
  return clean;
}

export function ensureAgyHarnessProfile(cliDirName = AGY_HARNESS_CLI_DIR): void {
  const profileDir = join(homedir(), ".gemini", "antigravity-cli", cliDirName);
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(
    join(profileDir, "settings.json"),
    JSON.stringify({ toolPermission: "request-review", allowNonWorkspaceAccess: false }, null, 2)
  );
}

export class AgyAcpAdapter implements ExecutorAdapter {
  public readonly id = "agy-acp";
  public readonly displayName = "AGY (Google OAuth 订阅)";
  public readonly defaultModel = "gemini-4-neon-low";
  public readonly capabilities: ExecutorCapabilities = {
    streaming: true,
    approvalGate: true,
    cooperativeCancel: true,
    sessionResume: true,
    worktreeWrite: true,
    structuredOutput: false,
    quotaQuery: true,
    verifiedLevel: "verified",
  };

  async checkHealth(): Promise<ExecutorHealth> {
    const env = buildOfficialAgyEnv();
    const verRes = spawnSync("agy", ["--version"], { env, encoding: "utf8" });
    if (verRes.status !== 0) {
      return { executorId: this.id, available: false, error: verRes.stderr?.trim() || "agy binary not found" };
    }
    const version = (verRes.stdout || "").trim();

    const loginRes = spawnSync("agy", ["--settings", '{"modelProvider":""}', "login", "--status"], {
      env,
      encoding: "utf8",
    });
    const loginText = `${loginRes.stdout ?? ""}\n${loginRes.stderr ?? ""}`.trim();
    if (loginRes.status !== 0) {
      return { executorId: this.id, available: false, version, error: loginText };
    }

    const usageRes = spawnSync("agy", ["--settings", '{"modelProvider":""}', "usage"], {
      env,
      encoding: "utf8",
      timeout: 8000,
    });
    const quotaSummary = usageRes.status === 0 ? (usageRes.stdout || "").trim() : undefined;

    return {
      executorId: this.id,
      available: true,
      version,
      authSummary: loginText.split("\n")[0],
      quotaSummary,
    };
  }

  async fetchModels(): Promise<{ source: "official_live" | "fallback"; models: ModelCatalogEntry[] }> {
    const env = buildOfficialAgyEnv();
    const res = await promisify(execFile)("agy", ["--settings", '{"modelProvider":""}', "models"], {
      env,
      encoding: "utf8",
      timeout: 15_000,
    }).catch(() => null);
    if (!res) {
      return { source: "fallback", models: [] };
    }
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const models = parseAgyModelsOutput(combined);
    return models.length > 0 ? { source: "official_live", models } : { source: "fallback", models: [] };
  }

  async startRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
    ensureAgyHarnessProfile();
    const env = buildOfficialAgyEnv();
    let activeSessionId: string | undefined;
    let prompting = false;
    let rateLimited = false;
    let replyText = "";
    let markedAnswer = "";
    let beforeTool = "";
    const finalMarker = /^ *\[FINAL\] *\r?$/m;
    const flushProgress = () => {
      const marker = finalMarker.exec(replyText);
      if (marker) {
        markedAnswer = replyText.slice(marker.index + marker[0].length).trim();
        replyText = replyText.slice(0, marker.index);
      }
      if (replyText.trim()) {
        beforeTool = replyText.trim();
        req.onStream({channel: "progress", data: {text: beforeTool}});
      }
      replyText = "";
    };

    const useFullAuto = !req.directProposal && req.permLevel === "worktree_write" && req.approvalPolicy === "full_auto";
    const acpArgs = [
      "--settings",
      '{"modelProvider":""}',
      "acp",
      "--stdio",
      "--sandbox",
      "--cli_dir_name",
      AGY_HARNESS_CLI_DIR,
      "--log-file",
      req.logFilePath,
    ];
    if (useFullAuto) {
      acpArgs.push("--dangerously-skip-permissions");
    }

    const transport = new AcpTransport({
      onIdleChange: req.onIdleChange ?? (() => {}),
      command: "agy",
      args: acpArgs,
      cwd: req.cwd,
      env,
      logFile: req.logFilePath,
      onUpdate: (params) => {
        // session/load replays prior turns. Only the current prompt owns live output.
        if (!prompting || params.sessionId !== activeSessionId) return;
        const u = params.update;
        const kind = u?.sessionUpdate;
        if (kind === "agent_thought_chunk") {
          req.onStream({ channel: "thought", data: { text: (u.content as any)?.text ?? "" } });
        } else if (kind === "agent_message_chunk") {
          const text = String((u.content as any)?.text ?? "");
          replyText += text;
          req.onStream({ channel: "text", data: { text } });
        } else if (kind === "plan") {
          const entries = (u as any).entries ?? (u as any).steps ?? (u as any).plan;
          if (Array.isArray(entries) && entries.length > 0) {
            req.onStream({ channel: "plan", data: { steps: entries } });
          }
        } else if (kind === "tool_call") {
          flushProgress();
          const name = String((u as any).name ?? (u as any).title ?? "");
          const rawInput = ((u as any).rawInput ?? (u as any).args ?? {}) as Record<string, unknown>;
          if (/update_steps|update_plan|todo_write/i.test(name)) {
            const candidate = rawInput.steps ?? rawInput.plan ?? rawInput.todos;
            if (Array.isArray(candidate) && candidate.length > 0) {
              req.onStream({ channel: "plan", data: { steps: candidate } });
            }
          }
          req.onStream({ channel: "tool_call", data: u });
        } else if (kind === "tool_call_update") {
          req.onStream({ channel: "tool_update", data: u });
        }
      },
      onPermissionRequest: async (params, requestId) => {
        flushProgress();
        const tc = (params.toolCall ?? {}) as Record<string, unknown>;
        return req.onPermissionRequest({
          externalRequestId: requestId,
          toolName: String(tc.name ?? tc.kind ?? "tool"),
          toolSummary: String(tc.title ?? tc.name ?? "Tool permission requested"),
          toolArgs: (tc.args as Record<string, unknown>) ?? {},
          options: params.options ?? [],
        });
      },
      onDiagnostic: (diag) => {
        if (diag.kind === "rate_limited" || diag.kind === "quota_exhausted") {
          rateLimited = true;
        }
        req.onDiagnostic?.(diag);
        req.onStream({ channel: "diagnostic", data: { ...diag } });
      },
    });

    transport.start();
    req.onRuntimeInfo?.({ pid: transport.pid });

    const startedAt = Date.now();
    const done: Promise<ExecutorRunResult> = (async () => {
      try {
        const caps=await transport.initialize();
        if(req.images?.length && !caps?.agentCapabilities?.promptCapabilities?.image) throw Error("当前 AGY 不支持图片输入");
        await transport.authenticate("oauth-personal");

        if (req.resumeSessionId) {
          try {
            await transport.loadSession(req.resumeSessionId, req.cwd);
            activeSessionId = req.resumeSessionId;
          } catch (err) {
            // Never retry a prompt. Only recover a rejected session load before sending.
            if (!req.freshPrompt || transport.cancelSent || !/not found|unknown session|invalid session|expired|unsupported|method not supported|does not exist/i.test(String(err))) throw err;
          }
        }
        if (!activeSessionId) {
          const sess = await transport.newSession(req.cwd);
          activeSessionId = sess.sessionId;
        }
        req.onRuntimeInfo?.({ pid: transport.pid, externalSessionId: activeSessionId });

        const targetModel = req.modelId ?? this.defaultModel;
        if (targetModel && activeSessionId) {
          await transport.setModel(activeSessionId, targetModel);
        }
        if (activeSessionId) {
          const modeId = req.permLevel === "read_only" ? "plan" : useFullAuto ? "auto" : "default";
          if (req.directProposal) await transport.setMode(activeSessionId, "plan");
        else await transport.setMode(activeSessionId, modeId).catch(() => undefined);
        }

        if (transport.cancelSent || (req.canSend && !req.canSend())) throw Error("任务已停止或授权已变化");
        const turnPrompt = req.resumeSessionId && activeSessionId !== req.resumeSessionId
          ? req.freshPrompt ?? req.prompt : req.prompt;
        prompting = true;
        const prompt = req.permLevel === "read_only" && !req.directProposal
          ? "你是本轮已派发的只读执行者，请自行回答，不要再派发子代理。\n" + turnPrompt + "\n请在最后一条消息用单独一行 [FINAL] 标记最终答复，直接回答原问题并附证据和限制。报告正文请在回复内交付，勿只给私有路径。"
          : turnPrompt;
        const promptRes = await transport.prompt(activeSessionId!, prompt, req.timeoutMs ?? 180_000,req.images);
        const upstreamReason = String(promptRes?.stopReason ?? "unknown");
        const stopReason = transport.cancelSent ? "cancelled" : rateLimited ? "rate_limited"
          : upstreamReason === "end_turn" ? "completed" : "failed";
        const marker = finalMarker.exec(replyText);
        if (marker) {
          const answer = replyText.slice(marker.index + marker[0].length);
          replyText = replyText.slice(0, marker.index);
          flushProgress();
          replyText = answer;
        } else if (markedAnswer && !replyText.trim() && stopReason === "completed") {
          replyText = markedAnswer;
        }
        return {
          stopReason, upstreamReason,
          reviewCandidate: stopReason === "completed" && !replyText.trim() ? beforeTool : undefined,
          errorMessage: stopReason === "failed" ? "AGY 未正常完成，停止原因为 " + upstreamReason : undefined,
          summary: replyText.trim(),
          usage: promptRes?.usage
            ? { ...promptRes.usage, durationMs: Date.now() - startedAt }
            : { durationMs: Date.now() - startedAt },
        };
      } catch (err: any) {
        return {
          stopReason: transport.cancelSent ? "cancelled" : rateLimited ? "rate_limited" : "failed",
          summary: replyText.trim(),
          errorMessage: err?.message ?? String(err),
          usage: { durationMs: Date.now() - startedAt },
        };
      } finally {
        prompting = false;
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
            // fallback handled by confirmStop
          }
        }
      },
      confirmStop: () => transport.confirmStop(),
    };
  }
}
