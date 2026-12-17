import { AttachmentsSchema } from "./attachments.ts";
import { z } from "zod";
import { ApprovalPolicySchema, EventSchema, PermissionLevelSchema, TaskSchema } from "./schemas.ts";

export const CONTEXT_LIMIT = 6000;
const ContextSelectionSchema = z.object({
  sourceId: z.string().min(1),
  digest: z.string().length(64),
  excerpt: z.string().trim().min(1).max(CONTEXT_LIMIT),
});
export type ContextSelection = z.infer<typeof ContextSelectionSchema>;

export const RunOptionsSchema = z.object({
  shadow: z.boolean(),
  kernel: z.boolean(),
}).strict();
export type RunOptions = z.infer<typeof RunOptionsSchema>;

export const SubmitCommandInputSchema = z.object({
  targetPaths: z.array(z.string().min(1).max(512)).max(64).optional(),
  runOptions: RunOptionsSchema.optional(),
  attachments: AttachmentsSchema.optional(),
  baseline:z.object({ref:z.string().min(1).max(256),digest:z.string().length(64)}).optional(),
  parent:z.string().optional(),
  contextNote:z.string().max(6000).optional(),
  expectedBranch: z.string().optional(),
  deliveryMode: z.enum(["isolated","direct"]).optional(),
  referenceRunId: z.string().min(1).optional(),
  contextSelection: ContextSelectionSchema.optional(),
  idempotencyKey: z.string().min(1),
  text: z.string().min(1),
  projectId: z.string().optional(),
  taskId: z.string().optional(),
  executorId: z.string().optional(),
  modelId: z.string().optional(),
  reasoningEffort: z.string().optional(),
  permLevel: PermissionLevelSchema.optional(),
  approvalPolicy: ApprovalPolicySchema.optional(),
  constraints: z.array(z.string()).optional(),
  forceNewTask: z.boolean().optional(),
  source: z.enum(["assistant", "task"]).optional(),
  scopeLabel: z.string().optional(),
  controlAction: z.enum(["pause", "resume", "cancel"]).optional(),
  disambiguationId: z.string().optional(),
});
export type SubmitCommandInput = z.infer<typeof SubmitCommandInputSchema>;

export const VerifyTaskInputSchema = z.object({
  command: z.string().min(1).optional(),
});
export type VerifyTaskInput = z.infer<typeof VerifyTaskInputSchema>;

export const AppendTaskInputSchema = z.object({
  supplementId: z.string().min(1).max(128).optional(),
  attachments: AttachmentsSchema.optional(),
  text: z.string().min(1),
  mode: z.enum(["interrupt", "queue"]).default("interrupt"),
  executorId: z.string().optional(),
  modelId: z.string().optional(),
  reasoningEffort: z.string().optional(),
  permLevelOverride: PermissionLevelSchema.optional(),
  approvalPolicy: ApprovalPolicySchema.optional(),
  addAsConstraint: z.boolean().default(false),
});
export type AppendTaskInput = z.infer<typeof AppendTaskInputSchema>;

export const DisambiguationCandidateSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  status: z.string(),
  projectId: z.string().nullable(),
});
export type DisambiguationCandidate = z.infer<typeof DisambiguationCandidateSchema>;

export const CommandRouteResultSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("context_preview"),
    deduplicated: z.boolean(),
    sources: z.array(z.object({
      sourceId: z.string(),
      createdAt: z.string(),
      digest: z.string(),
      original: z.string(),
      excerpt: z.string(),
      warning: z.string().optional(),
      permLevel: PermissionLevelSchema,
      objective: z.string(),
    })),
  }),
  z.object({
    action: z.literal("task_created"),
    deduplicated: z.boolean().default(false),
    task: TaskSchema,
    runId: z.string().nullable(),
    executorId: z.string().optional(),
    modelId: z.string().nullable().optional(),
    routingReason: z.string().optional(),
  }),
  z.object({
    action: z.literal("task_appended"),
    deduplicated: z.boolean().default(false),
    taskId: z.string(),
    message: z.string(),
    queued: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("control_executed"),
    deduplicated: z.boolean().default(false),
    control: z.enum(["pause", "resume", "cancel"]),
    taskId: z.string(),
    status: z.string(),
  }),
  z.object({
    action: z.literal("disambiguation_required"),
    runOptions: RunOptionsSchema.optional(),
    deduplicated: z.boolean().default(false),
    prompt: z.string(),
    candidates: z.array(DisambiguationCandidateSchema),
    kind: z.enum(["supplement", "control"]).optional(),
    controlAction: z.enum(["pause", "resume", "cancel"]).optional(),
    disambiguationId: z.string().optional(),
    allowCreateNew: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("direct_reply"),
    evidence:z.array(z.object({taskId:z.string(),seq:z.number().optional(),title:z.string()})).optional(),
    deduplicated: z.boolean().default(false),
    reply: z.string(),
    executorId: z.string(),
  }),
]);
export type CommandRouteResult = z.infer<typeof CommandRouteResultSchema>;

export const AssistantMessageRecordSchema = z.object({
  fileNames: z.array(z.string()).optional(),
  id: z.string(),
  projectId: z.string().nullable(),
  scopeLabel: z.string(),
  inputText: z.string(),
  result: CommandRouteResultSchema,
  createdAt: z.string(),
});
export type AssistantMessageRecord = z.infer<typeof AssistantMessageRecordSchema>;

export const ResolveApprovalInputSchema = z.object({
  runId: z.string().min(1),
  decision: z.enum(["allow_once", "allow_for_task", "reject_once"]),
  reason: z.string().optional(),
});
export type ResolveApprovalInput = z.infer<typeof ResolveApprovalInputSchema>;

export const UpdateTaskPolicyInputSchema = z.object({
  approvalPolicy: ApprovalPolicySchema,
  applyMode: z.enum(["auto", "pause_and_apply"]).optional(),
});
export type UpdateTaskPolicyInput = z.infer<typeof UpdateTaskPolicyInputSchema>;

export const RecheckStopInputSchema = z.object({
  forceManualConfirm: z.boolean().optional(),
});
export type RecheckStopInput = z.infer<typeof RecheckStopInputSchema>;

export const MergeTaskInputSchema = z.object({
  snapshotId: z.string().min(1),
  commitMessage: z.string().optional(),
});
export type MergeTaskInput = z.infer<typeof MergeTaskInputSchema>;

export const ApplyTaskInputSchema = z.object({
  snapshotId: z.string().min(1),
});
export type ApplyTaskInput = z.infer<typeof ApplyTaskInputSchema>;

export const ConfirmDiscardInputSchema = z.object({
  confirmDiscard: z.boolean().optional(),
});
export type ConfirmDiscardInput = z.infer<typeof ConfirmDiscardInputSchema>;

export const UndeliveredSummarySchema = z.object({
  hasAny: z.boolean(),
  hasUncommitted: z.boolean(),
  unmergedCommitCount: z.number().int().nonnegative(),
  hasCandidateDiff: z.boolean(),
  changedFileCount: z.number().int().nonnegative(),
  changedFiles: z.array(z.string()),
  worktreeBranch: z.string().nullable(),
  targetBranch: z.string().nullable(),
});
export type UndeliveredSummary = z.infer<typeof UndeliveredSummarySchema>;

export const HandoffTaskInputSchema = z.object({
  omitPreviousSummary:z.boolean().optional(),
  previewRunId:z.string().optional(),
  idempotencyKey: z.string().optional(),
  executorId: z.string().min(1),
  modelId: z.string().optional(),
  reasoningEffort: z.string().optional(),
  additionalInstruction: z.string().optional(),
  permLevelOverride: PermissionLevelSchema.optional(),
  approvalPolicy: ApprovalPolicySchema.optional(),
  forceFreshSession: z.boolean().optional(),
});
export type HandoffTaskInput = z.infer<typeof HandoffTaskInputSchema>;

export const TaskRecoveryInfoSchema = z.object({
  kind: z.enum(["none", "user_paused", "interrupted_resumable", "stop_unconfirmed"]),
  interruptedAt: z.string().nullable(),
  lastRunId: z.string().nullable(),
  lastExecutorId: z.string().nullable(),
  lastCompletedStep: z.string().nullable(),
  expiredApprovalCount: z.number().int().nonnegative(),
  pendingSupplementCount: z.number().int().nonnegative(),
  unconfirmedPid: z.number().int().nullable(),
  stopUnconfirmedReason: z.enum(["alive", "pid_unknown"]).nullable().optional(),
});
export type TaskRecoveryInfo = z.infer<typeof TaskRecoveryInfoSchema>;

export const HandoffPreviewSchema = z.object({
  previewRunId:z.string().optional(),
  previousSummary:z.string().optional(),
  briefText: z.string(),
  targetExecutorId: z.string(),
  targetModelId: z.string().nullable(),
  effectivePermLevel: PermissionLevelSchema,
  approvalPolicy: ApprovalPolicySchema,
  goal: z.string(),
  constraints: z.array(z.string()),
  changedFiles: z.array(z.string()),
  verificationSummary: z.string(),
  rejectedOperations: z.array(z.string()),
  queuedSupplements: z.array(z.string()),
  lastError: z.string().nullable(),
});
export type HandoffPreview = z.infer<typeof HandoffPreviewSchema>;

export const WsServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("event"),
    event: EventSchema,
  }),
  z.object({
    type: z.literal("stream_delta"),
    taskId: z.string(),
    runId: z.string(),
    channel: z.enum(["thought", "text", "tool_call", "tool_update", "terminal", "diagnostic", "plan"]),
    data: z.record(z.unknown()),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal("replay_complete"),
    lastSeq: z.number().int().nonnegative(),
  }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

export const BootTagSchema=z.object({batch:z.string().trim().min(1).max(64),ticket:z.string().trim().min(1).max(64),manual:z.number().int().min(0).max(10000)})
export type BootTag=z.infer<typeof BootTagSchema>
