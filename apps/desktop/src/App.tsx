import { useCallback, useEffect, useRef, useState } from "react";
import type { ExecutorConfig, PermissionDecision, Project, Task } from "@personal-agent/shared";
import { ChangesPanel } from "./components/ChangesPanel.tsx";
import { GlobalAssistantView, type GlobalFeedEntry } from "./components/GlobalAssistantView.tsx";
import { KanbanBoardView } from "./components/KanbanBoardView.tsx";
import { NewTaskCanvas } from "./components/NewTaskCanvas.tsx";
import { ProjectsSheet, SettingsSheet, type ThemePreference } from "./components/SettingsSheet.tsx";
import { Sidebar, type AppView } from "./components/Sidebar.tsx";
import { TaskWorkspace } from "./components/TaskWorkspace.tsx";
import { HarnessApiClient, type DaemonConnection, type TaskDetailPayload } from "./lib/client.ts";

async function resolveConnection(): Promise<DaemonConnection> {
  if (window.harnessDesktop) {
    return window.harnessDesktop.getConnection();
  }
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

  const [activeView, setActiveView] = useState<AppView>("new_task");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailPayload | null>(null);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);

  const [globalFeed, setGlobalFeed] = useState<GlobalFeedEntry[]>([]);
  const [streamLogs, setStreamLogs] = useState<Record<string, string[]>>({});

  const [theme, setTheme] = useState<ThemePreference>(() => {
    const saved = localStorage.getItem("harness.theme") as ThemePreference | null;
    return saved ?? "light";
  });
  const [defaultIde, setDefaultIde] = useState<"cursor" | "vscode" | "antigravity" | "zed" | "finder">(() => {
    return (localStorage.getItem("harness.ide") as any) ?? "cursor";
  });

  const initializedDefaultTask = useRef(false);

  // Sync light/dark theme preference cleanly onto :root
  useEffect(() => {
    localStorage.setItem("harness.theme", theme);
    const apply = () => {
      const dark =
        theme === "dark" ||
        (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.dataset.theme = dark ? "dark" : "light";
    };
    apply();
    if (theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
    return undefined;
  }, [theme]);

  useEffect(() => {
    localStorage.setItem("harness.ide", defaultIde);
  }, [defaultIde]);

  useEffect(() => {
    resolveConnection()
      .then((conn) => setClient(new HarnessApiClient(conn)))
      .catch((err) => setBootError(err?.message ?? String(err)));
  }, []);

  const refreshAll = useCallback(async (c: HarnessApiClient, currentTaskId: string | null) => {
    const [pRes, eRes, tRes] = await Promise.all([c.listProjects(), c.listExecutors(), c.listTasks()]);
    setProjects(pRes.projects);
    setExecutors(eRes.executors);
    setTasks(tRes.tasks);

    // Default open the most recently worked task on initial launch
    if (!initializedDefaultTask.current) {
      initializedDefaultTask.current = true;
      if (tRes.tasks.length > 0) {
        const recent = tRes.tasks[0];
        setSelectedTaskId(recent.id);
        setActiveView("task");
        const det = await c.getTaskDetail(recent.id).catch(() => null);
        setTaskDetail(det);
        if (det && (det.snapshots[0]?.changedFiles.length ?? 0) > 0) {
          setRightPanelOpen(true);
        }
        return;
      }
    }

    if (currentTaskId) {
      const det = await c.getTaskDetail(currentTaskId).catch(() => null);
      setTaskDetail(det);
    }
  }, []);

  useEffect(() => {
    if (!client) return;
    void refreshAll(client, selectedTaskId);

    client.connectWs({
      onConnectionChange: setOnline,
      onMessage: (msg) => {
        if (msg.type === "event") {
          void refreshAll(client, selectedTaskId);
        } else if (msg.type === "stream_delta") {
          const text =
            msg.channel === "text" || msg.channel === "thought" || msg.channel === "terminal"
              ? String(msg.data.text ?? "")
              : JSON.stringify(msg.data).slice(0, 180);
          if (!text.trim()) return;
          setStreamLogs((prev) => {
            const cur = prev[msg.taskId] ?? [];
            return { ...prev, [msg.taskId]: [...cur.slice(-200), text] };
          });
        }
      },
    });
    return () => client.disconnectWs();
  }, [client, selectedTaskId, refreshAll]);

  const handleSelectTask = useCallback(
    async (taskId: string) => {
      setSelectedTaskId(taskId);
      setActiveView("task");
      if (!client) return;
      const det = await client.getTaskDetail(taskId).catch(() => null);
      setTaskDetail(det);
      // Automatically open Right Changes Panel when entering a review-ready task with diffs
      setRightPanelOpen(Boolean(det && det.task.status === "ready_for_review" && (det.snapshots[0]?.changedFiles.length ?? 0) > 0));
    },
    [client]
  );

  const handleSubmitGlobal = useCallback(
    async (payload: { text: string; projectId?: string; executorId?: string; taskId?: string }) => {
      if (!client) return;
      const idempotencyKey = `global_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const result = await client.submitCommand({ idempotencyKey, ...payload });
      setGlobalFeed((prev) => [...prev, { id: idempotencyKey, inputText: payload.text, result }]);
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

  if (bootError) {
    return (
      <main style={{ padding: 48, maxInlineSize: 520, marginInline: "auto" }}>
        <h1 className="doc-title" style={{ marginBlockEnd: 10 }}>
          正在等待本地服务启动
        </h1>
        <p style={{ color: "var(--ink-secondary)" }}>{bootError}</p>
      </main>
    );
  }

  if (!client) {
    return (
      <main style={{ padding: 48, color: "var(--ink-muted)" }}>
        正在连接工作台…
      </main>
    );
  }

  const showRightPanel = activeView === "task" && rightPanelOpen && taskDetail !== null;
  const currentProject = taskDetail?.task.projectId
    ? projects.find((p) => p.id === taskDetail.task.projectId) ?? null
    : null;

  return (
    <div className={`app-shell ${showRightPanel ? "with-right-panel" : ""}`}>
      <Sidebar
        online={online}
        projects={projects}
        tasks={tasks}
        activeView={activeView}
        selectedTaskId={selectedTaskId}
        onSelectView={(v) => {
          setActiveView(v);
          if (v !== "task") setRightPanelOpen(false);
        }}
        onSelectTask={(id) => void handleSelectTask(id)}
      />

      <main className="main-canvas">
        {activeView === "new_task" && (
          <NewTaskCanvas
            client={client}
            projects={projects}
            executors={executors}
            onProjectsChanged={() => refreshAll(client, selectedTaskId)}
            onCreatedTask={async (newId) => {
              await refreshAll(client, newId);
              await handleSelectTask(newId);
            }}
          />
        )}

        {activeView === "task" && taskDetail && (
          <TaskWorkspace
            client={client}
            detail={taskDetail}
            project={currentProject}
            executors={executors}
            liveStreamLines={streamLogs[taskDetail.task.id] ?? []}
            rightPanelOpen={rightPanelOpen}
            defaultIde={defaultIde}
            onToggleRightPanel={(open) => setRightPanelOpen((prev) => (open !== undefined ? open : !prev))}
            onRefresh={() => refreshAll(client, taskDetail.task.id)}
            onResolveApproval={handleResolveApproval}
          />
        )}

        {activeView === "global" && (
          <GlobalAssistantView
            projects={projects}
            executors={executors}
            feed={globalFeed}
            onSubmitGlobal={handleSubmitGlobal}
            onOpenTask={(id) => void handleSelectTask(id)}
          />
        )}

        {activeView === "board" && (
          <KanbanBoardView
            projects={projects}
            tasks={tasks}
            onOpenTask={(id) => void handleSelectTask(id)}
            onNewTask={() => setActiveView("new_task")}
          />
        )}

        {activeView === "projects" && (
          <ProjectsSheet
            client={client}
            projects={projects}
            onChanged={() => refreshAll(client, selectedTaskId)}
          />
        )}

        {activeView === "settings" && (
          <SettingsSheet
            client={client}
            executors={executors}
            theme={theme}
            defaultIde={defaultIde}
            onChangeTheme={setTheme}
            onChangeDefaultIde={setDefaultIde}
            onChanged={() => refreshAll(client, selectedTaskId)}
          />
        )}
      </main>

      {showRightPanel && taskDetail && (
        <ChangesPanel
          client={client}
          detail={taskDetail}
          defaultIde={defaultIde}
          onClose={() => setRightPanelOpen(false)}
          onRefresh={() => refreshAll(client, taskDetail.task.id)}
        />
      )}
    </div>
  );
}
