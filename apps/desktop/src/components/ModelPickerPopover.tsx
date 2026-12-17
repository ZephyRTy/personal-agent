import { resolveModelEffort } from "@personal-agent/shared";
import { useEffect, useRef, useState } from "react";
import type { ExecutorConfig, ExecutorModelCatalog, ModelCatalogEntry } from "@personal-agent/shared";
import { ChevronDown, RefreshCw, Settings, Sparkles } from "lucide-react";
import { friendlyEffortLabel, friendlyExecutorName } from "../lib/labels.ts";

export type BrainProviderPref = "auto" | "agy" | "direct-llm";

interface ModelPickerPopoverProps {
  executors: ExecutorConfig[];
  allowAuto?: boolean;
  executorId: string;
  modelId: string;
  reasoningEffort: string;
  onChange: (next: { executorId: string; modelId: string; reasoningEffort: string }) => void;
  onRefreshModels: (executorId: string) => Promise<void>;
  brainProvider?: BrainProviderPref;
  brainModelLabel?: string;
  onChangeBrainProvider?: (next: BrainProviderPref) => Promise<void>;
  onOpenSettings?: () => void;
}

function getCatalogModels(ex: ExecutorConfig | undefined): ModelCatalogEntry[] {
  const catalog = ex?.config?.modelCatalog as ExecutorModelCatalog | undefined;
  return Array.isArray(catalog?.models) ? catalog.models : [];
}

function findMatchingModel(models: ModelCatalogEntry[], modelId: string): ModelCatalogEntry | null {
  if (!modelId) return models.find((m) => m.isDefault) ?? models[0] ?? null;
  return (
    models.find((m) => m.id === modelId) ??
    models.find((m) => m.efforts.some((e) => e.wireModelId === modelId)) ??
    null
  );
}

export function ModelPickerPopover({
  executors,
  allowAuto = false,
  executorId,
  modelId,
  reasoningEffort,
  onChange,
  onRefreshModels,
  brainProvider,
  brainModelLabel,
  onChangeBrainProvider,
  onOpenSettings,
}: ModelPickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [savingBrain, setSavingBrain] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const enabledExecutors = executors.filter((ex) => ex.enabled);
  const activeExec = enabledExecutors.find((ex) => ex.executorId === executorId);
  const catalog = activeExec?.config?.modelCatalog as ExecutorModelCatalog | undefined;
  const models = getCatalogModels(activeExec);
  const effectiveModelId = modelId || activeExec?.defaultModel || "";
  const activeModel = findMatchingModel(models, effectiveModelId);
  const efforts = activeModel?.efforts ?? [];
  const configured = activeExec?.config?.defaultEffort;
  const explicit = reasoningEffort || (!modelId && typeof configured === "string" ? configured : "");
  const activeEff = resolveModelEffort(activeModel, effectiveModelId, explicit)?.id ?? explicit;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if(e.key==="Escape" && !e.isComposing && e.keyCode!==229) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const handleRefresh = async (targetExecId: string) => {
    setRefreshing(true);
    try {
      await onRefreshModels(targetExecId);
    } finally {
      setRefreshing(false);
    }
  };

  // Compact trigger label
  const triggerLabel = !executorId
    ? "自动分流"
    : [
        friendlyExecutorName(executorId),
        activeModel?.displayName ?? (modelId || ""),
        activeEff ? friendlyEffortLabel(activeEff).split(" ")[0] : "",
      ]
        .filter(Boolean)
        .join(" · ");

  return (
    <div className="model-picker-wrap" ref={wrapRef}>
      <button
        type="button"
        className="agent-select model-picker-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title="选择模型族、具体模型与思考强度"
      >
        {!executorId && <Sparkles size={12} aria-hidden="true" />}
        <span className="model-picker-label">{triggerLabel}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open && (
        <div className="model-picker-popover" role="dialog" aria-label="选择模型与思考强度">
          <div className="model-picker-section">
            <div className="model-picker-head">
              <span>{allowAuto ? "子任务派发模型" : "助理 / 模型族"}</span>
              {activeExec && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ minBlockSize: 22, padding: "1px 6px", fontSize: "11.5px" }}
                  disabled={refreshing}
                  onClick={() => void handleRefresh(activeExec.executorId)}
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  <span>{refreshing ? "拉取中…" : "刷新模型"}</span>
                </button>
              )}
            </div>
            <div className="model-picker-chips">
              {allowAuto && (
                <button
                  type="button"
                  className={`chip-toggle ${!executorId ? "active" : ""}`}
                  onClick={() => onChange({ executorId: "", modelId: "", reasoningEffort: "" })}
                >
                  自动分流
                </button>
              )}
              {enabledExecutors.map((ex) => {
                const isCooling = Boolean(ex.cooldownUntil && Date.parse(ex.cooldownUntil) > Date.now());
                const selected = executorId === ex.executorId;
                return (
                  <button
                    key={ex.executorId}
                    type="button"
                    className={`chip-toggle ${selected ? "active" : ""}`}
                    onClick={() => {
                      const nextModels = getCatalogModels(ex);
                      const def = findMatchingModel(nextModels, ex.defaultModel ?? "");
                      const saved = ex.config?.defaultEffort;
                      const explicit = typeof saved === "string" ? saved : "";
                      const defEffort = resolveModelEffort(def, ex.defaultModel, explicit)?.id ?? explicit;
                      onChange({
                        executorId: ex.executorId,
                        modelId: def?.id ?? ex.defaultModel ?? "",
                        reasoningEffort: defEffort,
                      });
                    }}
                  >
                    <span>{friendlyExecutorName(ex.executorId)}</span>
                    {isCooling && <span style={{ color: "var(--rose)", fontSize: "10.5px" }}>限流</span>}
                  </button>
                );
              })}
            </div>
          </div>

          {!executorId && allowAuto ? (
            <div style={{ fontSize: "12px", color: "var(--ink-muted)", lineHeight: 1.55 }}>
              按任务类型自动分流：后端排障/测试/审计 → Codex，全仓/前端/常规 → AGY（可在设置页管理默认模型）。
            </div>
          ) : (
            <>
              <div className="model-picker-section">
                <div className="model-picker-head">
                  <span>族内模型</span>
                  <span style={{ fontSize: "11px", color: "var(--ink-muted)" }}>
                    {models.length > 0 ? `${catalog?.source === "fallback" ? "本地兜底" : catalog?.failure ? "接口缓存" : "在线同步"} ${models.length} 项` : "未拉取模型目录"}
                  </span>
                </div>
                {catalog?.failure && <small role="status">刷新失败，{catalog.failure}</small>}
                {executorId === "direct-llm" && effectiveModelId && models.length > 0 && !activeModel &&
                  <small role="alert">{effectiveModelId} 不在当前目录中，请核对模型选择。</small>}
                {models.length === 0 ? (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                      点击右上角「刷新模型」动态获取可用列表
                    </span>
                  </div>
                ) : (
                  <div className="model-picker-list">
                    {models.map((m) => {
                      const selected = activeModel?.id === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className={`model-picker-item ${selected ? "active" : ""}`}
                          onClick={() => {
                            const nextEffort = resolveModelEffort(m, m.id, selected ? activeEff : reasoningEffort)?.id ?? "";
                            onChange({
                              executorId,
                              modelId: m.id,
                              reasoningEffort: nextEffort,
                            });
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, minInlineSize: 0 }}>
                            <span style={{ fontWeight: selected ? 600 : 500 }}>{m.displayName}</span>
                            {m.isDefault && <span className="pill">默认</span>}
                          </div>
                          {m.efforts.length > 0 && (
                            <span style={{ fontSize: "11px", color: "var(--ink-muted)", flexShrink: 0 }}>
                              {m.efforts.length} 档思考
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {efforts.length > 0 && (
                <div className="model-picker-section">
                  <div className="model-picker-head">
                    <span>思考强度</span>
                  </div>
                  <div className="model-picker-chips">
                    {efforts.map((eff) => {
                      const selected = activeEff.toLowerCase() === eff.id.toLowerCase();
                      return (
                        <button
                          key={eff.id}
                          type="button"
                          className={`chip-toggle ${selected ? "active" : ""}`}
                          title={eff.description}
                          onClick={() =>
                            onChange({
                              executorId,
                              modelId: activeModel?.id ?? modelId,
                              reasoningEffort: eff.id,
                            })
                          }
                        >
                          {eff.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}

          {allowAuto && brainProvider && onChangeBrainProvider && (
            <div className="model-picker-brain-bar">
              <div className="model-picker-head">
                <span>主脑对话模型</span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  {brainModelLabel && (
                    <span className="model-picker-brain-label">{brainModelLabel}</span>
                  )}
                  {onOpenSettings && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ minBlockSize: 20, padding: "1px 5px", fontSize: "11px" }}
                      title="打开设置配置主脑 API 与模型"
                      onClick={() => {
                        setOpen(false);
                        onOpenSettings();
                      }}
                    >
                      <Settings size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
              <div className="model-picker-chips">
                {(
                  [
                    { id: "auto", label: "自动" },
                    { id: "agy", label: "AGY 订阅" },
                    { id: "direct-llm", label: "DeepSeek" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={savingBrain}
                    className={`chip-toggle ${brainProvider === opt.id ? "active" : ""}`}
                    onClick={async () => {
                      if (opt.id === brainProvider) return;
                      setSavingBrain(true);
                      try {
                        await onChangeBrainProvider(opt.id);
                      } finally {
                        setSavingBrain(false);
                      }
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
