import { useCallback, useEffect, useMemo, useState } from "react";
import type { Approval, ExecutorConfig, PermissionDecision, Project, Task } from "@personal-agent/shared";
import { PanelRight } from "lucide-react";
import { CommandCenter, type CommandFeedEntry } from "./components/CommandCenter.tsx";
import { InspectorDrawer } from "./components/InspectorDrawer.tsx";
import { ProjectsView, SettingsView } from "./components/SettingsView.tsx";
import { TaskDetailView, type TaskDetailTab } from "./components/TaskDetailView.tsx";
import { TaskSidebar, type MainViewMode } from "./components/TaskSidebar.tsx";
import { HarnessApiClient, type DaemonConnection, type TaskDetailPayload } from "./lib/client.ts";

async function resolveConnection(): Promise<DaemonConnection> {
  if (window.harnessDesktop) {
    return window.harnessDesktop.getConnection();
  }
  // Browser-only dev fallback
  const params = new URLSearchParams(window.location.search);
  const baseUrl = params.get("baseUrl") ?? localStorage.getItem("harness.baseUrl") ?? "http://127.0.0.1:4789";
  const authToken = params.get("token") ?? localStorage.getItem("harness.token") ?? "";
  return {
    baseUrl,
    wsUrl: baseUrl.replace(/^http/, "ws") + "/ws",
    authToken,
    dataDir: "~/Library/Application Support/personal-agent-harness",
  };
}

export function App() {
  const [client, setClient] = useState<HarnessApiClient | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [online, setOnline] = useState(false);

  const [projects, setProjects] = useState<Project[]>([]);
  const [executors, setExecutors] = useState<ExecutorConfig[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedProjectFilter, setSelectedProjectFilter] = useState("");
  const [viewMode, setViewMode] = useState<MainViewMode>("command");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailPayload | null>(null);
  const [taskTab, setTaskTab] = useState<TaskDetailTab>("timeline");
  const [showInspector, setShowInspector] = useState(true);
  const [feed, setFeed] = useState<CommandFeedEntry[]>([]);
  const [streamLogs, setStreamLogs] = useState<Record<string, string[]>>({});
  const [pendingApprovals, setPendingApprovals] = useState<Approval[]>([]);
  const [defaultIde, setDefaultIde] = useState<"cursor" | "vscode" | "antigravity" | "zed" | "finder">("cursor");

  useEffect(() => {
    resolveConnection()
      .then((conn) => setClient(new HarnessApiClient(conn)))
      .catch((err) => setBootError(err?.message ?? String(err)));
  }, []);

  const refreshAll = useCallback(
    async (c: HarnessApiClient, currentTaskId: string | null) => {
      const [pRes, eRes, tRes] = await Promise.all([c.listProjects(), c.listExecutors(), c.listTasks()]);
      setProjects(pRes.projects);
      setExecutors(eRes.executors);
      setTasks(tRes.tasks);

      // Collect pending approvals across tasks in needs_input state
      const needsInput = tRes.tasks.filter((t) => t.status === "needs_input");
      if (needsInput.length > 0) {
        const details = await Promise.all(needsInput.map((t) => c.getTaskDetail(t.id)));
        const allPending = details.flatMap((d) => d.approvals.filter((a) => a.status === "pending"));
        setPendingApprovals(allPending);
      } else {
        setPendingApprovals([]);
      }

      if (currentTaskId) {
        const det = await c.getTaskDetail(currentTaskId).catch(() => null);
        setTaskDetail(det);
      }
    },
    []
  );

  useEffect(() => {
    if (!client) return;
    void refreshAll(client, selectedTaskId);

    client.connectWs({
      onConnectionChange: setOnline,
      onMessage: (msg) => {
        if (msg.type === "event") {
          void refreshAll(client, selectedTaskId);
        } else if (msg.type === "stream_delta") {
          const line =
            msg.channel === "text" || msg.channel === "thought" || msg.channel === "terminal"
              ? `[${msg.channel}] ${String(msg.data.text ?? "")}`
              : `[${msg.channel}] ${JSON.stringify(msg.data).slice(0, 220)}`;
          setStreamLogs((prev) => {
            const cur = prev[msg.taskId] ?? [];
            return { ...prev, [msg.taskId]: [...cur.slice(-300), line] };
          });
        }
      },
    });
    return () => client.disconnectWs();
  }, [client, selectedTaskId, refreshAll]);

  const handleOpenTask = useCallback(
    (taskId: string, initialTab: TaskDetailTab = "timeline") => {
      setSelectedTaskId(taskId);
      setTaskTab(initialTab);
      setViewMode("task");
      if (client) {
        void client.getTaskDetail(taskId).then(setTaskDetail);
      }
    },
    [client]
  );

  const handleSubmitCommand = useCallback(
    async (payload: { text: string; projectId?: string; executorId?: string; taskId?: string }) => {
      if (!client) return;
      const idempotencyKey = `ui_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const res = await client.submitCommand({ idempotencyKey, ...payload });
      setFeed((prev) => [
        ...prev,
        { id: idempotencyKey, inputText: payload.text, result: res, createdAt: new Date().toISOString() },
      ]);
      await refreshAll(client, selectedTaskId);
    },
    [client, selectedTaskId, refreshAll]
  );

  const handleResolveApproval = useCallback(
    async (approvalId: string, runId: string, decision: PermissionDecision) => {
      if (!client) return;
      await client.resolveApproval(approvalId, { runId, decision });
      await refreshAll(client, selectedTaskId);
    },
    [client, selectedTaskId, refreshAll]
  );

  const headerTitle = useMemo(() => {
    if (viewMode === "command") return "主指挥对话台";
    if (viewMode === "projects") return "本地项目管理";
    if (viewMode === "settings") return "执行器与安全设置";
    return taskDetail?.task.title ?? "任务详情";
  }, [viewMode, taskDetail?.task.title]);

  if (bootError) {
    return (
      <main style={{ padding: 32 }}>
        <h1>无法连接本地 Core Daemon</h1>
        <p>{bootError}</p>
      </main>
    );
  }

  if (!client) {
    return (
      <main style={{ padding: 32, color: "var(--text-secondary)" }}>
        正在连接本地 Core Daemon…
      </main>
    );
  }

  return (
    <div className={`workbench-shell ${showInspector && viewMode === "task" ? "with-inspector" : ""}`}>
      <TaskSidebar
        online={online}
        projects={projects}
        selectedProjectFilter={selectedProjectFilter}
        onSelectProjectFilter={setSelectedProjectFilter}
        tasks={tasks}
        selectedTaskId={selectedTaskId}
        viewMode={viewMode}
        onSelectTask={(id) => handleOpenTask(id, "timeline")}
        onChangeView={setViewMode}
      />

      <main className="main-pane">
        <header className="workspace-header">
          <h1 className="workspace-title">{headerTitle}</h1>
          <div className="workspace-header-actions">
            {viewMode === "task" && taskDetail && (
              <>
                <span className={`badge ${taskDetail.task.status === "needs_input" ? "amber" : ""}`}>
                  {taskDetail.task.status}
                </span>
                <button
                  type="button"
                  className="btn"
                  aria-pressed={showInspector}
                  onClick={() => setShowInspector((s) => !s)}
                >
                  <PanelRight size={14} aria-hidden="true" />
                  <span>档案抽屉</span>
                </button>
              </>
            )}
          </div>
        </header>

        {viewMode === "command" && (
          <CommandCenter
            projects={projects}
            executors={executors}
            tasks={tasks}
            pendingApprovals={pendingApprovals}
            feed={feed}
            onSubmitCommand={handleSubmitCommand}
            onResolveApproval={handleResolveApproval}
            onOpenTask={handleOpenTask}
          />
        )}

        {viewMode === "task" && taskDetail && (
          <TaskDetailView
            client={client}
            detail={taskDetail}
            executors={executors}
            activeTab={taskTab}
            liveStreamLines={streamLogs[taskDetail.task.id] ?? []}
            defaultIde={defaultIde}
            onChangeTab={setTaskTab}
            onRefresh={() => refreshAll(client, taskDetail.task.id)}
            onResolveApproval={handleResolveApproval}
          />
        )}

        {viewMode === "projects" && (
          <ProjectsView
            client={client}
            projects={projects}
            executors={executors}
            onChanged={() => refreshAll(client, selectedTaskId)}
          />
        )}

        {viewMode === "settings" && (
          <SettingsView
            client={client}
            executors={executors}
            defaultIde={defaultIde}
            onChangeDefaultIde={setDefaultIde}
            onChanged={() => refreshAll(client, selectedTaskId)}
          />
        )}
      </main>

      {showInspector && viewMode === "task" && <InspectorDrawer detail={taskDetail} />}
    </div>
  );
}
