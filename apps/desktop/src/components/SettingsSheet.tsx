import { useState } from "react";
import type { ExecutorConfig, Project } from "@personal-agent/shared";
import { FolderOpen, FolderPlus, RefreshCw, Trash2 } from "lucide-react";
import type { HarnessApiClient } from "../lib/client.ts";
import { friendlyExecutorName } from "../lib/labels.ts";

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
  const [projectError, setProjectError] = useState<string | null>(null);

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
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: "14px" }}>已添加的本地项目</div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)", marginBlockStart: 2 }}>
                  每个项目对应一个本地文件夹，并行任务会自动在隔离工作区中推进
                </div>
              </div>
              <button
                type="button"
                className="btn btn-primary"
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
                  <div key={p.id} className="clean-row">
                    <div style={{ minInlineSize: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span style={{ fontWeight: 500, fontSize: "14px" }}>{p.name}</span>
                        {isCurrent && <span className="pill sage">当前项目</span>}
                        {p.defaultBranch && <span className="pill">{p.defaultBranch}</span>}
                        <span style={{ fontSize: "12px", color: "var(--ink-muted)" }}>
                          默认 {friendlyExecutorName(p.defaultExecutorId)}
                        </span>
                      </div>
                      <div
                        className="mono"
                        style={{ color: "var(--ink-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                      >
                        {p.rootPath}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      {!isCurrent && (
                        <button type="button" className="btn" onClick={() => onSelectProject(p.id)}>
                          切换
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-danger-text"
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
                );
              })
            )}
          </section>

          <section className="clean-section">
            <div style={{ fontWeight: 600, fontSize: "14px" }}>外观与编辑器</div>
            <div className="clean-row">
              <div>
                <div style={{ fontWeight: 500 }}>界面主题</div>
                <div style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>默认推荐浅色纸感模式，白天阅读最舒适</div>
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
          </section>

          <section className="clean-section">
            <div style={{ fontWeight: 600, fontSize: "14px" }}>AI 助理与订阅连接</div>
            {executors.map((ex) => {
              const h = healthMap[ex.executorId];
              return (
                <div key={ex.executorId} className="clean-row" style={{ alignItems: "flex-start" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ fontWeight: 500 }}>{friendlyExecutorName(ex.executorId)}</span>
                      <span style={{ fontSize: "12.5px", color: "var(--ink-muted)" }}>{ex.displayName}</span>
                    </div>
                    {h && (
                      <div style={{ fontSize: "12.5px", color: h.available ? "var(--sage)" : "var(--rose)" }}>
                        {h.available ? `连接正常 · ${h.authSummary ?? ""}` : `未就绪 · ${h.error}`}
                      </div>
                    )}
                    {h?.quotaSummary && (
                      <pre className="terminal-mini" style={{ marginBlockStart: 4 }}>
                        {h.quotaSummary}
                      </pre>
                    )}
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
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
                      disabled={checkingId === ex.executorId}
                      onClick={() => void checkHealth(ex.executorId)}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>{checkingId === ex.executorId ? "检测中" : "检测"}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </section>
        </div>
      </div>
    </>
  );
}
