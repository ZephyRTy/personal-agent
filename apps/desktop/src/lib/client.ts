import type {
  AppendTaskInput,
  Approval,
  ApprovalPolicy,
  Artifact,
  AssistantMessageRecord,
  CommandRouteResult,
  CreateProjectInput,
  ExecutorConfig,
  ExecutorModelCatalog,
  HandoffPreview,
  HarnessEvent,
  PermissionDecision,
  Project,
  ReviewSnapshot,
  Run,
  SubmitCommandInput,
  Task,
  TaskRecoveryInfo,
  UndeliveredSummary,
  UpdateProjectInput,
  VerificationStatus,
  WsServerMessage,
} from "@personal-agent/shared";

export interface QueuedSupplementItem {
  id: string;
  text: string;
  executorId?: string;
  modelId?: string;
  permLevelOverride?: "read_only" | "worktree_write";
  createdAt: string;
}

export interface DaemonConnection {
  baseUrl: string;
  wsUrl: string;
  authToken: string;
  dataDir: string;
  userDataDir?: string;
  port?: number;
  pid?: number;
  fingerprint?: string;
  instanceLabel?: string;
  commitSha?: string;
}

function displayTask(task: Task, delivery = task.latestResult?.delivery): Task {
  if (task.activeRunId && task.status === "cancelled") return { ...task, status: "paused" };
  return task.status === "ready_for_review" && !task.directRoot && !task.worktreePath && delivery?.reviewed && !task.activeRunId && delivery?.status === "complete"
    ? { ...task, status: "answered" } : task;
}

export interface BasePreview {
  branch:string;head:string;ref:string;digest:string;base:string;files:string[];status:string[];excluded:string[];
}
export interface BatchReport {
  batch: string;
  accepted: number;
  first: number;
  pending: number;
  known: number;
  unknown: number;
  average: number | null;
  items: {
    ticket: string;
    ids: string[];
    tokens: number;
    known: number;
    unknown: number;
    roles: Record<string, number>;
    manual: number;
    resumes: number;
    first: boolean;
    accepted: boolean;
    pending: boolean;
  }[];
}
export interface ReviewReport {
  evidence?: {
    checks: string;
    omitted: number;
    changes: { path: string; excerpt?: string; omitted: boolean }[];
    runs: { seq: number; command: string; status: string; observations?: string; cases?: string[] }[];
  };
  checklist: { items: { assertion: string; source: string; manual: boolean }[] };
  review: { findings: { item: number; result: string; reason: string }[]; suggestions: string[] };
  requirementVersion: number;
  evidenceDigest: string;
}
export interface TaskDetailPayload {
  deliveryReport?: import("../components/DeliveryReport.tsx").DeliveryReportData;
  hasRestartCheck?: boolean;
  bootTag?:import("@personal-agent/shared").BootTag
  requirementVersion?:number
  plan?:{version:number;items:{source:string;assertion:string;setup?:string;action?:string;evidence?:string;manual:boolean;risk?:boolean}[]}
  repair?:{files?:string[];state:string;first:string;command:string;diagnostic:string}
  preflight?:{ok:boolean;at:string;phase:string;targets:string[];checks:{name:string;ok:boolean;reason:string}[]}
  independentReview?: {stale:boolean; report?:ReviewReport};
  idlePrompt?: { id: string; runId: string } | null;
  task: Task;
  runs: Run[];
  approvals: Approval[];
  snapshots: ReviewSnapshot[];
  artifacts: Artifact[];
  events: HarnessEvent[];
  hasPreviousBase?:boolean;
  parent?:string;children?:string[];
  acceptances?:{at:string;runId:string;files?:string[];verification:string}[];
  cost?:{supervisionRatio?:number|null;rows:{id:string;role:string;model:string;usage:Run["usage"]}[];total:number;known:number;budget:number;duplicates:number;notices:string[];project?:{total:number;known:number;calls:number;budget:number}};
  initialRouteDecision?: HarnessEvent | null;
  unknownReceipts?:{id:string;text:string}[];
  queuedSupplements?: QueuedSupplementItem[];
  undelivered?: UndeliveredSummary;
  recoveryInfo?: TaskRecoveryInfo;
  attachments?:import("@personal-agent/shared").Attachment[];
  directChanges?: {draftCount?:number;draftVersion?:string;draftPaths?:string[];edits:{path:string;before:string|null;after:string}[];interrupted:boolean;verification?:string};
  taskAllowPatterns?: string[];
  snapshotStale?: boolean;
}

export interface ProjectDiffPayload {
  isGitRepo: boolean;
  branch: string | null;
  fullDiff: string;
  truncated: boolean;
  capturedAt: string;
}

export class HarnessApiClient {
  private conn: DaemonConnection;
  private ws: WebSocket | null = null;
  private lastSeq = 0;
  private reconnectTimer: number | null = null;
  private closed = false;

  constructor(conn: DaemonConnection) {
    this.conn = conn;
  }

  get connection(): DaemonConnection {
    return this.conn;
  }

  private async refreshConnection(): Promise<boolean> {
    // 1. Electron renderer path: ask main process for the current managed daemon connection
    if (typeof window !== "undefined") {
      const bridge = (window as any).harnessDesktop;
      if (typeof bridge?.getDaemonConnection === "function") {
        try {
          const next = (await bridge.getDaemonConnection()) as DaemonConnection | null;
          if (next?.authToken && next.authToken !== this.conn.authToken) {
            this.conn = { ...this.conn, ...next };
            return true;
          }
        } catch {
          // ignore bridge lookup failure
        }
      }
    }

    // 2. Node / local dataDir path: verify updated daemon.json in the same dataDir
    if (this.conn.dataDir && typeof process !== "undefined" && Boolean((process as any).versions?.node)) {
      try {
        const fsName = "node:fs";
        const pathName = "node:path";
        const fsMod: any = await import(/* @vite-ignore */ fsName);
        const pathMod: any = await import(/* @vite-ignore */ pathName);
        const infoPath = pathMod.join(this.conn.dataDir, "daemon.json");
        if (fsMod.existsSync(infoPath)) {
          const parsed = JSON.parse(fsMod.readFileSync(infoPath, "utf8")) as Partial<DaemonConnection>;
          if (parsed.authToken && parsed.authToken !== this.conn.authToken) {
            this.conn = {
              ...this.conn,
              baseUrl: parsed.baseUrl ?? this.conn.baseUrl,
              wsUrl: parsed.wsUrl ?? this.conn.wsUrl,
              authToken: parsed.authToken,
              pid: parsed.pid ?? this.conn.pid,
              fingerprint: parsed.fingerprint ?? this.conn.fingerprint,
            };
            return true;
          }
        }
      } catch {
        // ignore fs lookup failure
      }
    }
    return false;
  }

  private async request<T>(method: string, path: string, body?: unknown, allowAuthRetry = true): Promise<T> {
    const res = await fetch(`${this.conn.baseUrl}${path}`, {
      signal:method==="GET" && ["/api/projects","/api/tasks","/api/executors"].includes(path) ? AbortSignal.timeout(15000) : undefined,
      method,
      headers: {
        Authorization: `Bearer ${this.conn.authToken}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && allowAuthRetry) {
      const refreshed = await this.refreshConnection();
      if (refreshed) {
        return this.request<T>(method, path, body, false);
      }
    }
    const data = await res.json();
    if (!res.ok) {
      const err: any = new Error(data?.error ?? `HTTP ${res.status}`);
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data as T;
  }

  connectWs(handlers: {
    onMessage: (msg: WsServerMessage) => void;
    onConnectionChange: (online: boolean) => void;
  }): void {
    this.closed = false;
    const open = () => {
      if (this.closed) return;
      const url = `${this.conn.wsUrl}?token=${encodeURIComponent(this.conn.authToken)}&afterSeq=${this.lastSeq}${this.lastSeq===0?"&initialSnapshot=1":""}`;
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => handlers.onConnectionChange(true);
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as WsServerMessage;
          if (msg.type === "event") {
            this.lastSeq = Math.max(this.lastSeq, msg.event.seq);
          } else if (msg.type === "replay_complete") {
            this.lastSeq = Math.max(this.lastSeq, msg.lastSeq);
          }
          handlers.onMessage(msg);
        } catch {
          // ignore malformed frame
        }
      };
      ws.onclose = () => {
        handlers.onConnectionChange(false);
        if (!this.closed) {
          this.reconnectTimer = window.setTimeout(() => {
            void this.refreshConnection().finally(() => open());
          }, 1500);
        }
      };
    };
    open();
  }

  disconnectWs(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  listProjects() {
    return this.request<{ projects: Project[] }>("GET", "/api/projects");
  }
  createProject(input: CreateProjectInput) {
    return this.request<{ project: Project }>("POST", "/api/projects", input);
  }
  updateProject(id: string, patch: UpdateProjectInput) {
    return this.request<{ project: Project }>("PATCH", `/api/projects/${id}`, patch);
  }
  deleteProject(id: string) {
    return this.request<{ deleted: boolean }>("DELETE", `/api/projects/${id}`);
  }
  getProjectDiff(id: string) {
    return this.request<ProjectDiffPayload>("GET", `/api/projects/${id}/diff`);
  }
  openProjectInIde(id: string, ide: "cursor" | "vscode" | "antigravity" | "zed" | "finder") {
    return this.request<{ opened: boolean; ide: string; path: string }>("POST", `/api/projects/${id}/open-ide`, {
      ide,
    });
  }

  listExecutors() {
    return this.request<{ executors: ExecutorConfig[] }>("GET", "/api/executors");
  }
  checkExecutorHealth(id: string) {
    return this.request<{ health: any; capabilities: any }>("POST", `/api/executors/${id}/health`);
  }
  refreshExecutorModels(id: string) {
    return this.request<{ executor: ExecutorConfig; catalog: ExecutorModelCatalog }>(
      "POST",
      `/api/executors/${id}/models/refresh`
    );
  }
  updateExecutor(
    id: string,
    patch: { enabled?: boolean; maxConcurrency?: number; defaultModel?: string | null; config?: Record<string, unknown> }
  ) {
    return this.request<{ executor: ExecutorConfig }>("PATCH", `/api/executors/${id}`, patch);
  }

  cancelPreview(key:string) {
    return this.request<{cancelled:boolean}>("POST", "/api/assistant/cancel-preview", {key});
  }
  stopAssistant(key: string) {
    return this.request<{stopped:boolean}>("POST", "/api/assistant/stop", {key});
  }
  submitCommand(input: SubmitCommandInput) {
    return this.request<CommandRouteResult>("POST", "/api/commands", input);
  }
  listAssistantMessages(projectId?: string | null) {
    const q = projectId === undefined ? "" : `?projectId=${encodeURIComponent(projectId === null ? "all" : projectId)}`;
    return this.request<{ messages: AssistantMessageRecord[] }>("GET", `/api/assistant/messages${q}`);
  }
  clearAssistantMessages(projectId?: string | null) {
    const q = projectId === undefined ? "" : `?projectId=${encodeURIComponent(projectId === null ? "all" : projectId)}`;
    return this.request<{ deleted: number }>("DELETE", `/api/assistant/messages${q}`);
  }

  async listTasks() {
    const { tasks } = await this.request<{ tasks: Task[] }>("GET", "/api/tasks");
    return { tasks: tasks.map(t => displayTask(t)) };
  }
  async getTaskDetail(id: string) {
    const detail = await this.request<TaskDetailPayload>("GET", `/api/tasks/${id}`);
    return { ...detail, task: displayTask(detail.task, detail.runs.find(r => r.leaseVersion === detail.task.leaseVersion)?.delivery) };
  }
  getTaskUndelivered(id: string) {
    return this.request<{ undelivered: UndeliveredSummary }>("GET", `/api/tasks/${id}/undelivered`);
  }
  deleteTask(id: string, opts?: { confirmDiscard?: boolean }) {
    const q = opts?.confirmDiscard ? "?confirmDiscard=true" : "";
    return this.request<{ deleted: boolean }>("DELETE", `/api/tasks/${id}${q}`, opts);
  }
  baseline(projectId:string,ref:string){
    return this.request<BasePreview>("POST","/api/baseline",{projectId,ref});
  }
  changeTask(id:string,action:"accept-round"|"restore"|"budget"|"baseline",body:unknown={}){
    return this.request("POST",`/api/tasks/${id}/${action}`,body);
  }
  completeTask(id: string) {
    return this.request<{ task: Task }>("POST", `/api/tasks/${id}/complete`);
  }
  verifyTask(id: string, command?: string) {
    return this.request<{
      snapshot: ReviewSnapshot | null;
      command: string;
      verifyKind: "typecheck" | "test" | "build" | "custom";
      exitCode: number;
      output: string;
      truncated: boolean;
      changedDuringVerify: boolean;
      artifactId: string;
      verificationStatus: VerificationStatus;
      task: Task;
    }>("POST", `/api/tasks/${id}/verify`, command ? { command } : {});
  }
  resolveIdlePrompt(taskId: string, prompt: { id: string; runId: string }, decision: "continue" | "pause") {
    return this.request<{ accepted: boolean }>("POST", `/api/tasks/${taskId}/idle-decision`, { ...prompt, decision });
  }

  pauseTask(id: string) {
    return this.request<{ task: Task }>("POST", `/api/tasks/${id}/pause`);
  }
  resumeTask(id: string) {
    return this.request<{ task: Task; run: Run }>("POST", `/api/tasks/${id}/resume`);
  }
  cancelTask(id: string) {
    return this.request<{ task: Task }>("POST", `/api/tasks/${id}/cancel`);
  }
  updateTaskPolicy(
    id: string,
    approvalPolicy: ApprovalPolicy,
    applyMode?: "auto" | "pause_and_apply"
  ) {
    return this.request<{
      task: Task;
      effectiveImmediately: boolean;
      appliesToNextRun: boolean;
      pausedForPolicyChange: boolean;
    }>("PATCH", `/api/tasks/${id}/policy`, applyMode ? { approvalPolicy, applyMode } : { approvalPolicy });
  }
  recheckTaskStop(id: string, opts?: { forceManualConfirm?: boolean }) {
    return this.request<{
      confirmed: boolean;
      alive: boolean;
      pid: number | null;
      reason?: "alive" | "pid_unknown";
      task: Task;
    }>("POST", `/api/tasks/${id}/recheck-stop`, opts ?? {});
  }
  getHandoffPreview(id: string, targetExecutorId?: string) {
    const q = targetExecutorId ? `?executorId=${encodeURIComponent(targetExecutorId)}` : "";
    return this.request<{ preview: HandoffPreview }>("GET", `/api/tasks/${id}/handoff-preview${q}`);
  }
  revokeTaskAllowPatterns(id: string, pattern?: string) {
    const q = pattern ? `?pattern=${encodeURIComponent(pattern)}` : "";
    return this.request<{ taskAllowPatterns: string[] }>("DELETE", `/api/tasks/${id}/allow-patterns${q}`);
  }
  handoffTask(
    id: string,
    body: {
      omitPreviousSummary?:boolean;
      previewRunId?:string;
      idempotencyKey?: string;
      executorId: string;
      modelId?: string;
      reasoningEffort?: string;
      additionalInstruction?: string;
      permLevelOverride?: "read_only" | "worktree_write";
      approvalPolicy?: ApprovalPolicy;
      forceFreshSession?: boolean;
    }
  ) {
    return this.request<{ task: Task; run: Run }>("POST", `/api/tasks/${id}/handoff`, body);
  }
  appendTask(id: string, body: AppendTaskInput) {
    return this.request<{
      progressReply?: string;
      task: Task;
      run: Run | null;
      queued: boolean;
      supersededQueuedCount?: number;
      queuedSupplements: QueuedSupplementItem[];
    }>("POST", `/api/tasks/${id}/append`, body);
  }
  reconcile(id:string,item:string,requeue:boolean) {
    return this.request("POST",`/api/tasks/${id}/receipt`,{item,requeue});
  }
  quality(id:string,body:unknown){
    return this.request<Partial<BatchReport>&{state?:string}>("POST",`/api/tasks/${id}/quality`,body)
  }
  reviewDelivery(id:string) {
    return this.request<ReviewReport>("POST",`/api/tasks/${id}/shadow-review`);
  }
  switchShadow(id:string,enabled:boolean) {
    return this.request("PATCH",`/api/tasks/${id}/shadow`,{enabled});
  }
  switchKernel(id:string,enabled:boolean) {
    return this.request("PATCH",`/api/tasks/${id}/kernel`,{enabled});
  }
  discardDirectDrafts(id: string, version: string) {
    return this.request("POST", `/api/tasks/${id}/discard-drafts`, {version});
  }
  undoDirect(id:string) {
    return this.request("POST", `/api/tasks/${id}/undo-direct`);
  }
  captureSnapshot(id: string) {
    return this.request<{ snapshot: ReviewSnapshot; fullDiff: string }>("POST", `/api/tasks/${id}/snapshot`);
  }
  applySnapshot(id: string, snapshotId: string) {
    return this.request<{ applyResult: any; task: Task }>("POST", `/api/tasks/${id}/apply`, {
      snapshotId,
    });
  }
  mergeSnapshot(id: string, snapshotId: string, commitMessage?: string) {
    return this.request<{ mergeResult: any; task: Task }>("POST", `/api/tasks/${id}/merge`, {
      snapshotId,
      commitMessage,
    });
  }
  discardTask(id: string, opts?: { confirmDiscard?: boolean }) {
    return this.request<{ task: Task }>("POST", `/api/tasks/${id}/discard`, {
      confirmDiscard: Boolean(opts?.confirmDiscard),
    });
  }
  openInIde(id: string, ide: "cursor" | "vscode" | "antigravity" | "zed" | "finder") {
    return this.request<{ opened: boolean; path: string }>("POST", `/api/tasks/${id}/open-ide`, { ide });
  }
  execInWorktree(id: string, command: string) {
    return this.request<{ cwd: string; exitCode: number; stdout: string; stderr: string }>(
      "POST",
      `/api/tasks/${id}/terminal-exec`,
      { command }
    );
  }

  resolveApproval(
    approvalId: string,
    body: { runId: string; decision: PermissionDecision; reason?: string }
  ) {
    return this.request<{ approval: Approval; outcome: any }>("POST", `/api/approvals/${approvalId}/resolve`, body);
  }

  getArtifactContent(artifactId: string) {
    return this.request<{ artifact: Artifact; content: string }>("GET", `/api/artifacts/${artifactId}/content`);
  }
}
