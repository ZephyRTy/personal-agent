import { z } from "zod";

export const ScopePartitionSchema = z.enum(["work", "personal"]);
export type ScopePartition = z.infer<typeof ScopePartitionSchema>;

export const PermissionLevelSchema = z.enum(["read_only", "worktree_write"]);
export type PermissionLevel = z.infer<typeof PermissionLevelSchema>;

export const ApprovalPolicySchema = z.enum(["strict", "on_request", "auto_workspace", "full_auto"]);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>;

export const TaskStatusSchema = z.enum([
  "queued",
  "running",
  "needs_input",
  "paused",
  "rate_limited",
  "ready_for_review",
  "accepted",
  "answered", // Desktop projection for read-only answers, preserving the M2 lifecycle on disk.
  "archived",
  "cancelled",
  "failed",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const RunStopStateSchema = z.enum(["idle", "running", "stop_requested", "stop_confirmed"]);
export type RunStopState = z.infer<typeof RunStopStateSchema>;

export const VerificationStatusSchema = z.enum(["verified_pass", "failed", "unverified"]);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

export const MergeStatusSchema = z.enum([
  "pending",
  "applied",
  "merged",
  "conflict",
  "rejected_stale",
  "discarded",
]);
export type MergeStatus = z.infer<typeof MergeStatusSchema>;

export const ExecutorCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  approvalGate: z.boolean(),
  cooperativeCancel: z.boolean(),
  sessionResume: z.boolean(),
  worktreeWrite: z.boolean(),
  structuredOutput: z.boolean(),
  quotaQuery: z.boolean(),
  verifiedLevel: z.enum(["verified", "experimental", "unverified"]),
});
export type ExecutorCapabilities = z.infer<typeof ExecutorCapabilitiesSchema>;

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  isGitRepo: z.boolean(),
  currentBranch: z.string().nullable().optional(),
  defaultBranch: z.string().nullable(),
  scopePartition: ScopePartitionSchema,
  defaultExecutorId: z.string(),
  defaultModel: z.string().nullable().optional(),
  defaultEffort: z.string().nullable().optional(),
  directAuthorized: z.boolean().optional(),
  postVerify: z.boolean().optional(),
  defaultDeliveryMode: z.enum(["isolated","direct"]).optional(),
  defaultPermLevel: PermissionLevelSchema,
  defaultApprovalPolicy: ApprovalPolicySchema.default("on_request"),
  autoRouteEnabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const CreateProjectInputSchema = z.object({
  name: z.string().min(1),
  rootPath: z.string().min(1),
  scopePartition: ScopePartitionSchema.default("work"),
  defaultExecutorId: z.string().default("agy-acp"),
  defaultModel: z.string().nullable().optional(),
  defaultEffort: z.string().nullable().optional(),
  directAuthorized: z.boolean().optional(),
  postVerify: z.boolean().optional(),
  defaultDeliveryMode: z.enum(["isolated","direct"]).optional(),
  defaultPermLevel: PermissionLevelSchema.optional(),
  defaultApprovalPolicy: ApprovalPolicySchema.optional(),
  autoRouteEnabled: z.boolean().optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

export const UpdateProjectInputSchema = z.object({
  name: z.string().min(1).optional(),
  defaultExecutorId: z.string().min(1).optional(),
  defaultModel: z.string().nullable().optional(),
  defaultEffort: z.string().nullable().optional(),
  directAuthorized: z.boolean().optional(),
  postVerify: z.boolean().optional(),
  defaultDeliveryMode: z.enum(["isolated","direct"]).optional(),
  defaultPermLevel: PermissionLevelSchema.optional(),
  defaultApprovalPolicy: ApprovalPolicySchema.optional(),
  autoRouteEnabled: z.boolean().optional(),
  scopePartition: ScopePartitionSchema.optional(),
});
export type UpdateProjectInput = z.infer<typeof UpdateProjectInputSchema>;

export const DeliverySchema = z.object({
  status: z.enum(["complete", "partial", "blocked", "unverified", "cancelled"]),
  reason: z.string().optional(),
  upstream: z.string(),
  reviewed: z.boolean(),
  artifactId: z.string().optional(),
});
export type Delivery = z.infer<typeof DeliverySchema>;

export const TaskSchema = z.object({
  directRoot: z.string().optional(),
  progress:z.object({summary:z.string(),needsAction:z.boolean(),seq:z.number().optional(),
    shadow: z.object({
      calls: z.number(), summary: z.string().optional(),
      advice: z.object({ triggers: z.array(z.string()), sources: z.array(z.number()),
        durationMs: z.number(), impact: z.string().optional() }).optional(),
    }).optional(),
    verification:z.string(),kernel:z.boolean(),requirements:z.number()}).optional(),
  consumption: z.object({known:z.number(),calls:z.number(),total:z.number()}).optional(),
  latestResult: z.object({ delivery: DeliverySchema.optional(), runId: z.string(), summary: z.string(), error: z.string().nullable(), files: z.array(z.string()) }).optional(),
  dispatchContext: z.object({
    version: z.literal(1),
    sourceId: z.string(),
    digest: z.string(),
    instruction: z.string(),
    excerpt: z.string(),
  }).optional(),
  id: z.string(),
  projectId: z.string().nullable(),
  title: z.string().min(1),
  goal: z.string().min(1),
  constraints: z.array(z.string()),
  completedItems: z.array(z.string()),
  nextStep: z.string().nullable(),
  status: TaskStatusSchema,
  permLevel: PermissionLevelSchema,
  approvalPolicy: ApprovalPolicySchema.default("on_request"),
  reasoningEffort: z.string().nullable().optional(),
  targetBranch: z.string().nullable(),
  baseCommit: z.string().nullable(),
  worktreeBranch: z.string().nullable(),
  worktreePath: z.string().nullable(),
  activeRunId: z.string().nullable(),
  leaseVersion: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Task = z.infer<typeof TaskSchema>;

export const StopEvidenceSchema = z.object({
  confirmed: z.boolean(),
  pid: z.number().int().optional(),
  cancelSent: z.boolean(),
  method: z.enum([
    "already_exited",
    "sigterm_group",
    "sigkill_group",
    "unconfirmed_alive",
    "pid_unknown",
    "no_subprocess_executor",
    "manual_confirm",
  ]),
  exitCode: z.number().int().nullable(),
  exitSignal: z.string().nullable(),
  confirmedAt: z.string(),
});
export type StopEvidence = z.infer<typeof StopEvidenceSchema>;

export const RunUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedWriteTokens: z.number().int().nonnegative().optional(),
  cachedReadTokens: z.number().int().nonnegative().optional(),
  thoughtTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type RunUsage = z.infer<typeof RunUsageSchema>;

export const CodexMessageSchema = z.object({
  index: z.number().int().nonnegative(),
  revision: z.number().int().positive(),
  text: z.string(),
  complete: z.boolean(),
});
export type CodexMessage = z.infer<typeof CodexMessageSchema>;

export const RunSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  leaseVersion: z.number().int().nonnegative(),
  executorId: z.string(),
  modelId: z.string().nullable(),
  reasoningEffort: z.string().nullable().optional(),
  externalSessionId: z.string().nullable(),
  pid: z.number().int().nullable(),
  cwd: z.string().nullable().optional(),
  permLevel: PermissionLevelSchema.nullable().optional(),
  stopState: RunStopStateSchema,
  stopEvidence: StopEvidenceSchema.nullable(),
  logFilePath: z.string().nullable(),
  usage: RunUsageSchema.nullable(),
  delivery: DeliverySchema.optional(),
  resultSummary: z.string().nullable(),
  codexMessages: z.array(CodexMessageSchema).optional(),
  errorMessage: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
});
export type Run = z.infer<typeof RunSchema>;

export const EventTypeSchema = z.enum([
  "user_input",
  "route_decision",
  "task_created",
  "task_supplemented",
  "task_state_changed",
  "run_started",
  "run_finished",
  "approval_requested",
  "approval_resolved",
  "cancel_requested",
  "stop_confirmed",
  "handoff_started",
  "snapshot_captured",
  "merge_attempted",
  "worktree_cleaned",
  "upstream_diagnostic",
  "run_progress",
  "plan_updated",
  "verification",
]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const TaskPlanStepStatusSchema = z.enum(["pending", "in_progress", "done", "skipped", "failed"]);
export type TaskPlanStepStatus = z.infer<typeof TaskPlanStepStatusSchema>;

export const TaskPlanStepSchema = z.object({
  title: z.string().min(1),
  status: TaskPlanStepStatusSchema,
});
export type TaskPlanStep = z.infer<typeof TaskPlanStepSchema>;

export function normalizePlanSteps(raw: unknown): TaskPlanStep[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? (raw as Record<string, unknown>).steps ??
        (raw as Record<string, unknown>).plan ??
        (raw as Record<string, unknown>).entries ??
        (raw as Record<string, unknown>).todos
      : null;
  if (!Array.isArray(list)) return [];
  const out: TaskPlanStep[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const title = String(obj.title ?? obj.step ?? obj.content ?? obj.label ?? "").trim();
    if (!title) continue;
    const rawStatus = String(obj.status ?? "pending").toLowerCase().trim();
    let status: TaskPlanStepStatus = "pending";
    if (rawStatus === "done" || rawStatus === "completed" || rawStatus === "complete" || rawStatus === "finished") {
      status = "done";
    } else if (rawStatus === "in_progress" || rawStatus === "inprogress" || rawStatus === "running" || rawStatus === "active") {
      status = "in_progress";
    } else if (rawStatus === "failed" || rawStatus === "error") {
      status = "failed";
    } else if (rawStatus === "skipped" || rawStatus === "cancelled" || rawStatus === "canceled") {
      status = "skipped";
    }
    out.push({ title: title.slice(0, 160), status });
    if (out.length >= 20) break;
  }
  return out;
}

export const EventSchema = z.object({
  seq: z.number().int().positive(),
  idempotencyKey: z.string().nullable(),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  eventType: EventTypeSchema,
  payload: z.record(z.unknown()),
  createdAt: z.string(),
});
export type HarnessEvent = z.infer<typeof EventSchema>;

export const PermissionOptionSchema = z.object({
  optionId: z.string(),
  name: z.string(),
  kind: z.string(),
});
export type PermissionOption = z.infer<typeof PermissionOptionSchema>;

export const ApprovalStatusSchema = z.enum([
  "pending",
  "approved_once",
  "approved_for_task",
  "auto_approved_by_policy",
  "rejected",
  "cancelled_fail_closed",
  "expired",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string(),
  externalRequestId: z.string(),
  toolName: z.string(),
  toolSummary: z.string(),
  toolArgs: z.record(z.unknown()),
  options: z.array(PermissionOptionSchema),
  status: ApprovalStatusSchema,
  selectedOptionId: z.string().nullable(),
  rejectReason: z.string().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const ReviewSnapshotSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string().nullable(),
  targetBranch: z.string(),
  baseCommit: z.string(),
  worktreeHead: z.string(),
  candidateTreeHash: z.string(),
  indexTreeHash: z.string().nullable(),
  changedFiles: z.array(z.string()),
  diffArtifactId: z.string().nullable(),
  verificationStatus: VerificationStatusSchema,
  verificationEvidence: z.string().nullable(),
  executorSelfReport: z.string().nullable(),
  mergeStatus: MergeStatusSchema,
  mergedCommit: z.string().nullable(),
  createdAt: z.string(),
});
export type ReviewSnapshot = z.infer<typeof ReviewSnapshotSchema>;

export const ArtifactStatusSchema = z.enum(["WRITING", "READY", "CORRUPTED", "EXPIRED"]);
export type ArtifactStatus = z.infer<typeof ArtifactStatusSchema>;

export const ArtifactSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string().nullable(),
  artifactType: z.string(),
  version: z.number().int().positive(),
  filePath: z.string(),
  sha256: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  status: ArtifactStatusSchema,
  createdAt: z.string(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const ExecutorConfigSchema = z.object({
  executorId: z.string(),
  displayName: z.string(),
  enabled: z.boolean(),
  maxConcurrency: z.number().int().positive(),
  defaultModel: z.string().nullable(),
  config: z.record(z.unknown()),
  capabilities: ExecutorCapabilitiesSchema,
  cooldownUntil: z.string().nullable(),
  updatedAt: z.string(),
});
export type ExecutorConfig = z.infer<typeof ExecutorConfigSchema>;
