import { useState } from "react";
import type { ExecutorConfig, Project } from "@personal-agent/shared";
import { FolderOpen, FolderPlus, RefreshCw, Trash2 } from "lucide-react";
import type { HarnessApiClient } from "../lib/client.ts";
import { friendlyExecutorName } from "../lib/labels.ts";

export type ThemePreference = "light" | "dark" | "system";

interface ProjectsSheetProps {
  client: HarnessApiClient;
  projects: Project[];
  onChanged: () => Promise<void>;
}

export function ProjectsSheet({ client, projects, onChanged }: ProjectsSheetProps) {
  const [error, setError] = useState<string | null>(null);

  const handleAddFolder = async () => {
    const picked = await window.harnessDesktop?.pickDirectory();
    if (!picked) return;
    setError(null);
    try {
      const name = picked.split("/").filter(Boolean).pop() ?? "project";
      await client.createProject({
        name,
        rootPath: picked,
        scopePartition: "work",
        defaultExecutorId: "agy-acp",
        defaultPermLevel: "worktree_write",
      });
      await onChanged();
    } catch (err: any) {
      setError(err?.message ?? String(err));
    }
  };

  return (
    <>
      <div className="canvas-top-strip" />
      <div className="canvas-scroll">
        <div className="reading-column">
          <header className="doc-header">
            <div className="doc-title-row">
              <h1 className="doc-title">本地项目</h1>
              <button type="button" className="btn btn-primary" onClick={() => void handleAddFolder()}>
                <FolderPlus size={14} aria-hidden="true" />
                <span>添加目录</span>
              </button>
            </div>
            <div className="doc-meta-line">
              <span>添加你的本地代码仓库，多个任务同时修改同一仓库时会自动互相隔离</span>
            </div>
          </header>

          {error && (
            <div className="delivery-bar rose" role="alert">
              <span style={{ fontSize: "13px" }}>{error}</span>
            </div>
          )}

          <section className="clean-section">
            {projects.length === 0 ? (
              <div style={{ fontSize: "13.5px", color: "var(--ink-muted)", paddingBlock: 10 }}>
                还没有添加本地目录。点击右上角「添加目录」选择一个代码仓库即可开始。
              </div>
            ) : (
              projects.map((p) => (
                <div key={p.id} className="clean-row">
                  <div style={{ minInlineSize: 0 }}>
                    <div style={{ fontWeight: 500, fontSize: "14px" }}>
                      {p.name}{" "}
                      {p.defaultBranch && (
                        <span className="pill" style={{ marginInlineStart: 6 }}>
                          {p.defaultBranch}
                        </span>
                      )}
                    </div>
                    <div className="mono" style={{ color: "var(--ink-muted)", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {p.rootPath}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-danger-text"
                    onClick={async () => {
                      await client.deleteProject(p.id);
                      await onChanged();
                    }}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>移除</span>
                  </button>
                </div>
              ))
            )}
          </section>
        </div>
      </div>
    </>
  );
}

interface SettingsSheetProps {
  client: HarnessApiClient;
  executors: ExecutorConfig[];
  theme: ThemePreference;
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onChangeTheme: (t: ThemePreference) => void;
  onChangeDefaultIde: (ide: "cursor" | "vscode" | "antigravity" | "zed" | "finder") => void;
  onChanged: () => Promise<void>;
}

export function SettingsSheet({
  client,
  executors,
  theme,
  defaultIde,
  onChangeTheme,
  onChangeDefaultIde,
  onChanged,
}: SettingsSheetProps) {
  const [healthMap, setHealthMap] = useState<Record<string, any>>({});
  const [checkingId, setCheckingId] = useState<string | null>(null);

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
              <span>管理你的 AI 助理连接、外观与本地编辑器偏好</span>
            </div>
          </header>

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
