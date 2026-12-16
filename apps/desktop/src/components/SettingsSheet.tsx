import { useState } from "react";
import { DEFAULT_DEEPSEEK_MODEL, resolveModelEffort } from "@personal-agent/shared";
import type { ApprovalPolicy, ExecutorConfig, ExecutorModelCatalog, Project } from "@personal-agent/shared";
import { FolderOpen, FolderPlus, RefreshCw, Trash2 } from "lucide-react";
import type { HarnessApiClient } from "../lib/client.ts";
import { APPROVAL_POLICY_OPTIONS, friendlyExecutorName } from "../lib/labels.ts";

export type ThemePreference = "light" | "dark" | "system";

interface SettingsSheetProps {
  client: HarnessApiClient;
  projects: Project[];
  activeProjectId: string | null;
  executors: ExecutorConfig[];
  theme: ThemePreference;
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onChangeTheme: (t: ThemePreference) => void;
  onChangeDefaultIde: (ide: "cursor" | "vscode" | "antigravity" | "zed" | "finder") => void;
  onAddProjectFolder: () => Promise<void>;
  onSelectProject: (projectId: string) => void;
  onDeleteProject: (projectId: string) => Promise<void>;
  onChanged: () => Promise<void>;
}

export function SettingsSheet({
  client,
  projects,
  activeProjectId,
  executors,
  theme,
  defaultIde,
  onChangeTheme,
  onChangeDefaultIde,
  onAddProjectFolder,
  onSelectProject,
  onDeleteProject,
  onChanged,
}: SettingsSheetProps) {
  const [healthMap, setHealthMap] = useState<Record<string, any>>({});
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [refreshingModelsId, setRefreshingModelsId] = useState<string | null>(null);
  const [modelNoticeMap, setModelNoticeMap] = useState<Record<string, string>>({});
  const [projectError, setProjectError] = useState<string | null>(null);

  const directExec = executors.find((e) => e.executorId === "direct-llm");
  const savedBrainPref =
    (directExec?.config?.assistantBrainProvider as "auto" | "agy" | "direct-llm" | undefined) ?? "auto";
  const [brainPref, setBrainPref] = useState<"auto" | "agy" | "direct-llm">(savedBrainPref);
  const [apiKey, setApiKey] = useState<string>(
    typeof directExec?.config?.apiKey === "string" ? directExec.config.apiKey : ""
  );
  const [baseUrl, setBaseUrl] = useState<string>(
    typeof directExec?.config?.baseUrl === "string" ? directExec.config.baseUrl : "https://api.deepseek.com/v1"
  );
  const [directModel, setDirectModel] = useState<string>(directExec?.defaultModel ?? DEFAULT_DEEPSEEK_MODEL);
  const [savingBrain, setSavingBrain] = useState(false);
  const [brainSavedMsg, setBrainSavedMsg] = useState<string | null>(null);

  const handleSaveBrainConfig = async () => {
    setSavingBrain(true);
    setBrainSavedMsg(null);
    try {
      await client.updateExecutor("direct-llm", {
        defaultModel: directModel.trim() || DEFAULT_DEEPSEEK_MODEL,
        config: {
          assistantBrainProvider: brainPref,
          apiKey: apiKey.trim(),
          baseUrl: baseUrl.trim() || "https://api.deepseek.com/v1",
        },
      });
      const refreshed = await client.refreshExecutorModels("direct-llm").catch(() => null);
      await onChanged();
      setBrainSavedMsg(refreshed?.catalog.source === "official_live" && !refreshed.catalog.failure
        ? "已保存并刷新模型列表"
        : "已保存，未能获取实时模型列表，请检查 API Key 和接口地址");
    } catch (err: any) {
      setBrainSavedMsg(`保存失败：${err?.message ?? String(err)}`);
    } finally {
      setSavingBrain(false);
    }
  };

  const checkHealth = async (id: string) => {
    setCheckingId(id);
    try {
      const res = await client.checkExecutorHealth(id);
      setHealthMap((prev) => ({ ...prev, [id]: res.health }));
    } catch (err: any) {
      setHealthMap((prev) => ({ ...prev, [id]: { available: false, error: err?.message ?? String(err) } }));
    } finally {
      setCheckingId(null);
    }
  };

  const refreshModels = async (id: string) => {
    setRefreshingModelsId(id);
    setModelNoticeMap((prev) => ({ ...prev, [id]: "" }));
    try {
      const res = await client.refreshExecutorModels(id);
      await onChanged();
      setModelNoticeMap((prev) => ({
        ...prev,
        [id]:
          res.catalog.failure ? "刷新失败，" + res.catalog.failure : res.catalog.source === "official_live"
            ? `已从接口同步 ${res.catalog.models.length} 个模型`
            : "未能获取实时列表，当前显示本地兜底配置",
      }));
    } catch (err: any) {
      setModelNoticeMap((prev) => ({ ...prev, [id]: `刷新失败：${err?.message ?? String(err)}` }));
    } finally {
      setRefreshingModelsId(null);
    }
  };

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-scroll">
        <div className="reading-column">
          <header className="doc-header">
            <h1 className="doc-title">设置</h1>
            <div className="doc-meta-line">
              <span>管理本地项目目录、外观偏好与 AI 助理连接</span>
            </div>
          </header>

          {/* Local Projects Management (folded cleanly into Settings) */}
          <section className="clean-section">
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px 16px", flexWrap: "wrap" }}>
              <div style={{ flex: "1 1 260px", minInlineSize: 0 }}>
                <div style={{ fontWeight: 600, fontSize: "14px" }}>已添加的本地项目</div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)", marginBlockStart: 2 }}>
                  Git 项目默认隔离开发，可授权直接写入当前目录；非 Git 目录直接写入且串行互斥。审批方式采用「项目默认 + 单任务覆盖」两级控制。
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flexShrink: 0, whiteSpace: "nowrap" }}
                onClick={async () => {
                  setProjectError(null);
                  try {
                    await onAddProjectFolder();
                  } catch (err: any) {
                    setProjectError(err?.message ?? String(err));
                  }
                }}
              >
                <FolderPlus size={14} aria-hidden="true" />
                <span>添加目录</span>
              </button>
            </div>

            {projectError && (
              <div className="delivery-bar rose" role="alert">
                <span style={{ fontSize: "13px" }}>{projectError}</span>
              </div>
            )}

            {projects.length === 0 ? (
              <div style={{ fontSize: "13px", color: "var(--ink-muted)", paddingBlock: 6 }}>
                还没有添加本地目录，点击右上角「添加目录」选择一个代码仓库即可开始。
              </div>
            ) : (
              projects.map((p) => {
                const isCurrent = p.id === activeProjectId;
                return (
                  <div
                    key={p.id}
                    className="clean-row"
                    style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: "10px 14px",
                        flexWrap: "wrap",
                        inlineSize: "100%",
                      }}
                    >
                      <div style={{ flex: "1 1 280px", minInlineSize: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span style={{ fontWeight: 600, fontSize: "14px", overflowWrap: "anywhere" }}>{p.name}</span>
                          {isCurrent && (
                            <span className="pill sage" style={{ whiteSpace: "nowrap", flexShrink: 0 }}>
                              当前项目
                            </span>
                          )}
                          {p.isGitRepo ? (
                            <span
                              className="pill"
                              title={p.defaultBranch ?? "Git"}
                              style={{
                                display: "inline-block",
                                whiteSpace: "nowrap",
                                flexShrink: 0,
                                maxInlineSize: "100%",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                              }}
                            >
                              {p.defaultBranch ?? "Git"}
                            </span>
                          ) : (
                            <span className="pill amber" style={{ whiteSpace: "nowrap", flexShrink: 0 }}>
                              普通目录（非 Git）
                            </span>
                          )}
                          <span style={{ fontSize: "12px", color: "var(--ink-muted)", whiteSpace: "nowrap" }}>
                            默认 {friendlyExecutorName(p.defaultExecutorId)}
                          </span>
                        </div>
                        <div
                          className="mono"
                          title={p.rootPath}
                          style={{
                            color: "var(--ink-muted)",
                            lineHeight: 1.45,
                            overflowWrap: "anywhere",
                            wordBreak: "break-word",
                          }}
                        >
                          {p.rootPath}
                        </div>
                        {!p.isGitRepo && p.defaultPermLevel === "worktree_write" && (
                          <div style={{ fontSize: "12px", color: "var(--amber)", marginBlockStart: 2 }}>
                            已开启直接写入原目录（无 Git 分支隔离，同一目录同时仅允许一个可写任务）
                          </div>
                        )}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, marginInlineStart: "auto" }}>
                        {!isCurrent && (
                          <button
                            type="button"
                            className="btn"
                            style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                            onClick={() => onSelectProject(p.id)}
                          >
                            切换
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-danger-text"
                          style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                          onClick={async () => {
                            setProjectError(null);
                            try {
                              await onDeleteProject(p.id);
                            } catch (err: any) {
                              setProjectError(err?.message ?? String(err));
                            }
                          }}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          <span>移除</span>
                        </button>
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", inlineSize: "100%" }}>
                      {p.isGitRepo && (
                        <select
                          className="agent-select"
                          style={{ maxInlineSize: "100%" }}
                          aria-label={`${p.name} 开发模式`}
                          value={p.directAuthorized ? p.defaultDeliveryMode : "disabled"}
                          onChange={async (e) => {
                            const value = e.target.value;
                            setProjectError(null);
                            try {
                              await client.updateProject(p.id, {
                                directAuthorized: value !== "disabled",
                                defaultDeliveryMode: value === "direct" ? "direct" : "isolated",
                              });
                              await onChanged();
                            } catch (err: any) {
                              setProjectError(err?.message ?? String(err));
                            }
                          }}
                        >
                          <option value="disabled">仅允许隔离开发</option>
                          <option value="direct">授权写入原目录 · 默认直接开发</option>
                          <option value="isolated">授权写入原目录 · 默认隔离开发</option>
                        </select>
                      )}
                      <select
                        aria-label={`${p.name} 默认审批方式`}
                        className="agent-select"
                        style={{ maxInlineSize: "100%" }}
                        value={p.defaultApprovalPolicy}
                        onChange={async (e) => {
                          setProjectError(null);
                          try {
                            await client.updateProject(p.id, {
                              defaultApprovalPolicy: e.target.value as ApprovalPolicy,
                            });
                            await onChanged();
                          } catch (err: any) {
                            setProjectError(err?.message ?? String(err));
                          }
                        }}
                      >
                        {APPROVAL_POLICY_OPTIONS.map((opt) => {
                          const disabled = opt.requiresGitIsolation && !p.isGitRepo;
                          return (
                            <option key={opt.value} value={opt.value} disabled={disabled}>
                              审批：{opt.shortLabel}{opt.value === "full_auto" ? "（直接开发使用工作区自动审批）" : ""}
                              {disabled ? "（仅 Git）" : ""}
                            </option>
                          );
                        })}
                      </select>
                      <button
                        type="button"
                        className={`chip-toggle ${p.autoRouteEnabled ? "active" : ""}`}
                        style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                        aria-pressed={p.autoRouteEnabled}
                        title="开启后按任务类型在 Codex / AGY / DeepSeek 间自动分流"
                        onClick={async () => {
                          setProjectError(null);
                          try {
                            await client.updateProject(p.id, { autoRouteEnabled: !p.autoRouteEnabled });
                            await onChanged();
                          } catch (err: any) {
                            setProjectError(err?.message ?? String(err));
                          }
                        }}
                      >
                        {p.autoRouteEnabled ? "自动分流：开" : "自动分流：关"}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </section>

          <section className="clean-section">
            <div style={{ fontWeight: 600, fontSize: "14px" }}>外观与编辑器</div>
            <div className="clean-row">
              <div>
                <div style={{ fontWeight: 500 }}>界面主题</div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>默认清新纯白 + 低饱和度浅蓝主题，长时间阅读更舒缓</div>
              </div>
              <select
                aria-label="界面主题"
                className="agent-select"
                value={theme}
                onChange={(e) => onChangeTheme(e.target.value as ThemePreference)}
              >
                <option value="light">浅色（推荐）</option>
                <option value="dark">深色</option>
                <option value="system">跟随系统</option>
              </select>
            </div>

            <div className="clean-row">
              <div>
                <div style={{ fontWeight: 500 }}>默认代码编辑器</div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>点击「在 IDE 打开」时呼出的应用</div>
              </div>
              <select
                aria-label="默认代码编辑器"
                className="agent-select"
                value={defaultIde}
                onChange={(e) =>
                  onChangeDefaultIde(e.target.value as "cursor" | "vscode" | "antigravity" | "zed" | "finder")
                }
              >
                <option value="cursor">Cursor</option>
                <option value="antigravity">Antigravity</option>
                <option value="vscode">VS Code</option>
                <option value="zed">Zed</option>
                <option value="finder">Finder</option>
              </select>
            </div>

            <div className="clean-row">
              <div>
                <div style={{ fontWeight: 500 }}>本地数据与备份</div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>你的任务记录与改动全部保存在本机</div>
              </div>
              <button type="button" className="btn" onClick={() => void window.harnessDesktop?.openDataDir()}>
                <FolderOpen size={14} aria-hidden="true" />
                <span>打开文件夹</span>
              </button>
            </div>

            {/* S0: Read-only runtime identity block (never exposes authToken) */}
            <div className="clean-row" style={{ flexDirection: "column", alignItems: "flex-start", gap: 4 }}>
              <div style={{ fontWeight: 500, fontSize: "13px" }}>
                当前实例身份（{client.connection.instanceLabel ?? "常规版"}）
              </div>
              <div className="mono" style={{ fontSize: "11.5px", color: "var(--ink-muted)", lineHeight: 1.65 }}>
                <div>
                  端口：{client.connection.port ?? "—"} · 后台 PID：{client.connection.pid ?? "—"} · Commit：
                  {client.connection.commitSha ?? "—"} · 指纹：{client.connection.fingerprint ?? "—"}
                </div>
                <div>数据目录：{client.connection.dataDir}</div>
                {client.connection.userDataDir && <div>Electron userData：{client.connection.userDataDir}</div>}
              </div>
            </div>
          </section>

          <section className="clean-section">
            <div>
              <div style={{ fontWeight: 600, fontSize: "14px" }}>超级助理对话主脑</div>
              <div style={{ fontSize: "12.5px", color: "var(--ink-muted)", marginBlockStart: 2 }}>
                用于理解自然语言意图、直接回答轻量问题，并动态判断是追加给已有子代理还是派发新子代理
              </div>
            </div>

            <div className="clean-row">
              <div>
                <div style={{ fontWeight: 500 }}>主脑模型来源</div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>
                  默认开箱即用你的 AGY 官方订阅；配置 DeepSeek API 后自动/可切换以获得更快响应
                </div>
              </div>
              <select
                aria-label="超级助理主脑来源"
                className="agent-select"
                value={brainPref}
                onChange={(e) => setBrainPref(e.target.value as "auto" | "agy" | "direct-llm")}
              >
                <option value="auto">自动（优先 DeepSeek，否则 AGY）</option>
                <option value="agy">AGY 官方订阅（常驻只读会话）</option>
                <option value="direct-llm">DeepSeek / OpenAI 兼容 API</option>
              </select>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                <span>DeepSeek / OpenAI 兼容 API Key（可选）</span>
                <input
                  type="password"
                  className="field-input mono"
                  placeholder="sk-..."
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "12.5px", color: "var(--ink-secondary)" }}>
                <span>模型名称</span>
                <input
                  type="text"
                  className="field-input mono"
                  placeholder={DEFAULT_DEEPSEEK_MODEL}
                  value={directModel}
                  onChange={(e) => setDirectModel(e.target.value)}
                />
              </label>
            </div>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "12.5px", color: "var(--ink-secondary)" }}>
              <span>API Base URL</span>
              <input
                type="text"
                className="field-input mono"
                placeholder="https://api.deepseek.com/v1"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </label>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <span style={{ fontSize: "12.5px", color: brainSavedMsg?.startsWith("保存失败") ? "var(--rose)" : "var(--sage)" }}>
                {brainSavedMsg ?? ""}
              </span>
              <button
                type="button"
                className="btn btn-primary"
                disabled={savingBrain}
                onClick={() => void handleSaveBrainConfig()}
              >
                {savingBrain ? "保存中…" : "保存主脑配置"}
              </button>
            </div>
          </section>

          <section className="clean-section">
            <div>
              <div style={{ fontWeight: 600, fontSize: "14px" }}>AI 助理、官方模型目录与思考强度</div>
              <div style={{ fontSize: "12.5px", color: "var(--ink-muted)", marginBlockStart: 2 }}>
                启动时自动同步已启用助理的模型和思考强度。也可以点击「刷新模型」手动同步。
              </div>
            </div>
            {executors.map((ex) => {
              const h = healthMap[ex.executorId];
              const catalogMeta = ex.config?.modelCatalog as ExecutorModelCatalog | undefined;
              const catalog = catalogMeta?.models ?? [];
              const savedEffort = typeof ex.config?.defaultEffort === "string" ? ex.config.defaultEffort : "";
              const currentModelObj =
                catalog.find((m) => m.id === ex.defaultModel) ??
                catalog.find((m) => m.efforts.some((e) => e.wireModelId === ex.defaultModel)) ??
                (ex.executorId === "direct-llm" && ex.defaultModel ? null : (catalog.find((m) => m.isDefault) ?? catalog[0] ?? null));
              const effectiveEffort = resolveModelEffort(currentModelObj, ex.defaultModel, savedEffort)?.id ?? "";

              const modelNotice = modelNoticeMap[ex.executorId];
              const cooldownLeftSec =
                ex.cooldownUntil && Date.parse(ex.cooldownUntil) > Date.now()
                  ? Math.ceil((Date.parse(ex.cooldownUntil) - Date.now()) / 1000)
                  : 0;
              const healthKind = !h
                ? null
                : h.available
                  ? "ready"
                  : /not found|not installed/i.test(String(h.error ?? ""))
                    ? "not_installed"
                    : /login|signed in|auth|key/i.test(String(h.error ?? ""))
                      ? "not_logged_in"
                      : "error";
              const capBadges = [
                ex.capabilities.approvalGate ? "双向审批" : null,
                ex.capabilities.cooperativeCancel ? "协作取消" : null,
                ex.capabilities.sessionResume ? "会话续跑" : null,
                ex.capabilities.worktreeWrite ? "独立改代码" : "只读分析",
              ].filter(Boolean);

              return (
                <div key={ex.executorId} className="clean-row" style={{ alignItems: "flex-start", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, inlineSize: "100%" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span style={{ fontWeight: 500 }}>{friendlyExecutorName(ex.executorId)}</span>
                        <span style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>{ex.displayName}</span>
                        <span className={`pill ${ex.capabilities.verifiedLevel === "verified" ? "sage" : "amber"}`}>
                          {ex.capabilities.verifiedLevel === "verified" ? "能力已验证" : "能力未验证"}
                        </span>
                        {cooldownLeftSec > 0 && <span className="pill rose">限流冷却剩 {cooldownLeftSec}s</span>}
                      </div>
                      <div style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                        {capBadges.join(" · ")}
                        {catalogMeta?.fetchedAt
                          ? ` · 模型目录：${catalogMeta.source === "official_live" ? (catalogMeta.failure ? "缓存 · 上次同步成功" : "在线同步") : "本地兜底"}（${new Date(catalogMeta.fetchedAt).toLocaleString()}）`
                          : " · 模型目录尚未拉取"}
                      </div>
                      {catalogMeta?.failure && <small role="status">最近尝试 {new Date(catalogMeta.attemptedAt ?? catalogMeta.fetchedAt).toLocaleString()} · {catalogMeta.failure}</small>}
                      {ex.executorId === "direct-llm" && ex.defaultModel && catalog.length > 0 && !currentModelObj &&
                        <small role="alert">默认模型 {ex.defaultModel} 不在当前目录中。请核对设置或重新选择，原偏好已保留。</small>}
                      {h && (
                        <div style={{ fontSize: "12.5px", color: h.available ? "var(--sage)" : "var(--rose)" }}>
                          {healthKind === "ready"
                            ? `连接正常 · ${h.authSummary ?? ""}`
                            : healthKind === "not_installed"
                              ? `未安装 CLI · ${h.error}`
                              : healthKind === "not_logged_in"
                                ? `未登录 / 缺少凭证 · ${h.error}`
                                : `检测异常 · ${h.error}`}
                        </div>
                      )}
                      {modelNotice && (
                        <div style={{ fontSize: "12px", color: modelNotice.startsWith("刷新失败") ? "var(--rose)" : "var(--sage)" }}>
                          {modelNotice}
                        </div>
                      )}
                      {h?.quotaSummary && (
                        <pre className="terminal-mini" style={{ marginBlockStart: 4 }}>
                          {h.quotaSummary}
                        </pre>
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, flexWrap: "wrap", justifyContent: "flex-end" }}>
                      <label style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                        并发
                        <select
                          aria-label={`${friendlyExecutorName(ex.executorId)} 并发上限`}
                          className="agent-select"
                          style={{ marginInlineStart: 6 }}
                          value={ex.maxConcurrency}
                          onChange={async (e) => {
                            await client.updateExecutor(ex.executorId, { maxConcurrency: Number(e.target.value) });
                            await onChanged();
                          }}
                        >
                          {[1, 2, 3, 4].map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="btn"
                        disabled={refreshingModelsId === ex.executorId}
                        onClick={() => void refreshModels(ex.executorId)}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        <span>{refreshingModelsId === ex.executorId ? "拉取中" : "刷新模型"}</span>
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={checkingId === ex.executorId}
                        onClick={() => void checkHealth(ex.executorId)}
                      >
                        <span>{checkingId === ex.executorId ? "检测中" : "检测"}</span>
                      </button>
                    </div>
                  </div>

                  {!catalog.length && <span>默认模型为 {ex.defaultModel || "执行器默认"}，暂无模型目录，可手动刷新。</span>}
                  {currentModelObj && !currentModelObj.efforts.length && <span>当前模型未提供可选思考强度。</span>}
                  {catalog.length > 0 && (
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", inlineSize: "100%" }}>
                      <label style={{ fontSize: "12px", color: "var(--ink-secondary)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <span>默认模型</span>
                        <select
                          aria-label={`${friendlyExecutorName(ex.executorId)} 默认模型`}
                          className="agent-select"
                          value={currentModelObj?.id ?? ""}
                          onChange={async (e) => {
                            const nextId = e.target.value;
                            const nextM = catalog.find((m) => m.id === nextId);
                            const nextEffort = resolveModelEffort(nextM, nextId)?.id ?? "";
                            await client.updateExecutor(ex.executorId, {
                              defaultModel: nextId,
                              config: { defaultEffort: nextEffort || null },
                            });
                            if (ex.executorId === "direct-llm") setDirectModel(nextId);
                            await onChanged();
                          }}
                        >
                          {!currentModelObj && <option value="" disabled>{ex.defaultModel}（未列出）</option>}
                          {catalog.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.displayName}
                              {ex.executorId !== "direct-llm" && m.isDefault ? "（官方默认）" : ""}
                            </option>
                          ))}
                        </select>
                      </label>

                      {currentModelObj && currentModelObj.efforts.length > 0 && (
                        <label style={{ fontSize: "12px", color: "var(--ink-secondary)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <span>默认思考强度</span>
                          <select
                            aria-label={`${friendlyExecutorName(ex.executorId)} 默认思考强度`}
                            className="agent-select"
                            value={effectiveEffort}
                            onChange={async (e) => {
                              await client.updateExecutor(ex.executorId, {
                                defaultModel: currentModelObj.id,
                                config: { defaultEffort: e.target.value },
                              });
                              await onChanged();
                            }}
                          >
                            {currentModelObj.efforts.map((eff) => (
                              <option key={eff.id} value={eff.id}>
                                {eff.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        </div>
      </div>
    </>
  );
}
