import { existsSync, realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import {
  selectPermissionOption,
  type Approval,
  type ApprovalPolicy,
  type Artifact,
  type AssistantMessageRecord,
  type CommandRouteResult,
  type CreateProjectInput,
  type EventType,
  type ExecutorCapabilities,
  type ExecutorConfig,
  type HarnessEvent,
  type MergeStatus,
  type PermissionDecision,
  type PermissionLevel,
  type PermissionOption,
  type PermissionOutcome,
  type Project,
  type ReviewSnapshot,
  type Run,
  type RunUsage,
  type StopEvidence,
  type Task,
  type TaskStatus,
  type VerificationStatus,
} from "@personal-agent/shared";
import { createId, nowIso } from "../utils/id.ts";
import { HarnessDatabase } from "./schema.ts";

type Row = Record<string, any>;

function mapProject(r: Row): Project {
  return {
    id: r.id,
    name: r.name,
    rootPath: r.root_path,
    isGitRepo: Boolean(r.is_git_repo),
    defaultBranch: r.default_branch ?? null,
    scopePartition: r.scope_partition,
    defaultExecutorId: r.default_executor_id,
    defaultModel: r.default_model ?? null,
    defaultEffort: r.default_effort ?? null,
    directAuthorized: Boolean(r.direct_authorized),
    defaultDeliveryMode: r.delivery_mode ?? "isolated",
    defaultPermLevel: "worktree_write",
    defaultApprovalPolicy: (r.default_approval_policy as ApprovalPolicy) ?? "on_request",
    postVerify:Boolean(r.post_verify),
    autoRouteEnabled: r.auto_route_enabled === undefined ? true : Boolean(r.auto_route_enabled),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapTask(r: Row): Task {
  return {
    id: r.id,
    projectId: r.project_id ?? null,
    ...(r.direct_root ? {directRoot:r.direct_root} : {}),
    title: r.title,
    goal: r.goal,
    constraints: JSON.parse(r.constraints_json || "[]"),
    dispatchContext: r.dispatch_context_json ? JSON.parse(r.dispatch_context_json) : undefined,
    completedItems: JSON.parse(r.completed_json || "[]"),
    nextStep: r.next_step ?? null,
    status: r.status,
    permLevel: r.perm_level,
    approvalPolicy: (r.approval_policy as ApprovalPolicy) ?? "on_request",
    reasoningEffort: r.reasoning_effort ?? null,
    targetBranch: r.target_branch ?? null,
    baseCommit: r.base_commit ?? null,
    worktreeBranch: r.worktree_branch ?? null,
    worktreePath: r.worktree_path ?? null,
    activeRunId: r.active_run_id ?? null,
    leaseVersion: Number(r.lease_version),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function canonicalizeDir(dirPath: string | null | undefined): string | null {
  if (!dirPath) return null;
  try {
    return realpathSync(dirPath);
  } catch {
    return resolvePath(dirPath);
  }
}

function mapRun(r: Row): Run {
  return {
    id: r.id,
    taskId: r.task_id,
    leaseVersion: Number(r.lease_version),
    executorId: r.executor_id,
    modelId: r.model_id ?? null,
    reasoningEffort: r.reasoning_effort ?? null,
    externalSessionId: r.external_session_id ?? null,
    pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : null,
    cwd: r.cwd ?? null,
    permLevel: (r.perm_level as PermissionLevel | null) ?? null,
    stopState: r.stop_state,
    stopEvidence: r.stop_evidence_json ? JSON.parse(r.stop_evidence_json) : null,
    logFilePath: r.log_file_path && existsSync(r.log_file_path) ? r.log_file_path : null,
    usage: r.usage_json ? JSON.parse(r.usage_json) : null,
    delivery: r.delivery_json ? JSON.parse(r.delivery_json) : undefined,
    resultSummary: r.result_summary ?? null,
    errorMessage: r.error_message ?? null,
    startedAt: r.started_at,
    endedAt: r.ended_at ?? null,
  };
}

function mapEvent(r: Row): HarnessEvent {
  return {
    seq: Number(r.seq),
    idempotencyKey: r.idempotency_key ?? null,
    taskId: r.task_id ?? null,
    runId: r.run_id ?? null,
    eventType: r.event_type,
    payload: JSON.parse(r.payload_json || "{}"),
    createdAt: r.created_at,
  };
}

function mapApproval(r: Row): Approval {
  return {
    id: r.id,
    taskId: r.task_id,
    runId: r.run_id,
    externalRequestId: r.external_request_id,
    toolName: r.tool_name,
    toolSummary: r.tool_summary,
    toolArgs: JSON.parse(r.tool_args_json || "{}"),
    options: JSON.parse(r.options_json || "[]"),
    status: r.status,
    selectedOptionId: r.selected_option_id ?? null,
    rejectReason: r.reject_reason ?? null,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at ?? null,
  };
}

function mapArtifact(r: Row): Artifact {
  return {
    id: r.id,
    taskId: r.task_id,
    runId: r.run_id ?? null,
    artifactType: r.artifact_type,
    version: Number(r.version),
    filePath: r.file_path,
    sha256: r.sha256,
    sizeBytes: Number(r.size_bytes),
    status: r.status,
    createdAt: r.created_at,
  };
}

function mapReviewSnapshot(r: Row): ReviewSnapshot {
  return {
    id: r.id,
    taskId: r.task_id,
    runId: r.run_id ?? null,
    targetBranch: r.target_branch,
    baseCommit: r.base_commit,
    worktreeHead: r.worktree_head,
    candidateTreeHash: r.candidate_tree_hash,
    indexTreeHash: r.index_tree_hash ?? null,
    changedFiles: JSON.parse(r.changed_files_json || "[]"),
    diffArtifactId: r.diff_artifact_id ?? null,
    verificationStatus: r.verification_status,
    verificationEvidence: r.verification_evidence ?? null,
    executorSelfReport: r.executor_self_report ?? null,
    mergeStatus: r.merge_status,
    mergedCommit: r.merged_commit ?? null,
    createdAt: r.created_at,
  };
}

function mapExecutorConfig(r: Row): ExecutorConfig {
  return {
    executorId: r.executor_id,
    displayName: r.display_name,
    enabled: Boolean(r.enabled),
    maxConcurrency: Number(r.max_concurrency),
    defaultModel: r.default_model ?? null,
    config: JSON.parse(r.config_json || "{}"),
    capabilities: JSON.parse(r.capabilities_json),
    cooldownUntil: r.cooldown_until ?? null,
    updatedAt: r.updated_at,
  };
}

export type EventListener = (event: HarnessEvent) => void;

import type { Attachment } from "@personal-agent/shared";
import {fileId} from "../runtime/attachments.ts";
export class HarnessStore {
  saveFiles(taskId:string,source:string,files:Attachment[]) {
    for (const file of files) this.db.prepare("INSERT OR IGNORE INTO task_files (task_id,source,digest,filename,mime,data) VALUES (?,?,?,?,?,?)")
      .run(taskId,source,fileId(file),file.name,file.mime,file.data);
  }

  taskFiles(taskId:string, pending:string[] | "all"=[]):Attachment[] {
    const rows=this.db.prepare(`SELECT f.filename AS name,f.mime,f.data,f.source,q.status
      FROM task_files f LEFT JOIN queued_supplements q ON q.id=f.source AND q.task_id=f.task_id
      WHERE f.task_id=? ORDER BY f.rowid`).all(taskId) as (Attachment & {source:string;status:string|null})[];
    return rows.filter(r=>!r.status || r.status==="consumed" ||
      (r.status==="pending" && (pending==="all" || pending.includes(r.source))))
      .map(({name,mime,data})=>({name,mime,data}));
  }

  public readonly database: HarnessDatabase;
  private listeners = new Set<EventListener>();

  constructor(dbPath: string) {
    this.database = new HarnessDatabase(dbPath);
  }

  private get db() {
    return this.database.db;
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: HarnessEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  close(): void {
    this.database.close();
  }

  // ---------- Events ----------

  appendEvent(input: {
    idempotencyKey?: string | null;
    taskId?: string | null;
    runId?: string | null;
    eventType: EventType;
    payload: Record<string, unknown>;
  }): HarnessEvent {
    const createdAt = nowIso();
    if (
      input.taskId &&
      [
        "run_started",
        "run_progress",
        "task_supplemented",
        "task_state_changed",
        "run_finished",
        "verification",
      ].includes(input.eventType)
    ) {
      const state = this.db
        .prepare(
          "SELECT state_version AS stateVersion,control_epoch AS controlEpoch,requirement_version AS requirementVersion,lease_version AS leaseVersion FROM tasks WHERE id=?",
        )
        .get(input.taskId);
      input = { ...input, payload: { ...state, ...input.payload } };
    }
    const res = this.db
      .prepare(
        `INSERT INTO events (idempotency_key, task_id, run_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.idempotencyKey ?? null,
        input.taskId ?? null,
        input.runId ?? null,
        input.eventType,
        JSON.stringify(input.payload),
        createdAt
      );
    const seq = Number(res.lastInsertRowid);
    const ev: HarnessEvent = {
      seq,
      idempotencyKey: input.idempotencyKey ?? null,
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      eventType: input.eventType,
      payload: input.payload,
      createdAt,
    };
    return ev;
  }

  getEventByIdempotencyKey(key: string): HarnessEvent | null {
    const row = this.db.prepare(`SELECT * FROM events WHERE idempotency_key = ?`).get(key) as Row | undefined;
    return row ? mapEvent(row) : null;
  }

  listEventsAfterSeq(afterSeq: number, limit = 500): HarnessEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(afterSeq, limit) as Row[];
    return rows.map(mapEvent);
  }

  getInitialRouteDecision(taskId: string): HarnessEvent | null {
    // The first dispatch must survive handoffs and the rolling task-event window.
    const row = this.db.prepare(`
      SELECT * FROM events
      WHERE task_id = ? AND event_type = 'route_decision'
        AND json_extract(payload_json, '$.action') = 'task_created'
      ORDER BY seq ASC LIMIT 1
    `).get(taskId) as Row | undefined;
    return row ? mapEvent(row) : null;
  }

  listEventsByTask(taskId: string, limit = 200): HarnessEvent[] {
    // WP-07 (E1): Return the LATEST `limit` events in ascending seq order so long tasks don't lose recent state/recovery events
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT ?
         ) ORDER BY seq ASC`
      )
      .all(taskId, limit) as Row[];
    return rows.map(mapEvent);
  }

  // Read user requirements independently of the rolling tool-event window.
  taskFeedback(taskId: string) {
    return this.db.prepare(`
      SELECT e.seq, json_extract(e.payload_json,'$.text') AS text
      FROM events e LEFT JOIN queued_supplements q
        ON q.task_id=e.task_id AND q.id=json_extract(e.payload_json,'$.supplementId')
      WHERE e.task_id=? AND e.event_type='task_supplemented'
        AND (q.status IS NULL OR q.status='consumed')
      ORDER BY e.seq`).all(taskId) as {seq:number; text:string}[];
  }

  interruptedContext(taskId: string) {
    const boundary = this.db.prepare(`
      SELECT MAX(seq) AS latest,
        MAX(CASE WHEN json_extract(payload_json,'$.to')='ready_for_review' THEN seq END) AS completed
      FROM events WHERE task_id=? AND (event_type='run_finished' OR
        (event_type='task_state_changed' AND json_extract(payload_json,'$.reason')='daemon_restart_recovery'))
    `).get(taskId) as { latest: number | null; completed: number | null };
    if (boundary.latest === boundary.completed) return null;
    const since = boundary.completed ?? 0;
    const progress = this.db.prepare(`
      SELECT json_extract(payload_json,'$.text') AS text FROM events
      WHERE task_id=? AND seq>? AND event_type='run_progress'
        AND json_extract(payload_json,'$.channel') IS NULL
        AND json_type(payload_json,'$.text')='text'
      ORDER BY seq DESC LIMIT 3
    `).all(taskId, since) as {text:string}[];
    return {
      feedback: this.taskFeedback(taskId).filter(e => e.seq > since).map(e => e.text),
      progress: progress.reverse().map(e => e.text),
    };
  }

  latestActivity(taskId: string, runId: string) {
    const row = this.db
      .prepare(
        `SELECT * FROM events WHERE task_id=? AND run_id=?
      AND event_type IN ('run_started','run_progress','approval_requested','approval_resolved',
        'run_finished','task_state_changed','verification','task_supplemented')
      ORDER BY seq DESC LIMIT 1`,
      )
      .get(taskId, runId) as Row | undefined;
    return row ? mapEvent(row) : null;
  }

  getLatestRecoveryEvent(taskId: string): HarnessEvent | null {
    const rows = this.db
      .prepare(
        `SELECT * FROM events
         WHERE task_id = ? AND event_type = 'task_state_changed'
         ORDER BY seq DESC
         LIMIT 50`
      )
      .all(taskId) as Row[];
    for (const raw of rows) {
      const ev = mapEvent(raw);
      if (ev.payload?.reason === "daemon_restart_recovery") {
        return ev;
      }
    }
    return null;
  }

  getLatestSeq(): number {
    const row = this.db.prepare(`SELECT MAX(seq) AS max_seq FROM events`).get() as Row | undefined;
    return row?.max_seq ? Number(row.max_seq) : 0;
  }

  // ---------- Projects ----------

  createProject(
    input: Omit<CreateProjectInput, "defaultPermLevel"> & {
      defaultPermLevel: PermissionLevel;
      defaultApprovalPolicy?: ApprovalPolicy;
      autoRouteEnabled?: boolean;
      isGitRepo: boolean;
      defaultBranch: string | null;
    }
  ): Project {
    const id = createId("prj");
    const ts = nowIso();
    const defaultApprovalPolicy: ApprovalPolicy =
      input.defaultApprovalPolicy ?? (input.isGitRepo ? "on_request" : "strict");
    this.db
      .prepare(
        `INSERT INTO projects
          (id, name, root_path, is_git_repo, default_branch, scope_partition, default_executor_id, default_model, default_effort, default_perm_level, default_approval_policy, auto_route_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        input.rootPath,
        input.isGitRepo ? 1 : 0,
        input.defaultBranch,
        input.scopePartition,
        input.defaultExecutorId,
        input.defaultModel ?? null,
        input.defaultEffort ?? null,
        input.defaultPermLevel,
        defaultApprovalPolicy,
        input.autoRouteEnabled === false ? 0 : 1,
        ts,
        ts
      );
    if (input.postVerify && input.isGitRepo) this.updateProject(id, { postVerify: true });
    if (input.directAuthorized && input.isGitRepo) {
      this.updateProject(id,{directAuthorized:true, defaultDeliveryMode:input.defaultDeliveryMode ?? "direct"});
    }
    return this.getProject(id)!;
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Row | undefined;
    return row ? mapProject(row) : null;
  }

  findProjectByName(name: string): Project | null {
    const row = this.db.prepare(`SELECT * FROM projects WHERE LOWER(name) = LOWER(?)`).get(name) as
      | Row
      | undefined;
    return row ? mapProject(row) : null;
  }

  listProjects(): Project[] {
    const rows = this.db.prepare(`SELECT * FROM projects ORDER BY updated_at DESC`).all() as Row[];
    return rows.map(mapProject);
  }

  deleteProject(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  updateProject(
    id: string,
    patch: {
      name?: string;
      defaultExecutorId?: string;
      defaultModel?: string | null;
      defaultEffort?: string | null;
      directAuthorized?: boolean;
      defaultDeliveryMode?: "isolated" | "direct";
      postVerify?: boolean;
      defaultPermLevel?: PermissionLevel;
      defaultApprovalPolicy?: ApprovalPolicy;
      autoRouteEnabled?: boolean;
      scopePartition?: "work" | "personal";
    }
  ): Project | null {
    const current = this.getProject(id);
    if (!current) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE projects
         SET post_verify = ?, direct_authorized = ?, delivery_mode = ?, name = ?, default_executor_id = ?, default_model = ?, default_effort = ?, default_perm_level = ?, default_approval_policy = ?, auto_route_enabled = ?, scope_partition = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        Number(patch.postVerify ?? current.postVerify ?? false),
        Number(patch.directAuthorized ?? current.directAuthorized ?? false),
        patch.directAuthorized === false ? "isolated" : patch.defaultDeliveryMode ?? current.defaultDeliveryMode ?? "isolated",
        patch.name ?? current.name,
        patch.defaultExecutorId ?? current.defaultExecutorId,
        patch.defaultModel !== undefined ? patch.defaultModel : (current.defaultModel ?? null),
        patch.defaultEffort !== undefined ? patch.defaultEffort : (current.defaultEffort ?? null),
        patch.defaultPermLevel ?? current.defaultPermLevel,
        patch.defaultApprovalPolicy ?? current.defaultApprovalPolicy,
        patch.autoRouteEnabled !== undefined
          ? patch.autoRouteEnabled
            ? 1
            : 0
          : current.autoRouteEnabled
            ? 1
            : 0,
        patch.scopePartition ?? current.scopePartition,
        ts,
        id
      );
    return this.getProject(id);
  }

  // ---------- Tasks (Atomic with Events) ----------

  meta<T>(id:string, name:string):T|undefined {
    const row=this.db.prepare("SELECT value FROM task_metadata WHERE task_id=? AND name=?").get(id,name);
    return row ? JSON.parse(String(row.value)) : undefined;
  }
  saveMeta(id:string,name:string,value:unknown) {
    this.db.prepare("INSERT OR REPLACE INTO task_metadata(task_id,name,value) VALUES(?,?,?)").run(id,name,JSON.stringify(value));
  }
  linked(id:string) {
    return this.db.prepare("SELECT task_id FROM task_metadata WHERE name='parent' AND value=?").all(JSON.stringify(id)).map(r=>String(r.task_id));
  }
  createTaskWithEvent(input: {
    kernel?: boolean;
    attachments?:Attachment[];
    metadata?:Record<string,unknown>;
    direct?: {root:string; branch:string; head:string};
    dispatchContext?: Task["dispatchContext"];
    idempotencyKey?: string;
    requestFingerprint?: string;
    projectId?: string | null;
    title: string;
    goal: string;
    constraints?: string[];
    permLevel?: PermissionLevel;
    approvalPolicy?: ApprovalPolicy;
    reasoningEffort?: string | null;
  }): { deduplicated: boolean; task: Task; event: HarnessEvent } {
    const result = this.database.transaction(() => {
      if (input.idempotencyKey) {
        const existing = this.getEventByIdempotencyKey(input.idempotencyKey);
        if (existing?.taskId) {
          const existingTask = this.getTask(existing.taskId);
          if (existingTask) {
            return { deduplicated: true, task: existingTask, event: existing };
          }
        }
      }

      const id = createId("tsk");
      const ts = nowIso();
      this.db
        .prepare(
          `INSERT INTO tasks
            (id, project_id, title, goal, constraints_json, dispatch_context_json, completed_json, next_step, status, perm_level, approval_policy, reasoning_effort, kernel, lease_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, '[]', NULL, 'queued', ?, ?, ?, ?, 0, ?, ?)`
        )
        .run(
          id,
          input.projectId ?? null,
          input.title,
          input.goal,
          JSON.stringify(input.constraints ?? []),
          input.dispatchContext ? JSON.stringify(input.dispatchContext) : null,
          input.permLevel ?? "worktree_write",
          input.approvalPolicy ?? "on_request",
          input.reasoningEffort ?? null,
          Number(input.kernel ?? false),
          ts,
          ts
        );

      for(const [name,value] of Object.entries(input.metadata??{})) this.saveMeta(id,name,value);
      if(input.attachments) this.saveFiles(id,"initial",input.attachments);
      if (input.direct) this.db.prepare("UPDATE tasks SET direct_root=?, target_branch=?, base_commit=? WHERE id=?")
        .run(input.direct.root,input.direct.branch,input.direct.head,id);
      const ev = this.appendEvent({
        idempotencyKey: input.idempotencyKey ?? null,
        taskId: id,
        eventType: "task_created",
        payload: {
          title: input.title,
          projectId: input.projectId ?? null,
          ...(input.requestFingerprint ? { requestFingerprint: input.requestFingerprint } : {}),
        },
      });
      return { deduplicated: false, task: this.getTask(id)!, event: ev };
    });

    if (!result.deduplicated) {
      this.emit(result.event);
    }
    return result;
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as Row | undefined;
    return row ? mapTask(row) : null;
  }

  listTasksWithResults(): Task[] {
    const rows = this.db.prepare(`
      SELECT t.*, r.delivery_json, r.id AS result_id, substr(r.result_summary, 1, 6000) AS answer, r.error_message AS answer_error,
        (SELECT changed_files_json FROM review_snapshots WHERE task_id = t.id AND run_id = r.id ORDER BY created_at DESC LIMIT 1) AS files
      FROM tasks t LEFT JOIN runs r ON r.task_id = t.id AND r.lease_version = t.lease_version
        AND r.stop_state = 'stop_confirmed' AND t.status IN ('ready_for_review', 'failed', 'accepted', 'archived')
      ORDER BY t.updated_at DESC`).all() as Row[];
    return rows.map(row => ({
      ...mapTask(row),
      ...(row.result_id ? { latestResult: { delivery: row.delivery_json ? JSON.parse(row.delivery_json) : undefined, runId: row.result_id, summary: row.answer ?? "", error: row.answer_error, files: row.files ? JSON.parse(row.files).slice(0, 8) : [] } } : {}),
    }));
  }

  listTasks(filter?: { status?: TaskStatus; projectId?: string }): Task[] {
    if (filter?.status && filter?.projectId) {
      const rows = this.db
        .prepare(`SELECT * FROM tasks WHERE status = ? AND project_id = ? ORDER BY updated_at DESC`)
        .all(filter.status, filter.projectId) as Row[];
      return rows.map(mapTask);
    }
    if (filter?.status) {
      const rows = this.db
        .prepare(`SELECT * FROM tasks WHERE status = ? ORDER BY updated_at DESC`)
        .all(filter.status) as Row[];
      return rows.map(mapTask);
    }
    if (filter?.projectId) {
      const rows = this.db
        .prepare(`SELECT * FROM tasks WHERE project_id = ? ORDER BY updated_at DESC`)
        .all(filter.projectId) as Row[];
      return rows.map(mapTask);
    }
    const rows = this.db.prepare(`SELECT * FROM tasks ORDER BY updated_at DESC`).all() as Row[];
    return rows.map(mapTask);
  }

  upgradeTaskWorkspace(taskId: string, binding?: {root:string; branch:string; head:string}) {
    this.db.prepare(`UPDATE tasks SET perm_level='worktree_write', direct_root=?,
      target_branch=COALESCE(?,target_branch), base_commit=COALESCE(?,base_commit)
      WHERE id=? AND perm_level='read_only' AND active_run_id IS NULL`)
      .run(binding?.root ?? null, binding?.branch ?? null, binding?.head ?? null, taskId);
    const task = this.getTask(taskId);
    if (task?.permLevel !== "worktree_write") throw Error("任务工作区升级失败");
    return task;
  }

  assignWorktree(
    taskId: string,
    wt: { targetBranch: string; baseCommit: string; worktreeBranch: string; worktreePath: string }
  ): Task {
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE tasks
         SET target_branch = ?, base_commit = ?, worktree_branch = ?, worktree_path = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(wt.targetBranch, wt.baseCommit, wt.worktreeBranch, wt.worktreePath, ts, taskId);
    return this.getTask(taskId)!;
  }

  clearWorktree(taskId: string, reason: string): { task: Task; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const ts = nowIso();
      this.db
        .prepare(`UPDATE tasks SET worktree_path = NULL, worktree_branch = NULL, updated_at = ? WHERE id = ?`)
        .run(ts, taskId);
      const ev = this.appendEvent({
        taskId,
        eventType: "worktree_cleaned",
        payload: { reason },
      });
      return { task: this.getTask(taskId)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  updateTaskBrief(
    taskId: string,
    patch: {
      constraints?: string[];
      completedItems?: string[];
      nextStep?: string | null;
      approvalPolicy?: ApprovalPolicy;
      reasoningEffort?: string | null;
    }
  ): Task {
    const current = this.getTask(taskId);
    if (!current) throw new Error(`Task not found: ${taskId}`);
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE tasks
         SET constraints_json = ?, completed_json = ?, next_step = ?, approval_policy = ?, reasoning_effort = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        JSON.stringify(patch.constraints ?? current.constraints),
        JSON.stringify(patch.completedItems ?? current.completedItems),
        patch.nextStep !== undefined ? patch.nextStep : current.nextStep,
        patch.approvalPolicy ?? current.approvalPolicy,
        patch.reasoningEffort !== undefined ? patch.reasoningEffort : (current.reasoningEffort ?? null),
        ts,
        taskId
      );
    return this.getTask(taskId)!;
  }

  publish(input: Parameters<HarnessStore["appendEvent"]>[0]) {
    const event = this.appendEvent(input);
    this.emit(event);
    return event;
  }

  verificationHistory(id: string) {
    return (
      this.db
        .prepare("SELECT * FROM events WHERE task_id=? AND event_type='verification' ORDER BY seq DESC")
        .all(id) as Row[]
    ).map(mapEvent);
  }

  verificationPid(id: string, pid?: number | null) {
    if (pid !== undefined) this.db.prepare("UPDATE tasks SET verify_pid=? WHERE id=?").run(pid, id);
    return this.db.prepare("SELECT verify_pid FROM tasks WHERE id=?").get(id)?.verify_pid as number | null;
  }

  coordination(id: string) {
    const row = this.db
      .prepare(
        `SELECT control_epoch AS epoch,stop_intent AS intent,state_version AS revision,
      requirement_version AS requirements,kernel FROM tasks WHERE id=?`,
      )
      .get(id);
    if (!row) throw Error("Task not found: " + id);
    return row as unknown as {
      epoch: number;
      intent: "paused" | "cancelled" | null;
      revision: number;
      requirements: number;
      kernel: number;
    };
  }

  switchKernel(id: string, enabled: boolean) {
    const changed = this.db
      .prepare(
        `UPDATE tasks SET kernel=?, control_epoch=control_epoch+1
      WHERE id=? AND active_run_id IS NULL AND status IN ('paused','ready_for_review','failed')
      AND NOT EXISTS (SELECT 1 FROM queued_supplements WHERE task_id=? AND status='pending' AND claimed_run IS NOT NULL)`,
      )
      .run(Number(enabled), id, id);
    if (!changed.changes) throw Error("请先暂停任务并核对在途操作");
  }

  invalidateControl(id: string) {
    this.db.prepare("UPDATE tasks SET control_epoch=control_epoch+1 WHERE id=?").run(id);
  }

  requestStop(id: string, target: "paused" | "cancelled") {
    return this.database.transaction(() => {
      this.db
        .prepare(
          `UPDATE tasks SET control_epoch=control_epoch+1,
        stop_intent=CASE WHEN stop_intent='cancelled' THEN stop_intent ELSE ? END WHERE id=?`,
        )
        .run(target, id);
      if (target === "cancelled") this.supersedePendingSupplements(id);
      return this.coordination(id).intent!;
    });
  }

  recordAdoption(runId: string, ids: string[], reference: string) {
    const event = this.database.transaction(() => {
      const run = this.getRun(runId);
      if (
        !run ||
        !reference.trim() ||
        run.stopState !== "running" ||
        this.getTask(run.taskId)?.activeRunId !== run.id
      )
        return;
      const valid = [...new Set(ids)].filter((id) =>
        this.db
          .prepare(
            "SELECT 1 FROM queued_supplements WHERE id=? AND task_id=? AND claimed_run=? AND adoption_seq IS NULL AND status!='superseded'",
          )
          .get(id, run.taskId, run.id),
      );
      if (!valid.length) return;
      const ev = this.appendEvent({
        taskId: run.taskId,
        runId,
        eventType: "upstream_diagnostic",
        payload: { kind: "adoption", ids: valid, reference: reference.slice(0, 200) },
      });
      for (const id of valid)
        this.db
          .prepare("UPDATE queued_supplements SET adoption_seq=?,status='consumed' WHERE id=?")
          .run(ev.seq, id);
      return ev;
    });
    if (event) this.emit(event);
  }

  reconcile(id: string, item: string, requeue: boolean) {
    const event = this.database.transaction(() => {
      const task = this.getTask(id);
      if (task?.activeRunId || task?.status !== "paused") throw Error("请先确认进程已退出");
      const changed = this.db
        .prepare(
          `UPDATE queued_supplements SET status=?,claimed_run=CASE WHEN ? THEN NULL ELSE claimed_run END
        WHERE task_id=? AND id=? AND claimed_run IS NOT NULL AND status='pending'`,
        )
        .run(requeue ? "pending" : "consumed", Number(requeue), id, item);
      if (!changed.changes) throw Error("回执已处理");
      return this.appendEvent({
        taskId: id,
        eventType: "upstream_diagnostic",
        payload: { kind: "reconciled", item, requeue },
      });
    });
    this.emit(event);
  }

  receipts(id: string) {
    return this.db
      .prepare(
        `SELECT id,text,claimed_run AS runId,adoption_seq AS evidence,
      CASE WHEN status='superseded' THEN '已替换' WHEN adoption_seq IS NOT NULL THEN '已采用'
      WHEN status='consumed' THEN '已送达' WHEN claimed_run IS NOT NULL THEN '未知' ELSE '已排队' END AS state
      FROM queued_supplements WHERE task_id=? ORDER BY rowid`,
      )
      .all(id);
  }

  recordTaskSupplement(
    taskId: string,
    input: {
      text: string;
      mode: "interrupt" | "queue";
      queued: boolean;
      queueItem?: Parameters<HarnessStore["enqueueSupplement"]>[0];
      key?: string;
      fingerprint?: string;
      addAsConstraint: boolean;
      permLevelOverride?: PermissionLevel | null;
      executorId?: string | null;
    }
  ): { task: Task; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const current = this.getTask(taskId);
      if (!current) throw new Error(`Task not found: ${taskId}`);
      const ts = nowIso();
      const nextConstraints =
        input.addAsConstraint && !current.constraints.includes(input.text)
          ? [...current.constraints, input.text]
          : current.constraints;
      // CR-07: Do NOT write transient supplements into long-lived `next_step` (avoids duplicating consumed text in future handoff briefs)
      this.db
        .prepare(
          `UPDATE tasks SET constraints_json = ?, requirement_version=requirement_version+1, updated_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(nextConstraints), ts, taskId);
      const ev = this.appendEvent({
        taskId,
        runId: current.activeRunId,
        eventType: "task_supplemented",
        idempotencyKey: input.key,
        payload: {
          requirementVersion: this.coordination(taskId).requirements,
          supplementId: input.queueItem?.id ?? input.key?.slice("supplement:".length),
          fingerprint: input.fingerprint,
          text: input.text,
          mode: input.mode,
          queued: input.queued,
          addAsConstraint: input.addAsConstraint,
          permLevelOverride: input.permLevelOverride ?? null,
          executorId: input.executorId ?? null,
        },
      });
      if (input.queueItem) this.enqueueSupplement(input.queueItem);
      return { task: this.getTask(taskId)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  restoreArchived(taskId:string) {
    const result=this.database.transaction(()=>{
      const prev=this.getTask(taskId);
      if(prev?.status!=="archived"||prev.activeRunId) throw Error("仅能恢复已归档的空闲任务");
      const latest=this.listRunsByTask(taskId)[0];
      const accepted=this.meta<{runId:string}[]>(taskId,"acceptances")?.at(-1);
      const status=latest && accepted?.runId===latest.id?"accepted":"paused";
      this.db.prepare("UPDATE tasks SET status=?,updated_at=?,control_epoch=control_epoch+1 WHERE id=?").run(status,nowIso(),taskId);
      const event=this.appendEvent({taskId,eventType:"task_state_changed",payload:{from:"archived",to:status,reason:"user_restored"}});
      return {task:this.getTask(taskId)!,event};
    });
    this.emit(result.event);
    return result.task;
  }
  transitionTaskStatus(
    taskId: string,
    status: TaskStatus,
    payload: Record<string, unknown> = {},
    runId?: string | null
  ): { task: Task; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const prev = this.getTask(taskId);
      if (!prev) throw new Error(`Task not found: ${taskId}`);
      // WP-03 (B2/B7): Terminal states (cancelled / archived) must never be reopened into active/paused states
      if ((prev.status === "cancelled" || prev.status === "archived") && status !== prev.status) {
        throw new Error(`Cannot transition terminal task ${taskId} from '${prev.status}' to '${status}'`);
      }
      const ts = nowIso();
      this.db.prepare(`UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?`).run(status, ts, taskId);
      const ev = this.appendEvent({
        taskId,
        runId: runId ?? prev.activeRunId,
        eventType: "task_state_changed",
        payload: { from: prev.status, to: status, ...payload },
      });
      return { task: this.getTask(taskId)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  deleteTask(taskId: string): boolean {
    let deleted = false;
    let ev: HarnessEvent | null = null;
    this.database.transaction(() => {
      const existing = this.getTask(taskId);
      if (!existing) return;
      // Delete review_snapshots first so diff_artifact_id FK doesn't block cascade delete of artifacts
      this.db.prepare(`DELETE FROM review_snapshots WHERE task_id = ?`).run(taskId);
      const res = this.db.prepare(`DELETE FROM tasks WHERE id = ?`).run(taskId);
      deleted = Number(res.changes) > 0;
      if (deleted) {
        ev = this.appendEvent({
          taskId: null,
          eventType: "task_state_changed",
          payload: { deletedTaskId: taskId, title: existing.title },
        });
      }
    });
    if (ev) this.emit(ev);
    return deleted;
  }

  // ---------- Runs & Lease State Machine (Atomic with Events) ----------

  startRun(
    taskId: string,
    input: {
      executorId: string;
      modelId?: string | null;
      reasoningEffort?: string | null;
      attachments?: Attachment[];
      logFilePath?: string | null;
      idempotencyKey?: string | null;
      requestFingerprint?: string | null;
      epoch?: number;
      resumeAttempt?:boolean;
      claims?: string[];
      cwd?: string | null;
      permLevel?: PermissionLevel | null;
    }
  ): { task: Task; run: Run; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);

      // F02 Guard: refuse starting a new run if an active run is NOT yet confirmed stopped
      if (task.activeRunId) {
        const activeRun = this.getRun(task.activeRunId);
        if (activeRun && activeRun.stopState !== "stop_confirmed") {
          throw new Error(
            `Refusing to start run on task ${taskId}: previous run ${activeRun.id} is in stop_state='${activeRun.stopState}' (must be stop_confirmed)`
          );
        }
      }

      if (this.receipts(taskId).some((r) => r.state === "未知")) throw Error("存在送达状态未知的补充，请先核对");
      const control = this.coordination(taskId);
      if (
        control.intent === "cancelled" ||
        ["cancelled", "archived"].includes(task.status) ||
        (input.epoch !== undefined && control.epoch !== input.epoch)
      )
        throw Error("任务控制已变化，停止派发");
      const nextLease = task.leaseVersion + 1;
      const runId = createId("run");
      const ts = nowIso();
      const project = task.projectId ? this.getProject(task.projectId) : null;
      // R2: Persist canonical real directory & effective permLevel directly on the Run
      // so write ownership survives project deletion or re-registration.
      const persistedCwd = canonicalizeDir(input.cwd ?? task.worktreePath ?? project?.rootPath ?? null);
      const persistedPermLevel: PermissionLevel = input.permLevel ?? task.permLevel;

      this.db
        .prepare(
          `INSERT INTO runs
            (id, task_id, lease_version, executor_id, model_id, reasoning_effort, cwd, perm_level, stop_state, log_file_path, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`
        )
        .run(
          runId,
          taskId,
          nextLease,
          input.executorId,
          input.modelId ?? null,
          input.reasoningEffort ?? null,
          persistedCwd,
          persistedPermLevel,
          input.logFilePath ?? null,
          ts
        );

      this.db
        .prepare(
          `UPDATE tasks SET stop_intent=NULL, active_run_id = ?, lease_version = ?, status = 'running', updated_at = ? WHERE id = ?`,
        )
        .run(runId, nextLease, ts, taskId);

      for (const id of input.claims ?? []) {
        if (
          !this.db
            .prepare(
              "UPDATE queued_supplements SET claimed_run=? WHERE id=? AND task_id=? AND status='pending' AND claimed_run IS NULL",
            )
            .run(runId, id, taskId).changes
        )
          throw Error("补充已被领取");
      }
      if (input.attachments) this.saveFiles(taskId, runId, input.attachments);
      const ev = this.appendEvent({
        idempotencyKey: input.idempotencyKey ?? undefined,
        taskId,
        runId,
        eventType: "run_started",
        payload: {
          executorId: input.executorId,
          modelId: input.modelId ?? null,
          reasoningEffort: input.reasoningEffort ?? null,
          leaseVersion: nextLease,
          requirementVersion: control.requirements,
          supplementIds: input.claims ?? [],
          ...(input.resumeAttempt?{resumeAttempt:true}:{}),
          ...(input.requestFingerprint ? { requestFingerprint: input.requestFingerprint } : {}),
        },
      });
      return { task: this.getTask(taskId)!, run: this.getRun(runId)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  releaseEventIdempotencyKey(idempotencyKey: string): void {
    this.db.prepare(`UPDATE events SET idempotency_key = NULL WHERE idempotency_key = ?`).run(idempotencyKey);
  }

  updateRunRuntimeInfo(runId: string, patch: { pid?: number | null; externalSessionId?: string | null }): void {
    const run = this.getRun(runId);
    if (!run) return;
    this.db
      .prepare(`UPDATE runs SET pid = ?, external_session_id = ? WHERE id = ?`)
      .run(
        patch.pid !== undefined ? patch.pid : run.pid,
        patch.externalSessionId !== undefined ? patch.externalSessionId : run.externalSessionId,
        runId
      );
  }

  markRunStopRequested(runId: string, reason: string): { run: Run; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const run = this.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      this.db.prepare(`UPDATE runs SET stop_state = 'stop_requested' WHERE id = ?`).run(runId);
      const ev = this.appendEvent({
        taskId: run.taskId,
        runId,
        eventType: "cancel_requested",
        payload: { reason, leaseVersion: run.leaseVersion },
      });
      return { run: this.getRun(runId)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  /**
   * F02 & Lease Guard: Confirms stop and finishes a run atomically.
   * Rejects stale lease updates so an old run can never overwrite a newer run's task state.
   */
  confirmRunStopped(
    runId: string,
    input: {
      stopEvidence: StopEvidence;
      nextTaskStatus?: TaskStatus;
      usage?: RunUsage | null;
      delivery?: Run["delivery"];
      resultSummary?: string | null;
      errorMessage?: string | null;
    }
  ): { appliedToTask: boolean; run: Run; task: Task; events: HarnessEvent[] } {
    const res = this.database.transaction(() => {
      const run = this.getRun(runId);
      if (!run) throw new Error(`Run not found: ${runId}`);
      const task = this.getTask(run.taskId)!;
      const ts = nowIso();
      const newStopState = input.stopEvidence.confirmed ? "stop_confirmed" : "stop_requested";

      this.db
        .prepare(
          `UPDATE runs
           SET stop_state = ?, stop_evidence_json = ?, usage_json = ?, delivery_json = COALESCE(?, delivery_json), result_summary = ?, error_message = ?, ended_at = ?,
               log_file_path = CASE WHEN ? THEN ? ELSE log_file_path END
           WHERE id = ?`
        )
        .run(
          newStopState,
          JSON.stringify(input.stopEvidence),
          input.usage || run.usage ? JSON.stringify({...run.usage,...input.usage}) : null,
          input.delivery ? JSON.stringify(input.delivery) : null,
          input.resultSummary ?? run.resultSummary,
          input.errorMessage ?? run.errorMessage,
          input.stopEvidence.confirmed ? ts : null,
          Number(input.stopEvidence.confirmed),
          run.logFilePath,
          runId
        );

      // Expire any pending approvals tied to this run (F01)
      this.db
        .prepare(`UPDATE approvals SET status = 'expired', resolved_at = ? WHERE run_id = ? AND status = 'pending'`)
        .run(ts, runId);

      const events: HarnessEvent[] = [];
      events.push(
        this.appendEvent({
          taskId: run.taskId,
          runId,
          eventType: "stop_confirmed",
          payload: {
            confirmed: input.stopEvidence.confirmed,
            method: input.stopEvidence.method,
            cancelSent: input.stopEvidence.cancelSent,
          },
        })
      );

      // Fencing check: only mutate task state if this run still holds the latest lease
      const isCurrentLease = task.leaseVersion === run.leaseVersion && task.activeRunId === run.id;
      let appliedToTask = false;
      if (isCurrentLease) {
        appliedToTask = true;
        const nextStatus =
          input.stopEvidence.confirmed && this.coordination(task.id).intent === "cancelled"
            ? "cancelled"
            : (input.nextTaskStatus ?? task.status);
        const clearActive = input.stopEvidence.confirmed ? null : task.activeRunId;
        this.db
          .prepare(`UPDATE tasks SET status = ?, active_run_id = ?, updated_at = ? WHERE id = ?`)
          .run(nextStatus, clearActive, ts, task.id);

        events.push(
          this.appendEvent({
            taskId: task.id,
            runId,
            eventType: "run_finished",
            payload: {
              from: task.status,
              to: nextStatus,
              leaseVersion: run.leaseVersion,
              error: input.errorMessage ?? null,
            },
          })
        );
      }

      return {
        appliedToTask,
        run: this.getRun(runId)!,
        task: this.getTask(task.id)!,
        events,
      };
    });

    for (const ev of res.events) this.emit(ev);
    return res;
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) as Row | undefined;
    return row ? mapRun(row) : null;
  }

  listRunsByTask(taskId: string): Run[] {
    const rows = this.db
      .prepare(`SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC`)
      .all(taskId) as Row[];
    return rows.map(mapRun);
  }

  // Fetch transcripts only for the task detail view, in one query across all turns.
  listDialogueRuns(taskId: string): Run[] {
    const rows = this.db.prepare(`
      SELECT r.*, m.value AS codex_messages
      FROM runs r LEFT JOIN task_metadata m
        ON m.task_id = r.task_id AND m.name = 'codexMessages:' || r.id
        AND r.executor_id = 'codex-exec'
      WHERE r.task_id = ? ORDER BY r.started_at DESC
    `).all(taskId) as Row[];
    return rows.map(row => {
      const run = mapRun(row);
      if (row.codex_messages) run.codexMessages = JSON.parse(String(row.codex_messages));
      return run;
    });
  }

  /**
   * T04 + CR-02 Daemon Restart Recovery:
   * Scans ALL runs that have not yet reached `stop_confirmed` (including runs left in `stop_requested`
   * from a prior restart). Keeps `ended_at = NULL` while the process group is still alive so subsequent
   * restarts re-probe and release the lock once the process exits.
   */
  listUnconfirmedRuns(): Run[] {
    const rows = this.db
      .prepare(`SELECT * FROM runs WHERE ended_at IS NULL OR stop_state != 'stop_confirmed' ORDER BY started_at DESC`)
      .all() as Row[];
    return rows.map(mapRun);
  }

  recoverInterruptedRunsOnBoot(
    isGroupAliveFn: (pid: number) => boolean,
    hasSubprocessFn: (executorId: string) => boolean = (id) => id !== "direct-llm"
  ): Task[] {
    const recovered: Task[] = [];
    const emitted: HarnessEvent[] = [];

    this.database.transaction(() => {
      const openRuns = this.db
        .prepare(`SELECT * FROM runs WHERE ended_at IS NULL OR stop_state != 'stop_confirmed'`)
        .all() as Row[];
      const ts = nowIso();

      for (const raw of openRuns) {
        const run = mapRun(raw);
        const usesSubprocess = hasSubprocessFn(run.executorId);
        let confirmedStopped: boolean;
        let method: StopEvidence["method"];
        let errorMessage: string;
        let previousProcessAlive: boolean | null;

        if (!usesSubprocess) {
          confirmedStopped = true;
          method = "no_subprocess_executor";
          errorMessage = "Daemon restarted while in-process HTTP run was active (no subprocess)";
          previousProcessAlive = false;
        } else if (run.pid !== null) {
          const alive = isGroupAliveFn(run.pid);
          confirmedStopped = !alive;
          method = alive ? "unconfirmed_alive" : "already_exited";
          errorMessage = alive
            ? "Daemon restarted while process group was still alive (stop unconfirmed)"
            : "Daemon restarted while run was active";
          previousProcessAlive = alive;
        } else {
          // M2-05: Missing PID for a subprocess executor cannot be proven exited -> preserve write lock!
          confirmedStopped = false;
          method = "pid_unknown";
          errorMessage = "Daemon restarted before subprocess PID was recorded (stop unconfirmed)";
          previousProcessAlive = null;
        }

        const stopState = confirmedStopped ? "stop_confirmed" : "stop_requested";
        const evidence: StopEvidence = {
          confirmed: confirmedStopped,
          pid: run.pid ?? undefined,
          cancelSent: false,
          method,
          exitCode: null,
          exitSignal: null,
          confirmedAt: ts,
        };

        this.db
          .prepare(
            `UPDATE runs
             SET stop_state = ?, stop_evidence_json = ?, error_message = ?, ended_at = ?
             WHERE id = ?`
          )
          .run(stopState, JSON.stringify(evidence), errorMessage, confirmedStopped ? ts : null, run.id);

        this.db
          .prepare(`UPDATE approvals SET status = 'expired', resolved_at = ? WHERE run_id = ? AND status = 'pending'`)
          .run(ts, run.id);

        this.db
          .prepare(
            `UPDATE tasks SET status = ?, active_run_id = ?, updated_at = ? WHERE id = ? AND active_run_id = ?`,
          )
          .run(
            confirmedStopped && this.coordination(run.taskId).intent === "cancelled" ? "cancelled" : "paused",
            confirmedStopped ? null : run.id,
            ts,
            run.taskId,
            run.id,
          );

        const ev = this.appendEvent({
          taskId: run.taskId,
          runId: run.id,
          eventType: "task_state_changed",
          payload: {
            reason: "daemon_restart_recovery",
            to: this.getTask(run.taskId)!.status,
            previousProcessAlive,
            stopMethod: method,
          },
        });
        emitted.push(ev);
        const t = this.getTask(run.taskId);
        if (t) recovered.push(t);
      }
    });

    for (const ev of emitted) this.emit(ev);
    return recovered;
  }

  // ---------- Approvals (F01 Atomic & Fail-Closed) ----------

  createApproval(input: {
    reason?: string;
    matchedRule?: string;
    taskId: string;
    runId: string;
    externalRequestId: string;
    toolName: string;
    toolSummary: string;
    toolArgs: Record<string, unknown>;
    options: PermissionOption[];
  }): { approval: Approval; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const id = createId("apr");
      const ts = nowIso();
      this.db
        .prepare(
          `INSERT INTO approvals
            (id, task_id, run_id, external_request_id, tool_name, tool_summary, tool_args_json, options_json, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
        )
        .run(
          id,
          input.taskId,
          input.runId,
          input.externalRequestId,
          input.toolName,
          input.toolSummary,
          JSON.stringify(input.toolArgs),
          JSON.stringify(input.options),
          ts
        );

      this.db
        .prepare(`UPDATE tasks SET status = 'needs_input', updated_at = ? WHERE id = ? AND active_run_id = ?`)
        .run(ts, input.taskId, input.runId);

      const ev = this.appendEvent({
        taskId: input.taskId,
        runId: input.runId,
        eventType: "approval_requested",
        payload: {
          reason: input.reason,
          matchedRule: input.matchedRule,
          approvalId: id,
          toolName: input.toolName,
          toolSummary: input.toolSummary,
          options: input.options,
        },
      });
      return { approval: this.getApproval(id)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  resolveApproval(
    approvalId: string,
    input: { runId: string; decision: PermissionDecision; reason?: string }
  ): { approval: Approval; outcome: PermissionOutcome; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const approval = this.getApproval(approvalId);
      if (!approval) throw new Error(`Approval not found: ${approvalId}`);
      const task = this.getTask(approval.taskId)!;
      const ts = nowIso();

      let outcome: PermissionOutcome;
      let status: Approval["status"];
      let selectedOptionId: string | null = null;
      let rejectReason: string | null = input.reason ?? null;

      if (approval.status !== "pending") {
        outcome = { outcome: "cancelled", reason: `approval_already_${approval.status}` };
        return {
          approval,
          outcome,
          event: this.appendEvent({
            taskId: approval.taskId,
            runId: approval.runId,
            eventType: "approval_resolved",
            payload: { approvalId, ignored: true, reason: outcome.reason },
          }),
        };
      }

      if (approval.runId !== input.runId || task.activeRunId !== approval.runId) {
        outcome = { outcome: "cancelled", reason: "stale_run_approval_rejected" };
        status = "expired";
        rejectReason = outcome.reason;
      } else {
        outcome = selectPermissionOption(approval.options, input.decision);
        if (outcome.outcome === "selected") {
          selectedOptionId = outcome.optionId;
          status =
            input.decision === "allow_for_task"
              ? "approved_for_task"
              : input.decision === "allow_once"
                ? "approved_once"
                : "rejected";
        } else {
          status = "cancelled_fail_closed";
          rejectReason = outcome.reason;
        }
      }

      this.db
        .prepare(
          `UPDATE approvals
           SET status = ?, selected_option_id = ?, reject_reason = ?, resolved_at = ?
           WHERE id = ?`
        )
        .run(status, selectedOptionId, rejectReason, ts, approvalId);

      if (task.activeRunId === approval.runId && task.status === "needs_input") {
        // WP-02 (A2): Stay in `needs_input` while other pending approvals remain on this run
        const remainingPending = Number(
          (
            this.db
              .prepare(`SELECT COUNT(*) AS cnt FROM approvals WHERE run_id = ? AND status = 'pending'`)
              .get(approval.runId) as { cnt: number }
          ).cnt
        );
        if (remainingPending === 0) {
          this.db.prepare(`UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ?`).run(ts, task.id);
        }
      }

      const ev = this.appendEvent({
        taskId: approval.taskId,
        runId: approval.runId,
        eventType: "approval_resolved",
        payload: {
          approvalId,
          decision: input.decision,
          status,
          selectedOptionId,
          reason: rejectReason,
        },
      });
      return { approval: this.getApproval(approvalId)!, outcome, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  recordAutoResolvedApproval(input: {
    taskId: string;
    runId: string;
    externalRequestId: string;
    toolName: string;
    toolSummary: string;
    toolArgs: Record<string, unknown>;
    options: PermissionOption[];
    status: "auto_approved_by_policy" | "rejected" | "cancelled_fail_closed";
    selectedOptionId: string | null;
    reason: string;
    matchedRule?: string;
  }): { approval: Approval; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const id = createId("apr");
      const ts = nowIso();
      this.db
        .prepare(
          `INSERT INTO approvals
            (id, task_id, run_id, external_request_id, tool_name, tool_summary, tool_args_json, options_json, status, selected_option_id, reject_reason, created_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.taskId,
          input.runId,
          input.externalRequestId,
          input.toolName,
          input.toolSummary,
          JSON.stringify(input.toolArgs),
          JSON.stringify(input.options),
          input.status,
          input.selectedOptionId,
          input.reason,
          ts,
          ts
        );

      const ev = this.appendEvent({
        taskId: input.taskId,
        runId: input.runId,
        eventType: "approval_resolved",
        payload: {
          approvalId: id,
          toolName: input.toolName,
          toolSummary: input.toolSummary,
          status: input.status,
          selectedOptionId: input.selectedOptionId,
          reason: input.reason,
          matchedRule: input.matchedRule ?? null,
          automated: true,
        },
      });
      return { approval: this.getApproval(id)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  getApproval(id: string): Approval | null {
    const row = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as Row | undefined;
    return row ? mapApproval(row) : null;
  }

  listApprovals(taskId?: string): Approval[] {
    const rows = taskId
      ? (this.db.prepare(`SELECT * FROM approvals WHERE task_id = ? ORDER BY created_at DESC`).all(taskId) as Row[])
      : (this.db.prepare(`SELECT * FROM approvals ORDER BY created_at DESC`).all() as Row[]);
    return rows.map(mapApproval);
  }

  // ---------- Artifacts & Review Snapshots ----------

  createArtifact(input: {
    taskId: string;
    runId?: string | null;
    artifactType: string;
    filePath: string;
    sha256: string;
    sizeBytes: number;
  }): Artifact {
    const id = createId("art");
    const ts = nowIso();
    const row = this.db
      .prepare(`SELECT MAX(version) AS max_v FROM artifacts WHERE task_id = ? AND artifact_type = ?`)
      .get(input.taskId, input.artifactType) as Row | undefined;
    const version = (row?.max_v ? Number(row.max_v) : 0) + 1;

    this.db
      .prepare(
        `INSERT INTO artifacts
          (id, task_id, run_id, artifact_type, version, file_path, sha256, size_bytes, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'READY', ?)`
      )
      .run(id, input.taskId, input.runId ?? null, input.artifactType, version, input.filePath, input.sha256, input.sizeBytes, ts);
    return this.getArtifact(id)!;
  }

  getArtifact(id: string): Artifact | null {
    const row = this.db.prepare(`SELECT * FROM artifacts WHERE id = ?`).get(id) as Row | undefined;
    return row ? mapArtifact(row) : null;
  }

  listArtifacts(taskId: string): Artifact[] {
    const rows = this.db
      .prepare(`SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at DESC`)
      .all(taskId) as Row[];
    return rows.map(mapArtifact);
  }

  createReviewSnapshot(input: {
    taskId: string;
    runId?: string | null;
    targetBranch: string;
    baseCommit: string;
    worktreeHead: string;
    candidateTreeHash: string;
    indexTreeHash: string;
    changedFiles: string[];
    diffArtifactId?: string | null;
    verificationStatus?: VerificationStatus;
    verificationEvidence?: string | null;
    executorSelfReport?: string | null;
  }): { snapshot: ReviewSnapshot; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const id = createId("snp");
      const ts = nowIso();
      this.db
        .prepare(
          `INSERT INTO review_snapshots
            (id, task_id, run_id, target_branch, base_commit, worktree_head, candidate_tree_hash, index_tree_hash, changed_files_json, diff_artifact_id, verification_status, verification_evidence, executor_self_report, merge_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
        )
        .run(
          id,
          input.taskId,
          input.runId ?? null,
          input.targetBranch,
          input.baseCommit,
          input.worktreeHead,
          input.candidateTreeHash,
          input.indexTreeHash,
          JSON.stringify(input.changedFiles),
          input.diffArtifactId ?? null,
          input.verificationStatus ?? "unverified",
          input.verificationEvidence ?? null,
          input.executorSelfReport ?? null,
          ts
        );

      const ev = this.appendEvent({
        taskId: input.taskId,
        runId: input.runId ?? null,
        eventType: "snapshot_captured",
        payload: {
          snapshotId: id,
          targetBranch: input.targetBranch,
          candidateTreeHash: input.candidateTreeHash,
          changedFileCount: input.changedFiles.length,
          verificationStatus: input.verificationStatus ?? "unverified",
        },
      });
      return { snapshot: this.getReviewSnapshot(id)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  updateReviewSnapshotVerification(
    snapshotId: string,
    verificationStatus: VerificationStatus,
    verificationEvidence: string | null
  ): { snapshot: ReviewSnapshot; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const snap = this.getReviewSnapshot(snapshotId);
      if (!snap) throw new Error(`ReviewSnapshot not found: ${snapshotId}`);
      this.db
        .prepare(`UPDATE review_snapshots SET verification_status = ?, verification_evidence = ? WHERE id = ?`)
        .run(verificationStatus, verificationEvidence, snapshotId);

      const ev = this.appendEvent({
        taskId: snap.taskId,
        runId: snap.runId,
        eventType: "snapshot_captured",
        payload: {
          snapshotId,
          targetBranch: snap.targetBranch,
          candidateTreeHash: snap.candidateTreeHash,
          changedFileCount: snap.changedFiles.length,
          verificationStatus,
          verified: true,
        },
      });
      return { snapshot: this.getReviewSnapshot(snapshotId)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  updateReviewSnapshotMerge(
    snapshotId: string,
    mergeStatus: MergeStatus,
    mergedCommit?: string | null,
    detail?: string
  ): { snapshot: ReviewSnapshot; event: HarnessEvent } {
    const res = this.database.transaction(() => {
      const snap = this.getReviewSnapshot(snapshotId);
      if (!snap) throw new Error(`ReviewSnapshot not found: ${snapshotId}`);
      this.db
        .prepare(`UPDATE review_snapshots SET merge_status = ?, merged_commit = ? WHERE id = ?`)
        .run(mergeStatus, mergedCommit ?? null, snapshotId);

      const ev = this.appendEvent({
        taskId: snap.taskId,
        runId: snap.runId,
        eventType: "merge_attempted",
        payload: { snapshotId, mergeStatus, mergedCommit: mergedCommit ?? null, detail: detail ?? null },
      });
      return { snapshot: this.getReviewSnapshot(snapshotId)!, event: ev };
    });
    this.emit(res.event);
    return res;
  }

  getReviewSnapshot(id: string): ReviewSnapshot | null {
    const row = this.db.prepare(`SELECT * FROM review_snapshots WHERE id = ?`).get(id) as Row | undefined;
    return row ? mapReviewSnapshot(row) : null;
  }

  listReviewSnapshots(taskId: string): ReviewSnapshot[] {
    const rows = this.db
      .prepare(`SELECT * FROM review_snapshots WHERE task_id = ? ORDER BY created_at DESC`)
      .all(taskId) as Row[];
    return rows.map(mapReviewSnapshot);
  }

  // ---------- Executor Configs ----------

  upsertExecutorConfig(input: {
    executorId: string;
    displayName: string;
    enabled?: boolean;
    maxConcurrency?: number;
    defaultModel?: string | null;
    config?: Record<string, unknown>;
    capabilities: ExecutorCapabilities;
  }): ExecutorConfig {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO executor_configs
          (executor_id, display_name, enabled, max_concurrency, default_model, config_json, capabilities_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(executor_id) DO UPDATE SET
           display_name = excluded.display_name,
           enabled = excluded.enabled,
           max_concurrency = excluded.max_concurrency,
           default_model = excluded.default_model,
           config_json = excluded.config_json,
           capabilities_json = excluded.capabilities_json,
           updated_at = excluded.updated_at`
      )
      .run(
        input.executorId,
        input.displayName,
        input.enabled === false ? 0 : 1,
        input.maxConcurrency ?? 2,
        input.defaultModel ?? null,
        JSON.stringify(input.config ?? {}),
        JSON.stringify(input.capabilities),
        ts
      );
    return this.getExecutorConfig(input.executorId)!;
  }

  setExecutorCooldown(executorId: string, cooldownUntil: string | null): void {
    this.db
      .prepare(`UPDATE executor_configs SET cooldown_until = ?, updated_at = ? WHERE executor_id = ?`)
      .run(cooldownUntil, nowIso(), executorId);
  }

  getExecutorConfig(executorId: string): ExecutorConfig | null {
    const row = this.db.prepare(`SELECT * FROM executor_configs WHERE executor_id = ?`).get(executorId) as
      | Row
      | undefined;
    return row ? mapExecutorConfig(row) : null;
  }

  listExecutorConfigs(): ExecutorConfig[] {
    const rows = this.db.prepare(`SELECT * FROM executor_configs ORDER BY executor_id ASC`).all() as Row[];
    return rows.map(mapExecutorConfig);
  }

  // ---------- Super Assistant Persistent Chat History ----------

  appendAssistantMessage(input: {
    fileNames?:string[];
    id: string;
    projectId: string | null;
    scopeLabel: string;
    inputText: string;
    result: CommandRouteResult;
  }): AssistantMessageRecord {
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO assistant_messages
          (id, project_id, scope_label, input_text, result_json, file_names, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.projectId,
        input.scopeLabel,
        input.inputText,
        JSON.stringify(input.result),
        input.fileNames?.length?JSON.stringify(input.fileNames):null,
        createdAt
      );
    return {
      id: input.id,
      projectId: input.projectId,
      scopeLabel: input.scopeLabel,
      inputText: input.inputText,
      result: input.result,
      createdAt,
    };
  }

  listAssistantMessages(opts: { projectId?: string | null; limit?: number } = {}): AssistantMessageRecord[] {
    const limit = opts.limit ?? 80;
    let rows: Row[];
    if (opts.projectId === undefined) {
      rows = this.db
        .prepare(`SELECT * FROM assistant_messages ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(limit) as Row[];
    } else if (opts.projectId === null) {
      rows = this.db
        .prepare(`SELECT * FROM assistant_messages WHERE project_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(limit) as Row[];
    } else {
      rows = this.db
        .prepare(`SELECT * FROM assistant_messages WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(opts.projectId, limit) as Row[];
    }
    return rows.reverse().map((r) => ({
      id: String(r.id),
      projectId: (r.project_id as string | null) ?? null,
      scopeLabel: String(r.scope_label),
      inputText: String(r.input_text),
      ...(r.file_names?{fileNames:JSON.parse(String(r.file_names))}:{}),
      result: JSON.parse(String(r.result_json)) as CommandRouteResult,
      createdAt: String(r.created_at),
    }));
  }

  clearAssistantMessages(projectId?: string | null): number {
    if (projectId === undefined) {
      return Number(this.db.prepare(`DELETE FROM assistant_messages`).run().changes);
    }
    if (projectId === null) {
      return Number(this.db.prepare(`DELETE FROM assistant_messages WHERE project_id IS NULL`).run().changes);
    }
    return Number(this.db.prepare(`DELETE FROM assistant_messages WHERE project_id = ?`).run(projectId).changes);
  }

  // ---------- Persisted Queued Supplements (CR-07) ----------

  enqueueSupplement(input: {
    id?: string;
    attachments?: Attachment[];
    taskId: string;
    text: string;
    executorId?: string;
    modelId?: string;
    reasoningEffort?: string;
    permLevelOverride?: PermissionLevel;
    approvalPolicy?: ApprovalPolicy;
  }): {
    id: string;
    taskId: string;
    text: string;
    executorId?: string;
    modelId?: string;
    reasoningEffort?: string;
    permLevelOverride?: PermissionLevel;
    approvalPolicy?: ApprovalPolicy;
    createdAt: string;
  } {
    return this.database.transaction(() => {
      const id = input.id ?? createId("qsp");
      if (input.attachments) this.saveFiles(input.taskId, id, input.attachments);
      const createdAt = nowIso();
      this.db
        .prepare(
          `INSERT INTO queued_supplements
          (id, task_id, text, executor_id, model_id, reasoning_effort, perm_level_override, approval_policy, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          id,
          input.taskId,
          input.text,
          input.executorId ?? null,
          input.modelId ?? null,
          input.reasoningEffort ?? null,
          input.permLevelOverride ?? null,
          input.approvalPolicy ?? null,
          createdAt,
        );
      return {
        id,
        taskId: input.taskId,
        text: input.text,
        executorId: input.executorId,
        modelId: input.modelId,
        reasoningEffort: input.reasoningEffort,
        permLevelOverride: input.permLevelOverride,
        approvalPolicy: input.approvalPolicy,
        createdAt,
      };
    });
  }

  listPendingSupplements(taskId: string): Array<{
    id: string;
    text: string;
    executorId?: string;
    modelId?: string;
    reasoningEffort?: string;
    permLevelOverride?: PermissionLevel;
    approvalPolicy?: ApprovalPolicy;
    createdAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM queued_supplements WHERE task_id = ? AND status = 'pending' AND claimed_run IS NULL ORDER BY created_at ASC, rowid ASC`,
      )
      .all(taskId) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      text: String(r.text),
      executorId: (r.executor_id as string | null) ?? undefined,
      modelId: (r.model_id as string | null) ?? undefined,
      reasoningEffort: (r.reasoning_effort as string | null) ?? undefined,
      permLevelOverride: (r.perm_level_override as PermissionLevel | null) ?? undefined,
      approvalPolicy: (r.approval_policy as ApprovalPolicy | null) ?? undefined,
      createdAt: String(r.created_at),
    }));
  }

  consumePendingSupplements(taskId: string): Array<{
    id: string;
    text: string;
    executorId?: string;
    modelId?: string;
    reasoningEffort?: string;
    permLevelOverride?: PermissionLevel;
    approvalPolicy?: ApprovalPolicy;
    createdAt: string;
  }> {
    return this.database.transaction(() => {
      const items = this.listPendingSupplements(taskId);
      if (items.length > 0) {
        this.db
          .prepare(`UPDATE queued_supplements SET status = 'consumed' WHERE task_id = ? AND status = 'pending'`)
          .run(taskId);
      }
      return items;
    });
  }

  releaseClaims(runId: string) {
    this.db
      .prepare("UPDATE queued_supplements SET claimed_run=NULL WHERE claimed_run=? AND status='pending'")
      .run(runId);
  }

  markSupplementsConsumed(ids: string[]): number {
    if (ids.length === 0) return 0;
    return this.database.transaction(() => {
      let updated = 0;
      const stmt = this.db.prepare(`UPDATE queued_supplements SET status = 'consumed' WHERE id = ? AND status = 'pending'`);
      for (const id of ids) {
        updated += Number(stmt.run(id).changes);
      }
      return updated;
    });
  }

  supersedePendingSupplements(taskId: string): number {
    return Number(
      this.db
        .prepare(`UPDATE queued_supplements SET status = 'superseded' WHERE task_id = ? AND status = 'pending'`)
        .run(taskId).changes
    );
  }

  supersedeSupplementsByIds(ids: string[]): number {
    if (ids.length === 0) return 0;
    return this.database.transaction(() => {
      let updated = 0;
      const stmt = this.db.prepare(
        `UPDATE queued_supplements SET status = 'superseded' WHERE id = ? AND status = 'pending'`
      );
      for (const id of ids) {
        updated += Number(stmt.run(id).changes);
      }
      return updated;
    });
  }
}
