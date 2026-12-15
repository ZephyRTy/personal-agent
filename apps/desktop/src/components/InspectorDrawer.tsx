import type { TaskDetailPayload } from "../lib/client.ts";

interface InspectorDrawerProps {
  detail: TaskDetailPayload | null;
}

export function InspectorDrawer({ detail }: InspectorDrawerProps) {
  if (!detail) {
    return (
      <aside className="inspector" aria-label="任务档案与证据抽屉">
        <div className="workspace-header">
          <span className="brand-label">档案与证据</span>
        </div>
        <div className="inspector-scroll">
          <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-muted)" }}>
            选中左侧任意任务后，这里展示其独立任务档案、基线分支、原子产物与验收状态。
          </p>
        </div>
      </aside>
    );
  }

  const { task, artifacts, snapshots } = detail;
  const latestSnap = snapshots[0] ?? null;

  return (
    <aside className="inspector" aria-label="任务档案与证据抽屉">
      <div className="workspace-header">
        <span className="brand-label">独立任务档案</span>
        <span className="badge mono">lease v{task.leaseVersion}</span>
      </div>
      <div className="inspector-scroll">
        <section>
          <h2 className="section-label">原始目标</h2>
          <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-primary)" }}>{task.goal}</p>
        </section>

        <section>
          <h2 className="section-label">工作区与基线</h2>
          <div className="kv-list">
            <div className="kv-row">
              <span style={{ color: "var(--text-muted)" }}>权限档位</span>
              <span className="mono">{task.permLevel}</span>
            </div>
            <div className="kv-row">
              <span style={{ color: "var(--text-muted)" }}>目标分支</span>
              <span className="mono">{task.targetBranch ?? "—"}</span>
            </div>
            <div className="kv-row">
              <span style={{ color: "var(--text-muted)" }}>基线提交</span>
              <span className="mono">{task.baseCommit ? task.baseCommit.slice(0, 10) : "—"}</span>
            </div>
            <div className="kv-row">
              <span style={{ color: "var(--text-muted)" }}>最新候选树</span>
              <span className="mono">{latestSnap ? latestSnap.candidateTreeHash.slice(0, 10) : "—"}</span>
            </div>
          </div>
        </section>

        <section>
          <h2 className="section-label">已落盘产物 ({artifacts.length})</h2>
          {artifacts.length === 0 ? (
            <p style={{ margin: 0, fontSize: "12px", color: "var(--text-muted)" }}>暂无归档产物。</p>
          ) : (
            <ul className="task-list" role="list">
              {artifacts.map((art) => (
                <li
                  key={art.id}
                  style={{
                    padding: "6px 8px",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg-elevated)",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: "12px" }}>
                    <span className="mono">{art.artifactType}</span>
                    <span className="mono" style={{ color: "var(--text-muted)" }}>
                      v{art.version}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                    sha256:{art.sha256.slice(0, 12)} · {art.sizeBytes}B
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h2 className="section-label">长期记忆与证据（v0.2）</h2>
          <p style={{ margin: 0, fontSize: "12px", color: "var(--text-muted)" }}>
            v0.1 专注任务可靠性与产物落盘；v0.2 上线后此处直接呈现可溯源决策与引用原文。
          </p>
        </section>
      </div>
    </aside>
  );
}
