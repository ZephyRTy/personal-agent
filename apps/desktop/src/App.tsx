import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createLatestRequestGuard,
  type ExecutorConfig,
  type PermissionDecision,
  type Project,
  type Task,
} from "@personal-agent/shared";
import { ChangesPanel } from "./components/ChangesPanel.tsx";
import { GlobalAssistantView, type GlobalFeedEntry } from "./components/GlobalAssistantView.tsx";
import { KanbanBoardView } from "./components/KanbanBoardView.tsx";
import { SettingsSheet, type ThemePreference } from "./components/SettingsSheet.tsx";
import { Sidebar, type AppView } from "./components/Sidebar.tsx";
import { TaskWorkspace } from "./components/TaskWorkspace.tsx";
import { HarnessApiClient, type DaemonConnection, type TaskDetailPayload } from "./lib/client.ts";

const STORAGE_ACTIVE_PROJECT = "harness.activeProjectId";
const STORAGE_LAST_TASK_MAP = "harness.lastTaskByProject";

function loadLastTaskMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_LAST_TASK_MAP);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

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

  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    return localStorage.getItem(STORAGE_ACTIVE_PROJECT) || null;
  });
  const [lastTaskByProject, setLastTaskByProject] = useState<Record<string, string>>(loadLastTaskMap);
  const [attachedTaskByProject, setAttachedTaskByProject] = useState<
    Record<string, { id: string; title: string } | null>
  >({});

  const [activeView, setActiveView] = useState<AppView>("assistant");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailPayload | null>(null);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);

  const [assistantFeed, setAssistantFeed] = useState<GlobalFeedEntry[]>([]);
  const [streamLogs, setStreamLogs] = useState<Record<string, string[]>>({});
  const [liveAssistantText, setLiveAssistantText] = useState<Record<string, string>>({});
  const [draftByTask, setDraftByTask] = useState<Record<string, string>>({});

  const [theme, setTheme] = useState<ThemePreference>(() => {
    const saved = localStorage.getItem("harness.theme") as ThemePreference | null;
    return saved ?? "light";
  });
  const [defaultIde, setDefaultIde] = useState<"cursor" | "vscode" | "antigravity" | "zed" | "finder">(() => {
    return (localStorage.getItem("harness.ide") as any) ?? "cursor";
  });

  const initializedBoot = useRef(false);
  const taskDetailGuard = useRef(createLatestRequestGuard<string>());
  const selectedTaskIdRef = useRef<string | null>(selectedTaskId);
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  const lastTaskByProjectRef = useRef<Record<string, string>>(lastTaskByProject);
  const tasksRef = useRef<Task[]>(tasks);
  const projectsRef = useRef<Project[]>(projects);

  useEffect(() => {
    selectedTaskIdRef.current = selectedTaskId;
  }, [selectedTaskId]);

  useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
    if (activeProjectId) {
      localStorage.setItem(STORAGE_ACTIVE_PROJECT, activeProjectId);
    } else {
      localStorage.removeItem(STORAGE_ACTIVE_PROJECT);
    }
  }, [activeProjectId]);

  useEffect(() => {
    lastTaskByProjectRef.current = lastTaskByProject;
    try {
      localStorage.setItem(STORAGE_LAST_TASK_MAP, JSON.stringify(lastTaskByProject));
    } catch {
      // ignore storage quota errors
    }
  }, [lastTaskByProject]);

  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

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

  const openTaskDetail = useCallback(async (c: HarnessApiClient, taskId: string, autoRightPanel: boolean) => {
    const token = taskDetailGuard.current.begin(taskId);
    selectedTaskIdRef.current = taskId;
    setSelectedTaskId(taskId);
    setActiveView("task");
    // CR-08: Immediately clear mismatched detail so user never sees or acts on stale task while switching
    setTaskDetail((prev) => (prev?.task.id === taskId ? prev : null));
    const det = await c.getTaskDetail(taskId).catch(() => null);
    if (!taskDetailGuard.current.isCurrent(token)) {
      return;
    }
    setTaskDetail(det);
    if (autoRightPanel) {
      setRightPanelOpen(
        Boolean(det && det.task.status === "ready_for_review" && (det.snapshots[0]?.changedFiles.length ?? 0) > 0)
      );
    }
  }, []);

  const refreshAll = useCallback(
    async (c: HarnessApiClient, overrideTaskId?: string | null) => {
      const [pRes, eRes, tRes] = await Promise.all([c.listProjects(), c.listExecutors(), c.listTasks()]);
      setProjects(pRes.projects);
      setExecutors(eRes.executors);
      setTasks(tRes.tasks);

      let resolvedProjectId = activeProjectIdRef.current;
      if (!resolvedProjectId || !pRes.projects.some((p) => p.id === resolvedProjectId)) {
        resolvedProjectId = pRes.projects[0]?.id ?? null;
        activeProjectIdRef.current = resolvedProjectId;
        setActiveProjectId(resolvedProjectId);
      }

      if (!initializedBoot.current) {
        initializedBoot.current = true;
        if (resolvedProjectId) {
          const pTasks = tRes.tasks.filter((t) => t.projectId === resolvedProjectId);
          const rememberedId = lastTaskByProjectRef.current[resolvedProjectId];
          const target = pTasks.find((t) => t.id === rememberedId) ?? null;
          if (target) {
            await openTaskDetail(c, target.id, true);
            return;
          }
        }
        taskDetailGuard.current.setActiveKey(null);
        selectedTaskIdRef.current = null;
        setSelectedTaskId(null);
        setTaskDetail(null);
        setRightPanelOpen(false);
        setActiveView("assistant");
        return;
      }

      // CR-08: Background refresh callbacks (e.g. Verify on old task A finishing after switching to B)
      // MUST NEVER hijack `selectedTaskId` or overwrite `taskDetailGuard`!
      const currentSelectedId = selectedTaskIdRef.current;
      if (overrideTaskId !== undefined && overrideTaskId !== null && overrideTaskId !== currentSelectedId) {
        return;
      }
      const taskIdToReload = overrideTaskId === null ? null : currentSelectedId;
      if (taskIdToReload) {
        const token = taskDetailGuard.current.beginIfActive(taskIdToReload);
        if (!token) return;
        const det = await c.getTaskDetail(taskIdToReload).catch(() => null);
        // CR-08: Discard stale background refresh if user switched to another task mid-flight
        if (!taskDetailGuard.current.isCurrent(token)) {
          return;
        }
        setTaskDetail(det);
      }
    },
    [openTaskDetail]
  );

  // Connect WS once per client instance
  useEffect(() => {
    if (!client) return;
    void refreshAll(client);

    client.connectWs({
      onConnectionChange: setOnline,
      onMessage: (msg) => {
        if (msg.type === "event") {
          if (
            (msg.event.eventType === "run_started" || msg.event.eventType === "run_finished") &&
            msg.event.taskId
          ) {
            const tid = msg.event.taskId;
            setLiveAssistantText((prev) => {
              if (!(tid in prev)) return prev;
              const next = { ...prev };
              delete next[tid];
              return next;
            });
          }
          void refreshAll(client);
        } else if (msg.type === "stream_delta") {
          const rawText =
            msg.channel === "text" || msg.channel === "thought" || msg.channel === "terminal"
              ? String(msg.data.text ?? "")
              : JSON.stringify(msg.data).slice(0, 180);
          if (!rawText) return;

          if (msg.channel === "text") {
            setLiveAssistantText((prev) => ({
              ...prev,
              [msg.taskId]: `${prev[msg.taskId] ?? ""}${rawText}`,
            }));
          }

          if (rawText.trim()) {
            setStreamLogs((prev) => {
              const cur = prev[msg.taskId] ?? [];
              return { ...prev, [msg.taskId]: [...cur.slice(-200), rawText] };
            });
          }
        }
      },
    });
    return () => client.disconnectWs();
  }, [client, refreshAll]);

  const handleSelectTask = useCallback(
    async (taskId: string) => {
      const task = tasksRef.current.find((t) => t.id === taskId);
      if (task?.projectId) {
        if (task.projectId !== activeProjectIdRef.current) {
          activeProjectIdRef.current = task.projectId;
          setActiveProjectId(task.projectId);
        }
        setLastTaskByProject((prev) => ({ ...prev, [task.projectId!]: taskId }));
      }
      if (!client) {
        setSelectedTaskId(taskId);
        setActiveView("task");
        return;
      }
      await openTaskDetail(client, taskId, true);
    },
    [client, openTaskDetail]
  );

  const handleSelectProject = useCallback(
    async (projectId: string) => {
      activeProjectIdRef.current = projectId;
      setActiveProjectId(projectId);
      const pTasks = tasksRef.current.filter((t) => t.projectId === projectId);
      const rememberedId = lastTaskByProjectRef.current[projectId];
      const target = pTasks.find((t) => t.id === rememberedId) ?? pTasks[0] ?? null;

      if (target && client) {
        setLastTaskByProject((prev) => ({ ...prev, [projectId]: target.id }));
        await openTaskDetail(client, target.id, true);
      } else {
        setSelectedTaskId(null);
        setTaskDetail(null);
        setRightPanelOpen(false);
        setActiveView("assistant");
      }
    },
    [client, openTaskDetail]
  );

  const handleAddProjectFolder = useCallback(async () => {
    if (!client) return;
    const picked = await window.harnessDesktop?.pickDirectory();
    if (!picked) return;

    const existing = projectsRef.current.find((p) => p.rootPath === picked);
    if (existing) {
      await handleSelectProject(existing.id);
      return;
    }

    const name = picked.split("/").filter(Boolean).pop() ?? "project";
    const created = await client.createProject({
      name,
      rootPath: picked,
      scopePartition: "work",
      defaultExecutorId: "agy-acp",
      defaultPermLevel: "worktree_write",
    });

    activeProjectIdRef.current = created.project.id;
    setActiveProjectId(created.project.id);
    setSelectedTaskId(null);
    setTaskDetail(null);
    setRightPanelOpen(false);
    setActiveView("assistant");
    await refreshAll(client, null);
  }, [client, handleSelectProject, refreshAll]);

  const handleDeleteProject = useCallback(
    async (projectId: string) => {
      if (!client) return;
      await client.deleteProject(projectId);
      const wasActive = activeProjectIdRef.current === projectId;
      const remaining = projectsRef.current.filter((p) => p.id !== projectId);
      if (wasActive) {
        const nextProject = remaining[0] ?? null;
        activeProjectIdRef.current = nextProject?.id ?? null;
        setActiveProjectId(nextProject?.id ?? null);
        setSelectedTaskId(null);
        setTaskDetail(null);
        setRightPanelOpen(false);
        setActiveView("assistant");
      }
      await refreshAll(client, wasActive ? null : undefined);
    },
    [client, refreshAll]
  );

  // Hydrate persistent Super Assistant conversation history whenever client or active project changes
  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    client
      .listAssistantMessages(activeProjectId ?? null)
      .then((res) => {
        if (cancelled) return;
        setAssistantFeed(
          res.messages.map((m) => ({
            id: m.id,
            inputText: m.inputText,
            scopeLabel: m.scopeLabel,
            status: "done",
            result: m.result,
          }))
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, activeProjectId]);

  const handleClearAssistantFeed = useCallback(async () => {
    if (!client) return;
    await client.clearAssistantMessages(activeProjectIdRef.current ?? null);
    setAssistantFeed([]);
  }, [client]);

  const handleDeleteTask = useCallback(
    async (taskId: string) => {
      if (!client) return;
      await client.deleteTask(taskId);
      if (selectedTaskIdRef.current === taskId) {
        setSelectedTaskId(null);
        setTaskDetail(null);
        setRightPanelOpen(false);
        setActiveView("assistant");
      }
      await refreshAll(client, selectedTaskIdRef.current === taskId ? null : undefined);
    },
    [client, refreshAll]
  );

  const handleCompleteTask = useCallback(
    async (taskId: string) => {
      if (!client) return;
      await client.completeTask(taskId);
      await refreshAll(client);
    },
    [client, refreshAll]
  );

  const handleSubmitAssistant = useCallback(
    async (payload: {
      text: string;
      projectId?: string;
      executorId?: string;
      taskId?: string;
      permLevel?: "read_only" | "worktree_write";
      forceNewTask?: boolean;
      scopeLabel: string;
    }) => {
      if (!client) return;
      const idempotencyKey = `assistant_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const { scopeLabel, ...cmdPayload } = payload;

      // Optimistically append user message + thinking indicator immediately (0ms perceived latency)
      setAssistantFeed((prev) => [
        ...prev,
        { id: idempotencyKey, inputText: payload.text, scopeLabel, status: "pending" },
      ]);

      try {
        const result = await client.submitCommand({
          idempotencyKey,
          source: "assistant",
          scopeLabel,
          ...cmdPayload,
        });
        setAssistantFeed((prev) =>
          prev.map((item) => (item.id === idempotencyKey ? { ...item, status: "done", result } : item))
        );

        // Auto-attach Super Assistant composer to the dispatched/supplemented subagent so follow-ups don't spawn duplicates
        const scopeKey = payload.projectId ?? activeProjectIdRef.current ?? "__global__";
        if (result.action === "task_created") {
          setAttachedTaskByProject((prev) => ({
            ...prev,
            [scopeKey]: { id: result.task.id, title: result.task.title },
          }));
        } else if (result.action === "task_appended") {
          const matched = tasksRef.current.find((t) => t.id === result.taskId);
          if (matched) {
            setAttachedTaskByProject((prev) => ({
              ...prev,
              [scopeKey]: { id: matched.id, title: matched.title },
            }));
          }
        }

        await refreshAll(client);
      } catch (err: any) {
        const msg = err?.message ?? String(err);
        setAssistantFeed((prev) =>
          prev.map((item) => (item.id === idempotencyKey ? { ...item, status: "error", error: msg } : item))
        );
      }
    },
    [client, refreshAll]
  );

  const handleResolveApproval = useCallback(
    async (approvalId: string, runId: string, decision: PermissionDecision) => {
      if (!client) return;
      await client.resolveApproval(approvalId, { runId, decision });
      await refreshAll(client);
    },
    [client, refreshAll]
  );

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  const projectTasks = useMemo(
    () => (activeProject ? tasks.filter((t) => t.projectId === activeProject.id) : []),
    [tasks, activeProject]
  );

  const scopeKey = activeProject?.id ?? "__global__";
  const rawAttached = attachedTaskByProject[scopeKey] ?? null;
  // Clear attached task reference if the task has already been archived or cancelled
  const attachedTask = useMemo(() => {
    if (!rawAttached) return null;
    const latest = tasks.find((t) => t.id === rawAttached.id);
    if (!latest) return rawAttached;
    if (latest.status === "archived" || latest.status === "cancelled") return null;
    return { id: latest.id, title: latest.title };
  }, [rawAttached, tasks]);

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
  const taskProject = taskDetail?.task.projectId
    ? projects.find((p) => p.id === taskDetail.task.projectId) ?? activeProject
    : activeProject;

  return (
    <div className={`app-shell ${showRightPanel ? "with-right-panel" : ""}`}>
      <Sidebar
        online={online}
        projects={projects}
        activeProject={activeProject}
        allTasks={tasks}
        projectTasks={projectTasks}
        activeView={activeView}
        selectedTaskId={selectedTaskId}
        onSelectProject={(pid) => void handleSelectProject(pid)}
        onAddProjectFolder={handleAddProjectFolder}
        onSelectView={(v) => {
          setActiveView(v);
          if (v !== "task") setRightPanelOpen(false);
        }}
        onSelectTask={(id) => void handleSelectTask(id)}
      />

      <main className="main-canvas">
        {activeView === "assistant" && (
          <GlobalAssistantView
            activeProject={activeProject}
            projects={projects}
            executors={executors}
            feed={assistantFeed}
            attachedTask={attachedTask}
            onDetachTask={() =>
              setAttachedTaskByProject((prev) => ({
                ...prev,
                [scopeKey]: null,
              }))
            }
            onClearFeed={handleClearAssistantFeed}
            onAddProjectFolder={handleAddProjectFolder}
            onSubmitAssistant={handleSubmitAssistant}
            onOpenTask={(id) => void handleSelectTask(id)}
          />
        )}

        {activeView === "task" && selectedTaskId && (!taskDetail || taskDetail.task.id !== selectedTaskId) && (
          <div style={{ padding: 48, color: "var(--ink-muted)", fontSize: "13.5px" }}>
            正在加载子代理空间…
          </div>
        )}

        {activeView === "task" && taskDetail && taskDetail.task.id === selectedTaskId && (
          <TaskWorkspace
            key={taskDetail.task.id}
            client={client}
            detail={taskDetail}
            project={taskProject}
            executors={executors}
            draft={draftByTask[taskDetail.task.id] ?? ""}
            onChangeDraft={(val) =>
              setDraftByTask((prev) => ({
                ...prev,
                [taskDetail.task.id]: val,
              }))
            }
            liveStreamLines={streamLogs[taskDetail.task.id] ?? []}
            liveAssistantText={liveAssistantText[taskDetail.task.id] ?? ""}
            rightPanelOpen={rightPanelOpen}
            defaultIde={defaultIde}
            onToggleRightPanel={(open) => setRightPanelOpen((prev) => (open !== undefined ? open : !prev))}
            onRefresh={() => refreshAll(client, taskDetail.task.id)}
            onDeleted={() => handleDeleteTask(taskDetail.task.id)}
            onResolveApproval={handleResolveApproval}
          />
        )}

        {activeView === "board" && (
          <KanbanBoardView
            activeProject={activeProject}
            tasks={projectTasks}
            onOpenTask={(id) => void handleSelectTask(id)}
            onCompleteTask={(id) => void handleCompleteTask(id)}
            onDeleteTask={(id) => void handleDeleteTask(id)}
            onOpenAssistant={() => {
              setAttachedTaskByProject((prev) => ({ ...prev, [scopeKey]: null }));
              setActiveView("assistant");
            }}
          />
        )}

        {activeView === "settings" && (
          <SettingsSheet
            client={client}
            projects={projects}
            activeProjectId={activeProject?.id ?? null}
            executors={executors}
            theme={theme}
            defaultIde={defaultIde}
            onChangeTheme={setTheme}
            onChangeDefaultIde={setDefaultIde}
            onAddProjectFolder={handleAddProjectFolder}
            onSelectProject={(pid) => void handleSelectProject(pid)}
            onDeleteProject={handleDeleteProject}
            onChanged={() => refreshAll(client)}
          />
        )}
      </main>

      {showRightPanel && taskDetail && taskDetail.task.id === selectedTaskId && (
        <ChangesPanel
          key={taskDetail.task.id}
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
