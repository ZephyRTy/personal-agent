import { mergeCodexMessages } from "./lib/codex-messages.ts";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  CodexMessageSchema,
  type CodexMessage,
  createLatestRequestGuard,
  normalizePlanSteps,
  type ApprovalPolicy,
  type RunOptions,
  type ExecutorConfig,
  type PermissionDecision,
  type Project,
  type Task,
  type TaskPlanStep,
} from "@personal-agent/shared";
import { FileDiff, PanelLeftOpen } from "lucide-react";
import { CommandPalette } from "./components/CommandPalette.tsx";
import {
  ConfirmDestructiveDialog,
  type DestructiveDialogRequest,
} from "./components/ConfirmDestructiveDialog.tsx";
import { DiffPanel, type DiffSourceMode } from "./components/DiffPanel.tsx";
import { readRunDefaults, writeRunDefault } from "./lib/run-options.ts";
import { GlobalAssistantView, type AssistantSubmission, type GlobalFeedEntry } from "./components/GlobalAssistantView.tsx";
import { KanbanBoardView } from "./components/KanbanBoardView.tsx";
import { SettingsSheet, type ThemePreference } from "./components/SettingsSheet.tsx";
import { Sidebar, type AppView } from "./components/Sidebar.tsx";
import { TaskWorkspace } from "./components/TaskWorkspace.tsx";
import { ToastHost } from "./components/ToastHost.tsx";
import { HarnessApiClient, type DaemonConnection, type TaskDetailPayload } from "./lib/client.ts";
import { pushToast } from "./lib/toast.ts";
import { createWorkspaceRefresh } from "./lib/workspace-refresh.ts";

const STORAGE_ACTIVE_PROJECT = "harness.activeProjectId";
const STORAGE_LAST_TASK_MAP = "harness.lastTaskByProject";
const STORAGE_SIDEBAR_COLLAPSED = "harness.sidebarCollapsed";
const STORAGE_RIGHT_PANEL_WIDTH = "harness.rightPanelWidth";
const DEFAULT_RIGHT_PANEL_WIDTH = 440;
const MIN_RIGHT_PANEL_WIDTH = 360;
const MAX_RIGHT_PANEL_WIDTH = 1080;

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
  const [loadError, setLoadError] = useState("");

  const [projects, setProjects] = useState<Project[]>([]);
  const [executors, setExecutors] = useState<ExecutorConfig[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);

  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    return localStorage.getItem(STORAGE_ACTIVE_PROJECT) || null;
  });
  const [lastTaskByProject, setLastTaskByProject] = useState<Record<string, string>>(loadLastTaskMap);
  const [assistantScope, setAssistantScope] = useState<"project" | "all">("project");
  const [attachedTask, setAttachedTask] = useState<{ id: string; title: string; projectId: string | null } | null>(
    null
  );
  const [projectBanner, setProjectBanner] = useState<{ tone: "sage" | "amber"; text: string } | null>(null);
  const [destructiveDialog, setDestructiveDialog] = useState<DestructiveDialogRequest | null>(null);

  const [activeView, setActiveView] = useState<AppView>("assistant");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskDetail, setTaskDetail] = useState<TaskDetailPayload | null>(null);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  const [diffSourceMode, setDiffSourceMode] = useState<DiffSourceMode>("task");
  const [diffPanelWide, setDiffPanelWide] = useState(false);

  const [assistantFeed, setAssistantFeed] = useState<GlobalFeedEntry[]>([]);
  const [assistantDraftByScope, setAssistantDraftByScope] = useState<Record<string, string>>({});
  const [assistantExecutorByScope, setAssistantExecutorByScope] = useState<Record<string, string>>({});
  const [assistantModelByScope, setAssistantModelByScope] = useState<Record<string, string>>({});
  const [assistantEffortByScope, setAssistantEffortByScope] = useState<Record<string, string>>({});
  const [assistantApprovalPolicyByScope, setAssistantApprovalPolicyByScope] = useState<
    Record<string, ApprovalPolicy | "">
  >({});
  const [streamLogs, setStreamLogs] = useState<Record<string, string[]>>({});
  const [liveMessages, setLiveMessages] = useState<{ runId: string; items: CodexMessage[] }>();
  const [liveTextByRun, setLiveTextByRun] = useState<Record<string, string>>({});
  const [livePlanByTask, setLivePlanByTask] = useState<Record<string, TaskPlanStep[]>>({});
  const [draftByTask, setDraftByTask] = useState<Record<string, string>>({});

  const [runDefaults, setRunDefaults] = useState(() => readRunDefaults(localStorage));
  const [runOverrides, setRunOverrides] = useState<Record<string, Partial<RunOptions>>>({});
  const [theme, setTheme] = useState<ThemePreference>(() => {
    const saved = localStorage.getItem("harness.theme") as ThemePreference | null;
    return saved ?? "light";
  });
  const [defaultIde, setDefaultIde] = useState<"cursor" | "vscode" | "antigravity" | "zed" | "finder">(() => {
    return (localStorage.getItem("harness.ide") as any) ?? "cursor";
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    return localStorage.getItem(STORAGE_SIDEBAR_COLLAPSED) === "1";
  });
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(STORAGE_RIGHT_PANEL_WIDTH));
    if (Number.isFinite(saved) && saved >= MIN_RIGHT_PANEL_WIDTH && saved <= MAX_RIGHT_PANEL_WIDTH) {
      return saved;
    }
    return DEFAULT_RIGHT_PANEL_WIDTH;
  });
  const [paletteOpen, setPaletteOpen] = useState(false);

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
    localStorage.setItem(STORAGE_SIDEBAR_COLLAPSED, sidebarCollapsed ? "1" : "0");
  }, [sidebarCollapsed]);

  useEffect(() => {
    localStorage.setItem(STORAGE_RIGHT_PANEL_WIDTH, String(Math.round(rightPanelWidth)));
  }, [rightPanelWidth]);

  // Global keyboard shortcuts (⌘K command palette, ⌘\ sidebar, ⌘. changes panel, ⌘1/2/3 views)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "k" || e.code === "KeyK") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (e.key === "\\" || e.code === "Backslash") {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
        return;
      }
      if ((e.key === "." || e.code === "Period") && (activeProjectIdRef.current || taskDetail !== null)) {
        e.preventDefault();
        setRightPanelOpen((v) => !v);
        return;
      }
      if (e.key === "1") {
        e.preventDefault();
        setActiveView("assistant");
        return;
      }
      if (e.key === "2" && activeProjectIdRef.current) {
        e.preventDefault();
        setActiveView("board");
        return;
      }
      if (e.key === "3") {
        e.preventDefault();
        setActiveView("settings");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeView, taskDetail]);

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
    setDiffSourceMode("task");
    if (autoRightPanel) {
      setRightPanelOpen(
        Boolean(det && det.task.status === "ready_for_review" && (det.snapshots[0]?.changedFiles.length ?? 0) > 0)
      );
    }
  }, []);

  const refreshGeneration=useRef(0);
  const refreshAll = useCallback(
    async (c: HarnessApiClient, overrideTaskId?: string | null) => {
      const generation=++refreshGeneration.current;
      const [pRes, eRes, tRes] = await Promise.allSettled([c.listProjects(), c.listExecutors(), c.listTasks()]);
      if(generation!==refreshGeneration.current) return;
      const failed = [pRes, eRes, tRes].flatMap((r, i) =>
        r.status === "rejected" ? [(["项目", "执行器", "任务"])[i]] : []);
      setLoadError(failed.length ? failed.join("、") + "列表加载失败，请重试。" : "");
      if (eRes.status === "fulfilled") setExecutors(eRes.value.executors);
      if (tRes.status === "fulfilled") setTasks(tRes.value.tasks);
      if (pRes.status === "rejected") return;
      const { projects } = pRes.value;
      setProjects(projects);

      let resolvedProjectId = activeProjectIdRef.current;
      if (!resolvedProjectId || !projects.some((p) => p.id === resolvedProjectId)) {
        resolvedProjectId = projects[0]?.id ?? null;
        activeProjectIdRef.current = resolvedProjectId;
        setActiveProjectId(resolvedProjectId);
      }

      if (!initializedBoot.current) {
        initializedBoot.current = true;
        // Render cached options immediately. Failed discovery leaves the cache intact.
        const enabled = (eRes.status === "fulfilled" ? eRes.value.executors : []).filter(ex => ex.enabled &&
          ["agy-acp", "codex-exec", "direct-llm"].includes(ex.executorId));
        void Promise.allSettled(enabled.map(ex => c.refreshExecutorModels(ex.executorId)))
          .then(() => c.listExecutors()).then(({ executors }) => setExecutors(executors))
          .catch(() => undefined);
        if (resolvedProjectId && tRes.status === "fulfilled") {
          const pTasks = tRes.value.tasks.filter((t) => t.projectId === resolvedProjectId);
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
    const refresh = createWorkspaceRefresh(() => refreshAll(client));

    client.connectWs({
      onConnectionChange: online => { setOnline(online); refresh.connection(); },
      onMessage: (msg) => {
        if (msg.type === "replay_complete") refresh.replayed();
        if (msg.type === "event") {
          const { eventType, runId, taskId } = msg.event;
          if (eventType === "run_finished" && runId) {
            setLiveTextByRun((prev) => {
              if (!(runId in prev)) return prev;
              const next = { ...prev };
              delete next[runId];
              return next;
            });
            if (taskId) {
              setLivePlanByTask((prev) => {
                if (!(taskId in prev)) return prev;
                const next = { ...prev };
                delete next[taskId];
                return next;
              });
            }
          }
          refresh.event();
        } else if (msg.type === "stream_delta") {
          if (msg.channel === "plan") {
            const steps = normalizePlanSteps(msg.data.steps);
            if (steps.length > 0) {
              setLivePlanByTask((prev) => ({ ...prev, [msg.taskId]: steps }));
            }
            return;
          }
          if (msg.channel === "text" && msg.data.codexMessage) {
            const parsed = CodexMessageSchema.safeParse(msg.data.codexMessage);
            if (parsed.success && msg.taskId === selectedTaskIdRef.current) {
              setLiveMessages(prev => ({
                runId: msg.runId,
                items: mergeCodexMessages(prev?.runId === msg.runId ? prev.items : [], [parsed.data]),
              }));
            }
            return;
          }
          const rawText =
            msg.channel === "text" || msg.channel === "thought" || msg.channel === "terminal"
              ? String(msg.data.text ?? "")
              : JSON.stringify(msg.data).slice(0, 180);
          if (!rawText) return;

          if (msg.channel === "text") {
            setLiveTextByRun((prev) => ({
              ...prev,
              [msg.runId]: `${prev[msg.runId] ?? ""}${rawText}`,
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
    return () => {
      refresh.dispose();
      client.disconnectWs();
    };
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
      setAssistantScope("project");
      setAttachedTask(null);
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
    if (!window.harnessDesktop) throw new Error("请在桌面客户端中选择本地目录。");
    const picked = await window.harnessDesktop.pickDirectory();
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
    });

    activeProjectIdRef.current = created.project.id;
    setActiveProjectId(created.project.id);
    setAssistantScope("project");
    setAttachedTask(null);
    setSelectedTaskId(null);
    setTaskDetail(null);
    setRightPanelOpen(false);
    setActiveView("assistant");
    pushToast(
      created.project.isGitRepo ? "sage" : "amber",
      created.project.isGitRepo
        ? `已添加 Git 项目「${created.project.name}」（分支 ${created.project.defaultBranch ?? "HEAD"}），改动将在独立分支推进。`
        : `已添加普通目录「${created.project.name}」（非 Git），任务将直接在该目录内串行工作。`,
      5200
    );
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

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  // U04: Effective scope shared across assistant history hydration, sending, clearing, and drafts
  const effectiveAssistantScope: "project" | "all" =
    activeProject && assistantScope === "project" ? "project" : "all";
  const effectiveAssistantProjectId = effectiveAssistantScope === "project" && activeProject ? activeProject.id : null;
  const assistantScopeKey = effectiveAssistantProjectId ?? "__all__";

  // Hydrate persistent Super Assistant conversation history whenever client or effective assistant scope changes
  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    setAssistantFeed([]);
    client
      .listAssistantMessages(effectiveAssistantProjectId)
      .then((res) => {
        if (cancelled) return;
        const history: GlobalFeedEntry[] = res.messages.map((m) => ({
          id: m.id,
          inputText: m.inputText,
          fileNames:m.fileNames,
          scopeLabel: m.scopeLabel,
          status: "done",
          result: m.result,
          requestMeta: {
            projectId: m.projectId ?? undefined,
            runOptions: m.result.action === "disambiguation_required" ? m.result.runOptions : undefined,
          },
        }));
        // A command sent during hydration can already be in both the feed and the response.
        const savedIds = new Set(history.map((item) => item.id));
        setAssistantFeed((current) => [...history, ...current.filter((item) => !savedIds.has(item.id))]);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, effectiveAssistantProjectId]);

  // A lost response can leave a committed command behind. Keep its key with
  // the failed composer request even when navigating between project scopes.
  const failedDrafts = useRef(new Map<string, { key: string; signature: string }>());
  const handleClearAssistantFeed = useCallback(async () => {
    if (!client) return;
    await client.clearAssistantMessages(effectiveAssistantProjectId);
    failedDrafts.current.delete(effectiveAssistantProjectId ?? "__all__");
    setAssistantFeed([]);
  }, [client, effectiveAssistantProjectId]);

  const openDestructiveConfirm = useCallback(
    async (mode: "delete" | "discard", taskId: string) => {
      if (!client) return;
      const task = tasksRef.current.find((t) => t.id === taskId);
      if (!task) return;
      const projectName = task.projectId
        ? projectsRef.current.find((p) => p.id === task.projectId)?.name ?? null
        : null;
      setDestructiveDialog({
        mode,
        task,
        projectName,
        undelivered: null,
        loading: true,
        submitting: false,
        error: null,
      });
      try {
        const res = await client.getTaskUndelivered(taskId);
        setDestructiveDialog((prev) =>
          prev && prev.task.id === taskId && prev.mode === mode
            ? { ...prev, undelivered: res.undelivered, loading: false }
            : prev
        );
      } catch (err: any) {
        setDestructiveDialog((prev) =>
          prev && prev.task.id === taskId && prev.mode === mode
            ? { ...prev, loading: false, error: err?.message ?? String(err) }
            : prev
        );
      }
    },
    [client]
  );

  const handleConfirmDestructive = useCallback(async () => {
    if (!client || !destructiveDialog) return;
    const { mode, task } = destructiveDialog;
    setDestructiveDialog((prev) => (prev ? { ...prev, submitting: true, error: null } : null));
    try {
      if (mode === "delete") {
        await client.deleteTask(task.id, { confirmDiscard: true });
        if (selectedTaskIdRef.current === task.id) {
          setSelectedTaskId(null);
          setTaskDetail(null);
          setRightPanelOpen(false);
          setActiveView("assistant");
        }
        setAttachedTask((prev) => (prev?.id === task.id ? null : prev));
        setDestructiveDialog(null);
        await refreshAll(client, selectedTaskIdRef.current === task.id ? null : undefined);
      } else {
        await client.discardTask(task.id, { confirmDiscard: true });
        if (selectedTaskIdRef.current === task.id) {
          setRightPanelOpen(false);
        }
        setAttachedTask((prev) => (prev?.id === task.id ? null : prev));
        setDestructiveDialog(null);
        await refreshAll(client);
      }
    } catch (err: any) {
      setDestructiveDialog((prev) =>
        prev ? { ...prev, submitting: false, error: err?.message ?? String(err) } : null
      );
    }
  }, [client, destructiveDialog, refreshAll]);

  const handleSubmitAssistant = useCallback(
    async (payload: AssistantSubmission) => {
      if (!client) return false;
      const runOptions = payload.runOptions ?? runDefaults;
      const { scopeLabel, resolvedEntryId, previewKey, remainingDraft, text, attachments, ...meta } = payload;
      const requestMeta = { ...meta, runOptions };
      const scopeDraftKey = payload.projectId ?? "__all__";
      const failed = failedDrafts.current.get(scopeDraftKey);
      // Only composer sends include remainingDraft. The unsent tail of a batch
      // may change without changing the identity of its first pending item.
      const signature = remainingDraft === undefined ? undefined
        : JSON.stringify({ text, attachments, ...requestMeta });
      const retryKey = previewKey ?? (failed && signature === failed.signature ? failed.key : undefined);
      const idempotencyKey = retryKey ?? `assistant_${crypto.randomUUID()}`;

      // U01: Mark resolved disambiguation card immediately to prevent duplicate submissions
      setAssistantFeed((prev) => {
        if (retryKey && prev.some(item => item.id === retryKey)) return prev.map(item => item.id === retryKey
          ? { ...item, requestMeta, status: "pending", result: undefined, error: undefined } : item);
        const next = resolvedEntryId
          ? prev.map((item) => (item.id === resolvedEntryId ? { ...item, disambiguationResolved: true } : item))
          : prev;
        return [
          ...next,
          {
            id: idempotencyKey,
            inputText: payload.text,
            attachments: payload.attachments,
            scopeLabel,
            status: "pending",
            requestMeta,
          },
        ];
      });

      try {
        const result = await client.submitCommand({
          idempotencyKey,
          source: "assistant",
          scopeLabel,
          text, attachments, ...requestMeta,
        });
        setAssistantFeed((prev) =>
          prev.map((item) => (item.id === idempotencyKey ? { ...item, status: "done", result } : item))
        );
        if (failedDrafts.current.get(scopeDraftKey)?.key === idempotencyKey) {
          failedDrafts.current.delete(scopeDraftKey);
        }
        // U04: Never auto-attach composer to newly dispatched task (keep Super Assistant independent by default)
        await refreshAll(client).catch(err => setLoadError(String(err)));
        return true;
      } catch (err: any) {
        const msg = err?.message ?? String(err);
        setAssistantFeed((prev) =>
          prev.map((item) => (item.id === idempotencyKey ? { ...item, status: "error", error: msg } : item))
        );
        // U07: Restore draft if composer is currently empty so failed input can be edited & retried easily
        if (!resolvedEntryId) {
          if (signature) failedDrafts.current.set(scopeDraftKey, { key: idempotencyKey, signature });
          if (previewKey) setRunOverrides(prev => ({ ...prev, [scopeDraftKey]: runOptions }));
          setAssistantDraftByScope((prev) => (prev[scopeDraftKey] ? prev : { ...prev, [scopeDraftKey]: remainingDraft ?? payload.text }));
        }
        return false;
      }
    },
    [client, refreshAll, runDefaults]
  );

  const handleResolveApproval = useCallback(
    async (approvalId: string, runId: string, decision: PermissionDecision, reason?: string) => {
      if (!client) return;
      await client.resolveApproval(approvalId, { runId, decision, reason });
      await refreshAll(client);
    },
    [client, refreshAll]
  );

  const handleRefreshExecutorModels = useCallback(
    async (executorId: string) => {
      if (!client) return;
      await client.refreshExecutorModels(executorId);
      await refreshAll(client);
    },
    [client, refreshAll]
  );

  const handleChangeBrainProvider = useCallback(
    async (next: "auto" | "agy" | "direct-llm") => {
      if (!client) return;
      const directExec = executors.find((e) => e.executorId === "direct-llm");
      await client.updateExecutor("direct-llm", {
        config: {
          ...(directExec?.config ?? {}),
          assistantBrainProvider: next,
        },
      });
      await refreshAll(client);
      const label = next === "auto" ? "自动" : next === "agy" ? "AGY 订阅" : "DeepSeek";
      pushToast("sage", `主脑对话模型已切换为「${label}」`);
    },
    [client, executors, refreshAll]
  );

  const projectTasks = useMemo(
    () => (activeProject ? tasks.filter((t) => t.projectId === activeProject.id) : []),
    [tasks, activeProject]
  );

  // Clear explicit attached task if deleted/archived/cancelled or out of current scope
  const liveAttachedTask = useMemo(() => {
    if (!attachedTask) return null;
    if (effectiveAssistantScope === "all") return null;
    if (attachedTask.projectId && effectiveAssistantProjectId && attachedTask.projectId !== effectiveAssistantProjectId) {
      return null;
    }
    const latest = tasks.find((t) => t.id === attachedTask.id);
    if (!latest) return null;
    if (latest.status === "archived" || latest.status === "cancelled") return null;
    return { id: latest.id, title: latest.title };
  }, [attachedTask, tasks, effectiveAssistantScope, effectiveAssistantProjectId]);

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
      <main className="skeleton-canvas" aria-label="正在连接工作台">
        <div className="skeleton-line skeleton-line--title" />
        <div className="skeleton-line skeleton-line--meta" />
        <div className="skeleton-card" />
      </main>
    );
  }

  const activeTaskDetail =
    activeView === "task" && taskDetail && taskDetail.task.id === selectedTaskId ? taskDetail : null;
  const canOpenDiffPanel = Boolean(activeProject || activeTaskDetail);
  const showRightPanel = rightPanelOpen && canOpenDiffPanel;
  const taskProject = taskDetail?.task.projectId
    ? projects.find((p) => p.id === taskDetail.task.projectId) ?? activeProject
    : activeProject;

  const shellStyle = {
    "--right-panel-width": diffPanelWide ? "min(72vw, 1020px)" : `${rightPanelWidth}px`,
  } as CSSProperties;

  return (
    <div
      className={`app-shell ${showRightPanel ? "with-right-panel" : ""} ${diffPanelWide && showRightPanel ? "right-panel-wide" : ""} ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}
      style={shellStyle}
    >
      {!sidebarCollapsed && (
        <Sidebar
          online={online}
          connection={client.connection}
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
            if (v !== "task") setDiffSourceMode("workspace");
          }}
          onSelectTask={(id) => void handleSelectTask(id)}
          onCollapseSidebar={() => setSidebarCollapsed(true)}
          onOpenPalette={() => setPaletteOpen(true)}
        />
      )}

      <main className="main-canvas">
        {loadError && <div className="delivery-bar rose" role="alert">
          {loadError}
          <button type="button" className="btn" onClick={() => void refreshAll(client)}>重新加载</button>
        </div>}
        {activeView === "assistant" && (
          <GlobalAssistantView
            runDefaults={runDefaults}
            runOverrides={runOverrides[assistantScopeKey] ?? {}}
            onRunOverrides={value => setRunOverrides(prev => ({ ...prev, [assistantScopeKey]: value }))}
            client={client}
            activeProject={activeProject}
            projects={projects}
            tasks={tasks}
            executors={executors}
            scope={effectiveAssistantScope}
            onChangeScope={(next) => {
              setAssistantScope(next);
              setAttachedTask(null);
            }}
            draft={assistantDraftByScope[assistantScopeKey] ?? ""}
            onChangeDraft={(val) =>
              setAssistantDraftByScope((prev) => ({ ...prev, [assistantScopeKey]: val }))
            }
            executorId={assistantExecutorByScope[assistantScopeKey] ?? ""}
            modelId={assistantModelByScope[assistantScopeKey] ?? ""}
            reasoningEffort={assistantEffortByScope[assistantScopeKey] ?? ""}
            onChangeModelSelection={({ executorId: ex, modelId: m, reasoningEffort: ef }) => {
              setAssistantExecutorByScope((prev) => ({ ...prev, [assistantScopeKey]: ex }));
              setAssistantModelByScope((prev) => ({ ...prev, [assistantScopeKey]: m }));
              setAssistantEffortByScope((prev) => ({ ...prev, [assistantScopeKey]: ef }));
            }}
            approvalPolicy={assistantApprovalPolicyByScope[assistantScopeKey] ?? ""}
            onChangeApprovalPolicy={(val) =>
              setAssistantApprovalPolicyByScope((prev) => ({ ...prev, [assistantScopeKey]: val }))
            }
            onRefreshModels={handleRefreshExecutorModels}
            onChangeBrainProvider={handleChangeBrainProvider}
            feed={assistantFeed}
            attachedTask={liveAttachedTask}
            onAttachTask={(task) =>
              setAttachedTask({ id: task.id, title: task.title, projectId: task.projectId })
            }
            onDetachTask={() => setAttachedTask(null)}
            projectBanner={projectBanner}
            onDismissBanner={() => setProjectBanner(null)}
            onClearFeed={handleClearAssistantFeed}
            onAddProjectFolder={handleAddProjectFolder}
            onOpenSettings={() => setActiveView("settings")}
            onCancelPreview={async key => !!(await client?.cancelPreview(key))?.cancelled}
            onStopAssistant={async key => !!(await client?.stopAssistant(key))?.stopped}
            onSubmitAssistant={handleSubmitAssistant}
            onOpenTask={(id) => void handleSelectTask(id)}
          />
        )}

        {activeView === "task" && selectedTaskId && (!taskDetail || taskDetail.task.id !== selectedTaskId) && (
          <div className="skeleton-canvas" aria-label="正在加载子代理空间">
            <div className="skeleton-line skeleton-line--title" />
            <div className="skeleton-line skeleton-line--meta" />
            <div className="skeleton-card" />
            <div className="skeleton-line skeleton-line--body" />
            <div className="skeleton-line skeleton-line--body-short" />
          </div>
        )}

        {activeView === "task" && taskDetail && taskDetail.task.id === selectedTaskId && (
          <TaskWorkspace
            onOpenTask={(id)=>void handleSelectTask(id)}
            onFollow={async (text,contextNote)=>{
              if(!taskProject) return;
              await handleSubmitAssistant({projectId:taskProject.id,scopeLabel:taskProject.name,
                forceNewTask:true,text,contextNote,parent:taskDetail.task.id,
                deliveryMode:taskDetail.task.directRoot?"direct":"isolated",
                expectedBranch:taskDetail.task.directRoot?taskProject.currentBranch??"":undefined});
              setAttachedTask(null);
              setActiveView("assistant");
            }}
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
            liveMessages={liveMessages?.runId === taskDetail.task.activeRunId ? liveMessages?.items : undefined}
            liveAssistantText={liveTextByRun[taskDetail.task.activeRunId ?? ""] ?? ""}
            livePlanSteps={livePlanByTask[taskDetail.task.id]}
            rightPanelOpen={rightPanelOpen}
            defaultIde={defaultIde}
            onToggleRightPanel={(open) => {
              setDiffSourceMode("task");
              setRightPanelOpen((prev) => (open !== undefined ? open : !prev));
            }}
            onRefresh={() => refreshAll(client, taskDetail.task.id)}
            onRequestDiscard={() => void openDestructiveConfirm("discard", taskDetail.task.id)}
            onRequestDelete={() => void openDestructiveConfirm("delete", taskDetail.task.id)}
            onResolveApproval={handleResolveApproval}
            onRefreshModels={handleRefreshExecutorModels}
          />
        )}

        {activeView === "board" && (
          <KanbanBoardView
            activeProject={activeProject}
            tasks={projectTasks}
            onOpenTask={(id) => void handleSelectTask(id)}
            onRequestDeleteTask={(id) => void openDestructiveConfirm("delete", id)}
            onOpenAssistant={() => {
              setAttachedTask(null);
              setActiveView("assistant");
            }}
          />
        )}

        {activeView === "settings" && (
          <SettingsSheet
            runDefaults={runDefaults}
            onChangeRunDefault={(key, enabled) => {
              writeRunDefault(localStorage, key, enabled);
              setRunDefaults(prev => ({ ...prev, [key]: enabled }));
            }}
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

        {sidebarCollapsed && (
          <button
            type="button"
            className="icon-btn sidebar-expand-fab"
            title="展开左侧栏 (⌘\)"
            aria-label="展开左侧栏"
            onClick={() => setSidebarCollapsed(false)}
          >
            <PanelLeftOpen size={15} aria-hidden="true" />
          </button>
        )}
        {activeView !== "task" && canOpenDiffPanel && (
          <button
            type="button"
            className={`btn btn-ghost global-diff-toggle-fab ${showRightPanel ? "active" : ""}`}
            title="独立 Diff 面板 (⌘.)"
            aria-label={showRightPanel ? "收起 Diff 面板" : "打开 Diff 面板"}
            onClick={() => {
              setDiffSourceMode("workspace");
              setRightPanelOpen((v) => !v);
            }}
          >
            <FileDiff size={14} aria-hidden="true" />
            <span>{showRightPanel ? "收起 Diff" : "Diff"}</span>
          </button>
        )}
      </main>

      {showRightPanel && (
        <DiffPanel
          client={client}
          activeProject={taskProject ?? activeProject}
          taskDetail={activeTaskDetail}
          sourceMode={activeTaskDetail ? diffSourceMode : "workspace"}
          onChangeSourceMode={setDiffSourceMode}
          defaultIde={defaultIde}
          isWide={diffPanelWide}
          onToggleWide={() => setDiffPanelWide((v) => !v)}
          onClose={() => {
            setRightPanelOpen(false);
            setDiffPanelWide(false);
          }}
          onRefreshTask={activeTaskDetail ? () => refreshAll(client, activeTaskDetail.task.id) : undefined}
          onResize={(nextWidth) => {
            setDiffPanelWide(false);
            const maxW = Math.min(MAX_RIGHT_PANEL_WIDTH, Math.round(window.innerWidth * 0.78));
            setRightPanelWidth(Math.min(maxW, Math.max(MIN_RIGHT_PANEL_WIDTH, nextWidth)));
          }}
          onResetWidth={() => {
            setDiffPanelWide(false);
            setRightPanelWidth(DEFAULT_RIGHT_PANEL_WIDTH);
          }}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        projects={projects}
        activeProject={activeProject}
        tasks={tasks}
        activeView={activeView}
        canToggleRightPanel={canOpenDiffPanel}
        sidebarCollapsed={sidebarCollapsed}
        theme={theme}
        onSelectProject={(pid) => void handleSelectProject(pid)}
        onSelectTask={(id) => void handleSelectTask(id)}
        onSelectView={(v) => {
          setActiveView(v);
          if (v !== "task") setDiffSourceMode("workspace");
        }}
        onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
        onToggleRightPanel={() => setRightPanelOpen((v) => !v)}
        onChangeTheme={setTheme}
      />

      <ConfirmDestructiveDialog
        request={destructiveDialog}
        onCancel={() => setDestructiveDialog(null)}
        onConfirm={() => void handleConfirmDestructive()}
        onInspectChanges={(taskId) => {
          setDestructiveDialog(null);
          void handleSelectTask(taskId).then(() => setRightPanelOpen(true));
        }}
      />

      <ToastHost />
    </div>
  );
}
