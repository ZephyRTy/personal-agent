import { useState } from "react";
import type { ExecutorConfig, Project } from "@personal-agent/shared";
import { FolderOpen, FolderPlus, HeartPulse, Trash2 } from "lucide-react";
import type { HarnessApiClient } from "../lib/client.ts";

interface ProjectsViewProps {
  client: HarnessApiClient;
  projects: Project[];
  executors: ExecutorConfig[];
  onChanged: () => Promise<void>;
}

export function ProjectsView({ client, projects, executors, onChanged }: ProjectsViewProps) {
  const [name, setName] = useState("");
  const [rootPath, setRootPath] = useState("");
  const [defaultExecutorId, setDefaultExecutorId] = useState("agy-acp");
  const [scopePartition, setScopePartition] = useState<"work" | "personal">("work");
  const [err, setErr] = useState<string | null>(null);

  const pickDir = async () => {
    const picked = await window.harnessDesktop?.pickDirectory();
    if (picked) {
      setRootPath(picked);
      if (!name) {
        const seg = picked.split("/").filter(Boolean).pop();
        if (seg) setName(seg);
      }
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !rootPath.trim()) return;
    setErr(null);
    try {
      await client.createProject({
        name: name.trim(),
        rootPath: rootPath.trim(),
        defaultExecutorId,
        scopePartition,
        defaultPermLevel: "worktree_write",
      });
      setName("");
      setRootPath("");
      await onChanged();
    } catch (error: any) {
      setErr(error?.message ?? String(error));
    }
  };

  return (
    <div className="workspace-scroll">
      <div className="content-wide">
        <form className="panel" onSubmit={(e) => void handleCreate(e)} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <h2 style={{ margin: 0, fontSize: "14px" }}>注册本地项目</h2>
          {err && (
            <div className="panel panel-rose" role="alert" style={{ padding: "8px 10px", fontSize: "12.5px" }}>
              {err}
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr auto", gap: 8 }}>
            <input
              aria-label="项目名称"
              className="text-input"
              placeholder="项目名称（如 my-agent）"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
            <input
              aria-label="本地目录路径"
              className="text-input mono"
              placeholder="/Users/.../repo"
              value={rootPath}
              onChange={(e) => setRootPath(e.target.value)}
              required
            />
            <button type="button" className="btn" onClick={() => void pickDir()}>
              <FolderOpen size={14} aria-hidden="true" />
              <span>选择目录</span>
            </button>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              aria-label="隔离分区"
              className="select-input"
              style={{ inlineSize: "auto" }}
              value={scopePartition}
              onChange={(e) => setScopePartition(e.target.value as "work" | "personal")}
            >
              <option value="work">工作区 (work)</option>
              <option value="personal">个人区 (personal)</option>
            </select>
            <select
              aria-label="默认执行器"
              className="select-input"
              style={{ inlineSize: "auto" }}
              value={defaultExecutorId}
              onChange={(e) => setDefaultExecutorId(e.target.value)}
            >
              {executors.map((ex) => (
                <option key={ex.executorId} value={ex.executorId}>
                  默认: {ex.displayName}
                </option>
              ))}
            </select>
            <button type="submit" className="btn btn-primary" style={{ marginInlineStart: "auto" }}>
              <FolderPlus size={14} aria-hidden="true" />
              <span>添加项目</span>
            </button>
          </div>
        </form>

        <section className="panel">
          <h2 className="section-label">已注册项目 ({projects.length})</h2>
          {projects.length === 0 ? (
            <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "12.5px" }}>
              还没有绑定本地仓库。添加 Git 仓库后，多任务写入会自动通过 Git Worktree 隔离。
            </p>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">名称</th>
                  <th scope="col">路径</th>
                  <th scope="col">Git / 默认分支</th>
                  <th scope="col">分区</th>
                  <th scope="col">默认执行器</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => (
                  <tr key={p.id}>
                    <td style={{ fontWeight: 500 }}>{p.name}</td>
                    <td className="mono" style={{ color: "var(--text-secondary)" }}>
                      {p.rootPath}
                    </td>
                    <td className="mono">{p.isGitRepo ? p.defaultBranch ?? "git" : "非 Git"}</td>
                    <td>
                      <span className="badge">{p.scopePartition}</span>
                    </td>
                    <td className="mono">{p.defaultExecutorId}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={async () => {
                          await client.deleteProject(p.id);
                          await onChanged();
                        }}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        <span>移除</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}

interface SettingsViewProps {
  client: HarnessApiClient;
  executors: ExecutorConfig[];
  defaultIde: "cursor" | "vscode" | "antigravity" | "zed" | "finder";
  onChangeDefaultIde: (ide: "cursor" | "vscode" | "antigravity" | "zed" | "finder") => void;
  onChanged: () => Promise<void>;
}

export function SettingsView({
  client,
  executors,
  defaultIde,
  onChangeDefaultIde,
  onChanged,
}: SettingsViewProps) {
  const [healthMap, setHealthMap] = useState<Record<string, any>>({});
  const [checking, setChecking] = useState<string | null>(null);

  const checkOne = async (id: string) => {
    setChecking(id);
    try {
      const res = await client.checkExecutorHealth(id);
      setHealthMap((prev) => ({ ...prev, [id]: res.health }));
    } catch (err: any) {
      setHealthMap((prev) => ({ ...prev, [id]: { available: false, error: err?.message ?? String(err) } }));
    } finally {
      setChecking(null);
    }
  };

  return (
    <div className="workspace-scroll">
      <div className="content-wide">
        <section className="panel">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBlockEnd: 12 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: "14px" }}>执行器能力矩阵与体检</h2>
              <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "var(--text-secondary)" }}>
                所有能力按实测结果显式声明，未验证能力保持保守策略。
              </p>
            </div>
          </div>

          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">执行器</th>
                <th scope="col">验证级别</th>
                <th scope="col">能力声明</th>
                <th scope="col">并发上限</th>
                <th scope="col">体检状态</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {executors.map((ex) => {
                const h = healthMap[ex.executorId];
                const caps = ex.capabilities;
                return (
                  <tr key={ex.executorId}>
                    <td>
                      <div style={{ fontWeight: 500 }}>{ex.displayName}</div>
                      <div className="mono" style={{ color: "var(--text-muted)" }}>
                        {ex.executorId}
                      </div>
                    </td>
                    <td>
                      <span
                        className={`badge ${
                          caps.verifiedLevel === "verified"
                            ? "emerald"
                            : caps.verifiedLevel === "experimental"
                              ? "amber"
                              : ""
                        }`}
                      >
                        {caps.verifiedLevel}
                      </span>
                    </td>
                    <td>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                        {caps.worktreeWrite && <span className="badge">Worktree写</span>}
                        {caps.approvalGate && <span className="badge emerald">审批拦截</span>}
                        {caps.cooperativeCancel && <span className="badge">协作取消</span>}
                        {caps.sessionResume && <span className="badge">会话恢复</span>}
                        {caps.structuredOutput && <span className="badge accent">结构化JSON</span>}
                      </div>
                    </td>
                    <td>
                      <input
                        aria-label={`${ex.executorId} 最大并发`}
                        type="number"
                        min={1}
                        max={8}
                        className="text-input mono"
                        style={{ inlineSize: 64 }}
                        value={ex.maxConcurrency}
                        onChange={async (e) => {
                          const v = Number(e.target.value);
                          if (v >= 1 && v <= 8) {
                            await client.updateExecutor(ex.executorId, { maxConcurrency: v });
                            await onChanged();
                          }
                        }}
                      />
                    </td>
                    <td style={{ fontSize: "12px", maxInlineSize: 240 }}>
                      {h ? (
                        <div style={{ color: h.available ? "var(--emerald)" : "var(--rose)" }}>
                          <div>{h.available ? `可用 · ${h.version ?? ""} ${h.authSummary ?? ""}` : h.error}</div>
                          {h.quotaSummary && (
                            <pre className="mono" style={{ margin: "4px 0 0", whiteSpace: "pre-wrap", color: "var(--text-secondary)" }}>
                              {h.quotaSummary}
                            </pre>
                          )}
                        </div>
                      ) : (
                        <span style={{ color: "var(--text-muted)" }}>未检测</span>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn"
                        disabled={checking === ex.executorId}
                        onClick={() => void checkOne(ex.executorId)}
                      >
                        <HeartPulse size={13} aria-hidden="true" />
                        <span>{checking === ex.executorId ? "检测中" : "体检"}</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>

        <section className="panel" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
          <div>
            <h2 style={{ margin: 0, fontSize: "14px" }}>本地 IDE 交接与数据主权</h2>
            <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "var(--text-secondary)" }}>
              本地数据目录：<span className="mono">{client.connection.dataDir}</span>
            </p>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <label htmlFor="default-ide-select" style={{ fontSize: "12.5px", color: "var(--text-secondary)" }}>
              默认 IDE
            </label>
            <select
              id="default-ide-select"
              className="select-input"
              style={{ inlineSize: "auto" }}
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
            <button type="button" className="btn" onClick={() => void window.harnessDesktop?.openDataDir()}>
              <FolderOpen size={14} aria-hidden="true" />
              <span>打开数据目录</span>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
