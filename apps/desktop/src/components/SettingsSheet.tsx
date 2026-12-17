import type { RunOptions } from "@personal-agent/shared";
import { runOptionFields } from "../lib/run-options.ts";
import { useState } from "react";
import { DEFAULT_DEEPSEEK_MODEL, resolveModelEffort } from "@personal-agent/shared";
import type { ApprovalPolicy, ExecutorConfig, ExecutorModelCatalog, Project } from "@personal-agent/shared";
import { Activity, ChevronRight, FolderOpen, FolderPlus, Monitor, Moon, RefreshCw, Sun, Trash2 } from "lucide-react";
import type { HarnessApiClient } from "../lib/client.ts";
import { APPROVAL_POLICY_OPTIONS, friendlyExecutorName } from "../lib/labels.ts";
import { pushToast } from "../lib/toast.ts";
import { ConfirmDialog } from "./AppDialog.tsx";

export type ThemePreference = "light" | "dark" | "system";

interface SettingsSheetProps {
  client: HarnessApiClient;
  projects: Project[];
  activeProjectId: string | null;
  executors: ExecutorConfig[];
  runDefaults: RunOptions;
  onChangeRunDefault: (key: keyof RunOptions, enabled: boolean) => void;
  theme: ThemePreference;
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onChangeTheme: (t: ThemePreference) => void;
  onChangeDefaultIde: (ide: "cursor" | "vscode" | "antigravity" | "zed" | "finder") => void;
  onAddProjectFolder: () => Promise<void>;
  onSelectProject: (projectId: string) => void;
  onDeleteProject: (projectId: string) => Promise<void>;
  onChanged: () => Promise<void>;
}

function cleanExecutorSubtitle(displayName: string, shortName: string): string {
  const escaped = shortName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = displayName
    .replace(new RegExp(`^${escaped}\\s*(?:ACP\\s*)?`, "i"), "")
    .replace(/^[/·-]\s*/, "")
    .replace(/^\((.*)\)$/, "$1")
    .trim();
  return stripped || displayName;
}

function shortTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function SettingsSheet({
  client,
  projects,
  activeProjectId,
  executors,
  runDefaults, onChangeRunDefault,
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
      const msg =
        refreshed?.catalog.source === "official_live" && !refreshed.catalog.failure
          ? "已保存并同步模型列表"
          : "已保存，但未能拉取实时模型列表，请检查 API Key 与地址";
      setBrainSavedMsg(msg);
      pushToast(refreshed?.catalog.source === "official_live" && !refreshed.catalog.failure ? "sage" : "amber", msg);
    } catch (err: any) {
      const msg = `保存失败：${err?.message ?? String(err)}`;
      setBrainSavedMsg(msg);
      pushToast("rose", msg);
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

  const scrollToSection = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-scroll">
        <div className="reading-column settings-column">
          <header className="settings-header">
            <h1 className="doc-title">设置</h1>
            <nav className="settings-anchor-nav" aria-label="设置分区导航">
              <button type="button" className="settings-anchor-btn" onClick={() => scrollToSection("settings-projects")}>
                本地项目
              </button>
              <button type="button" className="settings-anchor-btn" onClick={() => scrollToSection("settings-general")}>
                外观与通用
              </button>
              <button type="button" className="settings-anchor-btn" onClick={() => scrollToSection("settings-brain")}>
                对话主脑
              </button>
              <button type="button" className="settings-anchor-btn" onClick={() => scrollToSection("settings-executors")}>
                AI 助理与模型
              </button>
            </nav>
          </header>

          {/* Section 1: Local Projects */}
          <section id="settings-projects" className="clean-section settings-group">
            <div className="settings-group-head">
              <div className="settings-group-copy">
                <h2 className="settings-group-title">已添加的本地项目</h2>
                <p className="settings-group-desc">
                  管理开发模式、默认审批级别与自动分流策略
                </p>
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
              <div className="settings-surface settings-empty-card">
                还没有添加本地目录，点击右上角「添加目录」选择一个代码仓库即可开始。
              </div>
            ) : (
              <div className="settings-project-list">
                {projects.map((p) => (
                  <ProjectRow
                    key={p.id}
                    p={p}
                    isCurrent={p.id === activeProjectId}
                    client={client}
                    {...{ onChanged, onSelectProject, onDeleteProject, setProjectError }}
                  />
                ))}
              </div>
            )}
          </section>

          {/* Section 2: General & Appearance */}
          <section id="settings-general" className="settings-group">
            <div className="settings-group-head">
              <div className="settings-group-copy">
                <h2 className="settings-group-title">外观与通用</h2>
                <p className="settings-group-desc">主题外观、新任务运行选项、外部编辑器与本机数据位置</p>
              </div>
            </div>

            <div className="settings-surface">
              <div className="clean-row">
                <div>
                  <div className="settings-row-label">界面主题</div>
                  <div className="settings-row-desc">浅色、深石墨或跟随系统外观</div>
                </div>
                <div className="theme-segment" role="radiogroup" aria-label="界面主题">
                  {(
                    [
                      { id: "light", label: "浅色", icon: <Sun size={13} aria-hidden="true" /> },
                      { id: "dark", label: "深色", icon: <Moon size={13} aria-hidden="true" /> },
                      { id: "system", label: "系统", icon: <Monitor size={13} aria-hidden="true" /> },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={theme === opt.id}
                      className={`theme-segment-btn ${theme === opt.id ? "active" : ""}`}
                      onClick={() => onChangeTheme(opt.id)}
                    >
                      {opt.icon}
                      <span>{opt.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {runOptionFields.map(({ key, label, note }) => (
                <label className="clean-row" key={key}>
                  <div>
                    <div className="settings-row-label">新任务默认开启{label}</div>
                    <div className="settings-row-desc">{note}</div>
                  </div>
                  <input className="run-option-switch" type="checkbox" role="switch" aria-label={`默认开启${label}`}
                    checked={runDefaults[key]} onChange={e => onChangeRunDefault(key, e.target.checked)} />
                </label>
              ))}

              <div className="clean-row">
                <div>
                  <div className="settings-row-label">默认代码编辑器</div>
                  <div className="settings-row-desc">点击「IDE 打开」时呼出的应用</div>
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
                  <div className="settings-row-label">本地数据目录</div>
                  <div className="settings-row-desc">任务记录与工作区快照全部保存在本机</div>
                </div>
                <button type="button" className="btn" onClick={() => void window.harnessDesktop?.openDataDir()}>
                  <FolderOpen size={14} aria-hidden="true" />
                  <span>打开文件夹</span>
                </button>
              </div>

              {/* S0: Collapsible Read-only runtime identity block (never exposes authToken) */}
              <div className="clean-row" style={{ display: "block" }}>
                <details className="settings-diag-details">
                  <summary>
                    <span className="settings-diag-summary-left">
                      <ChevronRight size={13} className="settings-diag-chevron" aria-hidden="true" />
                      <span>运行环境与实例诊断</span>
                    </span>
                    <span className="mono settings-diag-pill">
                      {client.connection.instanceLabel ?? "常规版"}
                      {client.connection.port ? ` :${client.connection.port}` : ""}
                    </span>
                  </summary>
                  <div className="mono settings-diag-body">
                    <div>
                      端口：{client.connection.port ?? "—"} · 后台 PID：{client.connection.pid ?? "—"} · Commit：
                      {client.connection.commitSha ?? "—"} · 指纹：{client.connection.fingerprint ?? "—"}
                    </div>
                    <div>数据目录：{client.connection.dataDir}</div>
                    {client.connection.userDataDir && <div>Electron userData：{client.connection.userDataDir}</div>}
                  </div>
                </details>
              </div>
            </div>
          </section>

          {/* Section 3: Assistant Brain */}
          <section id="settings-brain" className="settings-group">
            <div className="settings-group-head">
              <div className="settings-group-copy">
                <h2 className="settings-group-title">超级助理对话主脑</h2>
                <p className="settings-group-desc">负责意图理解、直接问答以及子代理路由决策</p>
              </div>
            </div>

            <div className="settings-surface settings-brain-surface">
              <div className="clean-row">
                <div>
                  <div className="settings-row-label">主脑模型来源</div>
                  <div className="settings-row-desc">默认使用 AGY 订阅，配置 DeepSeek API 后可自动切换</div>
                </div>
                <select
                  aria-label="超级助理主脑来源"
                  className="agent-select"
                  value={brainPref}
                  onChange={(e) => setBrainPref(e.target.value as "auto" | "agy" | "direct-llm")}
                >
                  <option value="auto">自动（优先 DeepSeek）</option>
                  <option value="agy">AGY 官方订阅</option>
                  <option value="direct-llm">DeepSeek / OpenAI 兼容 API</option>
                </select>
              </div>

              <div className="settings-form-grid">
                <label className="executor-field">
                  <span className="executor-field-label">API Key（可选）</span>
                  <input
                    type="password"
                    className="field-input mono"
                    placeholder="sk-..."
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                </label>
                <label className="executor-field">
                  <span className="executor-field-label">模型名称</span>
                  <input
                    type="text"
                    className="field-input mono"
                    placeholder={DEFAULT_DEEPSEEK_MODEL}
                    value={directModel}
                    onChange={(e) => setDirectModel(e.target.value)}
                  />
                </label>
              </div>

              <label className="executor-field">
                <span className="executor-field-label">API Base URL</span>
                <input
                  type="text"
                  className="field-input mono"
                  placeholder="https://api.deepseek.com/v1"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
              </label>

              <div className="settings-brain-foot">
                <span
                  className={`executor-note ${brainSavedMsg?.startsWith("保存失败") ? "is-error" : "is-ok"}`}
                >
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
            </div>
          </section>

          {/* Section 4: AI Executors & Models */}
          <section id="settings-executors" className="settings-group">
            <div className="settings-group-head">
              <div className="settings-group-copy">
                <h2 className="settings-group-title">AI 助理与模型</h2>
                <p className="settings-group-desc">配置默认模型、思考强度与并发上限，启动时自动同步目录</p>
              </div>
            </div>
            <div className="executor-card-list">
              {executors.map((ex) => {
                const h = healthMap[ex.executorId];
                const catalogMeta = ex.config?.modelCatalog as ExecutorModelCatalog | undefined;
                const catalog = catalogMeta?.models ?? [];
                const savedEffort = typeof ex.config?.defaultEffort === "string" ? ex.config.defaultEffort : "";
                const currentModelObj =
                  catalog.find((m) => m.id === ex.defaultModel) ??
                  catalog.find((m) => m.efforts.some((e) => e.wireModelId === ex.defaultModel)) ??
                  (ex.executorId === "direct-llm" && ex.defaultModel
                    ? null
                    : (catalog.find((m) => m.isDefault) ?? catalog[0] ?? null));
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

                const shortName = friendlyExecutorName(ex.executorId);
                const subtitle = cleanExecutorSubtitle(ex.displayName, shortName);
                const syncLabel = catalogMeta?.fetchedAt
                  ? `${catalogMeta.source === "official_live" ? (catalogMeta.failure ? "缓存目录" : "在线同步") : "本地兜底"} · ${shortTime(catalogMeta.fetchedAt)}`
                  : "未拉取目录";

                return (
                  <div key={ex.executorId} className="executor-card">
                    <div className="executor-card-head">
                      <div className="executor-card-id">
                        <div className="executor-card-title-row">
                          <span
                            className={`dot ${ex.capabilities.verifiedLevel === "verified" ? "sage" : "amber"}`}
                            title={ex.capabilities.verifiedLevel === "verified" ? "能力已验证" : "能力未验证"}
                            aria-hidden="true"
                          />
                          <span className="executor-card-name">{shortName}</span>
                          <span className="executor-card-sub" title={ex.displayName}>
                            {subtitle}
                          </span>
                          {ex.capabilities.verifiedLevel !== "verified" && (
                            <span className="executor-tag">未验证</span>
                          )}
                          {cooldownLeftSec > 0 && (
                            <span className="pill rose">冷却 {cooldownLeftSec}s</span>
                          )}
                        </div>
                        <div
                          className="executor-card-meta"
                          title={`能力：${capBadges.join(" · ")}${catalogMeta?.fetchedAt ? `\n同步时间：${new Date(catalogMeta.fetchedAt).toLocaleString()}` : ""}`}
                        >
                          <span>{ex.capabilities.worktreeWrite ? "读写执行" : "只读分析"}</span>
                          <span className="meta-sep">·</span>
                          <span>{syncLabel}</span>
                        </div>
                      </div>

                      <div className="executor-card-actions">
                        <button
                          type="button"
                          className="btn btn-ghost executor-mini-btn"
                          aria-label={`${shortName} 刷新模型`}
                          title="刷新官方模型目录"
                          disabled={refreshingModelsId === ex.executorId}
                          onClick={() => void refreshModels(ex.executorId)}
                        >
                          <RefreshCw size={12} aria-hidden="true" />
                          <span>{refreshingModelsId === ex.executorId ? "拉取中" : "刷新"}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost executor-mini-btn"
                          aria-label={`${shortName} 检测连接`}
                          title="检测 CLI / API 连通状态"
                          disabled={checkingId === ex.executorId}
                          onClick={() => void checkHealth(ex.executorId)}
                        >
                          <Activity size={12} aria-hidden="true" />
                          <span>{checkingId === ex.executorId ? "检测中" : "检测"}</span>
                        </button>
                      </div>
                    </div>

                    <div className="executor-config-grid">
                      <label className="executor-field">
                        <span className="executor-field-label">默认模型</span>
                        {catalog.length > 0 ? (
                          <select
                            aria-label={`${shortName} 默认模型`}
                            className="agent-select executor-select"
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
                            {!currentModelObj && (
                              <option value="" disabled>
                                {ex.defaultModel}（未列出）
                              </option>
                            )}
                            {catalog.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.displayName}
                                {ex.executorId !== "direct-llm" && m.isDefault ? " · 默认" : ""}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <div className="executor-static-val" title="点击右上角「刷新」拉取可选模型">
                            {ex.defaultModel || "执行器默认"}
                          </div>
                        )}
                      </label>

                      <label className="executor-field">
                        <span className="executor-field-label">思考强度</span>
                        {currentModelObj && currentModelObj.efforts.length > 0 ? (
                          <select
                            aria-label={`${shortName} 默认思考强度`}
                            className="agent-select executor-select"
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
                        ) : (
                          <div className="executor-static-val is-muted">无可选档位</div>
                        )}
                      </label>

                      <label className="executor-field">
                        <span className="executor-field-label">并发</span>
                        <select
                          aria-label={`${shortName} 并发上限`}
                          className="agent-select executor-select"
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
                    </div>

                    {(catalogMeta?.failure ||
                      (ex.executorId === "direct-llm" && ex.defaultModel && catalog.length > 0 && !currentModelObj) ||
                      h ||
                      modelNotice) && (
                      <div className="executor-card-foot">
                        {catalogMeta?.failure && (
                          <div className="executor-note" role="status">
                            目录同步失败（{shortTime(catalogMeta.attemptedAt ?? catalogMeta.fetchedAt)}）：{catalogMeta.failure}
                          </div>
                        )}
                        {ex.executorId === "direct-llm" && ex.defaultModel && catalog.length > 0 && !currentModelObj && (
                          <div className="executor-note is-warn" role="alert">
                            默认模型 {ex.defaultModel} 不在当前目录中，请核对或重新选择。
                          </div>
                        )}
                        {h && (
                          <div className={`executor-note ${h.available ? "is-ok" : "is-error"}`}>
                            {healthKind === "ready"
                              ? `连接正常${h.authSummary ? ` · ${h.authSummary}` : ""}`
                              : healthKind === "not_installed"
                                ? `未安装 CLI · ${h.error}`
                                : healthKind === "not_logged_in"
                                  ? `未登录 / 缺少凭证 · ${h.error}`
                                  : `检测异常 · ${h.error}`}
                          </div>
                        )}
                        {modelNotice && (
                          <div className={`executor-note ${modelNotice.startsWith("刷新失败") ? "is-error" : "is-ok"}`}>
                            {modelNotice}
                          </div>
                        )}
                        {h?.quotaSummary && (
                          <pre className="terminal-mini" style={{ marginBlockStart: 4 }}>
                            {h.quotaSummary}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </>
  );
}

function ProjectRow({
  p,
  isCurrent,
  client,
  onChanged,
  onSelectProject,
  onDeleteProject,
  setProjectError,
}: Pick<SettingsSheetProps, "client" | "onChanged" | "onSelectProject" | "onDeleteProject"> & {
  p: Project;
  isCurrent: boolean;
  setProjectError: (message: string | null) => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  return (
    <div key={p.id} className="clean-row project-row settings-project-card">
      <div className="project-card-head">
        <div className="project-card-id">
          <div className="project-card-title-row">
            <span className="project-card-name">{p.name}</span>
            {isCurrent && (
              <span className="pill sage" style={{ whiteSpace: "nowrap", flexShrink: 0 }}>
                当前项目
              </span>
            )}
            {p.isGitRepo ? (
              <span className="project-branch-tag mono" title={p.defaultBranch ?? "Git"}>
                {p.defaultBranch ?? "Git"}
              </span>
            ) : (
              <span className="executor-tag">普通目录</span>
            )}
            <span className="project-card-default-exec">
              默认 {friendlyExecutorName(p.defaultExecutorId)}
            </span>
          </div>
          <div className="mono project-path" title={p.rootPath}>
            {p.rootPath}
          </div>
          {!p.isGitRepo && p.defaultPermLevel === "worktree_write" && (
            <div className="executor-note is-warn">
              已开启直接写入原目录（无 Git 隔离，同时仅允许一个可写任务）
            </div>
          )}
        </div>

        <div className="project-card-actions">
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
            onClick={() => setConfirmOpen(true)}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>移除</span>
          </button>
          <ConfirmDialog
            open={confirmOpen}
            title={`移除「${p.name}」？`}
            tone="danger"
            confirmLabel="确认移除"
            busy={removing}
            onCancel={() => setConfirmOpen(false)}
            onConfirm={async () => {
              if (removing) return;
              setRemoving(true);
              setProjectError(null);
              try {
                await onDeleteProject(p.id);
              } catch (err) {
                setProjectError(String(err));
              } finally {
                setConfirmOpen(false);
                setRemoving(false);
              }
            }}
            description={
              <>
                <div className="modal-meta-box">
                  <span className="mono" style={{ overflowWrap: "anywhere" }}>{p.rootPath}</span>
                </div>
                <p>将解除项目绑定，本地目录与代码文件会被完整保留。</p>
              </>
            }
          />
        </div>
      </div>

      <div className="project-card-controls">
        {p.isGitRepo && (
          <select
            className="agent-select project-select"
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
          className="agent-select project-select"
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
                审批：{opt.shortLabel}
                {opt.value === "full_auto" ? "（直接开发使用工作区自动审批）" : ""}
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

      {p.isGitRepo && (
        <label
          className="post-check project-post-check"
          title="授权执行项目中的类型检查、构建、测试和 test:ui 脚本。脚本拥有本机用户权限，仅对可信项目开启。"
        >
          <input
            type="checkbox"
            checked={!!p.postVerify}
            onChange={async (e) => {
              try {
                await client.updateProject(p.id, { postVerify: e.target.checked });
                await onChanged();
              } catch (err) {
                setProjectError(String(err));
              }
            }}
          />
          <span>授权落盘后运行项目检查脚本</span>
        </label>
      )}
    </div>
  );
}
