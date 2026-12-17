import {beginCall,openUsage} from "../runtime/cost.ts";
import { DEFAULT_DEEPSEEK_MODEL, type ExecutorCapabilities, type ModelCatalogEntry } from "@personal-agent/shared";
import type {
  ExecutorAdapter,
  ExecutorHealth,
  ExecutorRunHandle,
  ExecutorRunRequest,
  ExecutorRunResult,
} from "./types.ts";

export interface DirectLlmConfig {
  id?: string;
  displayName?: string;
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
}

/**
 * Built-in OpenAI-compatible Direct Model Adapter (e.g. DeepSeek, Qwen, Kimi, Ollama).
 * Zero CLI cold-start latency: powers Command Router, disambiguation, quick Q&A, and read-only reviews.
 */
export class DirectLlmAdapter implements ExecutorAdapter {
  public readonly id: string;
  public readonly displayName: string;
  public defaultModel: string;
  public baseUrl: string;
  private apiKey?: string;

  public readonly capabilities: ExecutorCapabilities = {
    streaming: true,
    approvalGate: false,
    cooperativeCancel: true,
    sessionResume: false,
    worktreeWrite: false,
    structuredOutput: true,
    quotaQuery: false,
    verifiedLevel: "verified",
  };

  constructor(cfg: DirectLlmConfig = {}) {
    this.id = cfg.id ?? "direct-llm";
    this.displayName = cfg.displayName ?? "DeepSeek / OpenAI-Compatible (内置直连)";
    this.baseUrl = (cfg.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1").replace(/\/$/, "");
    this.apiKey = cfg.apiKey ?? process.env.DEEPSEEK_API_KEY;
    this.defaultModel = cfg.defaultModel ?? process.env.DEEPSEEK_MODEL ?? DEFAULT_DEEPSEEK_MODEL;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.length > 0);
  }

  updateConfig(patch: { apiKey?: string; baseUrl?: string; defaultModel?: string }): void {
    if (patch.apiKey !== undefined) {
      const cleaned = patch.apiKey.trim();
      this.apiKey = cleaned || process.env.DEEPSEEK_API_KEY;
    }
    if (patch.baseUrl !== undefined && patch.baseUrl.trim()) {
      this.baseUrl = patch.baseUrl.trim().replace(/\/$/, "");
    }
    if (patch.defaultModel !== undefined && patch.defaultModel.trim()) {
      this.defaultModel = patch.defaultModel.trim();
    }
  }

  async checkHealth(): Promise<ExecutorHealth> {
    if (!this.isConfigured()) {
      return {
        executorId: this.id,
        available: false,
        error: "Missing DEEPSEEK_API_KEY (configure in settings or environment)",
      };
    }
    return {
      executorId: this.id,
      available: true,
      authSummary: `API configured (${this.baseUrl}, model=${this.defaultModel})`,
    };
  }

  async fetchModels(): Promise<{ source: "official_live" | "fallback"; failure?: string; models: ModelCatalogEntry[] }> {
    const entries = (ids: string[]): ModelCatalogEntry[] => ids.map((id) => ({
      id,
      displayName: id,
      efforts: [],
      wireModelId: id,
      isDefault: id === this.defaultModel,
    }));
    const official = /^https:\/\/api\.deepseek\.com(?:\/v1)?$/i.test(this.baseUrl);
    const fallbackModels = entries(official ? [DEFAULT_DEEPSEEK_MODEL, "deepseek-v4-pro"] : [this.defaultModel]);
    if (!this.isConfigured()) {
      return { source: "fallback", failure: "未配置 API Key", models: fallbackModels };
    }
    try {
      const res = await fetch(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return { source: "fallback", failure: "HTTP " + res.status, models: fallbackModels };
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const ids = Array.isArray(json?.data)
        ? json.data.map((m) => String(m?.id ?? "").trim()).filter(Boolean)
        : [];
      if (ids.length === 0) return { source: "fallback", failure: "接口未返回有效模型", models: fallbackModels };
      return {
        source: "official_live",
        models: entries(ids),
      };
    } catch (e) {
      const failure = e instanceof Error && e.name === "TimeoutError" ? "请求超时" :
        e instanceof SyntaxError ? "响应格式错误" : "请求失败";
      return { source: "fallback", failure, models: fallbackModels };
    }
  }

  async completeJson<T = Record<string, unknown>>(systemPrompt: string, userPrompt: string, model?: string, signal?: AbortSignal): Promise<T | null> {
    if (!this.isConfigured()) return null;
    const record=beginCall(model??this.defaultModel??"direct-llm");
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST", signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: model ?? this.defaultModel,
        response_format: { type: "json_object" },
        temperature: 0,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    record(openUsage(data.usage));
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== "string") return null;
    return JSON.parse(text) as T;
  }

  async startRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle> {
    const controller = new AbortController();
    let cancelSent = false;
    const startedAt = Date.now();

    const done: Promise<ExecutorRunResult> = (async () => {
      if (!this.isConfigured()) {
        return {
          stopReason: "failed",
          summary: "",
          errorMessage: "Direct LLM API key is not configured",
          usage: { durationMs: 0 },
        };
      }

      try {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: req.modelId ?? this.defaultModel,
            stream: false,
            messages: [{ role: "user", content: req.prompt }],
          }),
        });

        if (res.status === 429) {
          return {
            stopReason: "rate_limited",
            summary: "",
            errorMessage: "Direct LLM rate limited (HTTP 429)",
            usage: { durationMs: Date.now() - startedAt },
          };
        }
        if (!res.ok) {
          const errText = await res.text();
          return {
            stopReason: "failed",
            summary: "",
            errorMessage: `Direct LLM HTTP ${res.status}: ${errText.slice(0, 300)}`,
            usage: { durationMs: Date.now() - startedAt },
          };
        }

        const data = (await res.json()) as any;
        const text = String(data?.choices?.[0]?.message?.content ?? "");
        if (text) {
          req.onStream({ channel: "text", data: { text } });
        }

        return {
          stopReason: "completed",
          summary: text.trim(),
          usage: {
            ...openUsage(data.usage),
            durationMs: Date.now() - startedAt,
          },
        };
      } catch (err: any) {
        if (cancelSent || err?.name === "AbortError") {
          return {
            stopReason: "cancelled",
            summary: "",
            usage: { durationMs: Date.now() - startedAt },
          };
        }
        return {
          stopReason: "failed",
          summary: "",
          errorMessage: err?.message ?? String(err),
          usage: { durationMs: Date.now() - startedAt },
        };
      }
    })();

    return {
      done,
      requestCancel: () => {
        cancelSent = true;
        controller.abort();
      },
      confirmStop: async () => {
        controller.abort();
        await done.catch(() => undefined);
        return {
          confirmed: true,
          cancelSent,
          method: "already_exited",
          exitCode: 0,
          exitSignal: null,
          confirmedAt: new Date().toISOString(),
        };
      },
    };
  }
}
