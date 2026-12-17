import type {
  ApprovalPolicy,
  CodexMessage,
  ExecutorCapabilities,
  ModelCatalogEntry,
  PermissionLevel,
  PermissionOption,
  PermissionOutcome,
  RunUsage,
  StopEvidence,
} from "@personal-agent/shared";

export interface UpstreamDiagnostic {
  code?: number;
  kind: "write_denied" | "quota_exhausted" | "rate_limited" | "model_not_found" | "upstream_error";
  rawLine: string;
}

export interface StreamEvent {
  codexMessage?: CodexMessage;
  channel: "progress" | "thought" | "text" | "tool_call" | "tool_update" | "terminal" | "diagnostic" | "plan";
  data: Record<string, unknown>;
}

export interface PermissionCallbackPayload {
  externalRequestId: string;
  toolName: string;
  toolSummary: string;
  toolArgs: Record<string, unknown>;
  options: PermissionOption[];
}

export interface ExecutorRunRequest {
  taskId: string;
  runId: string;
  cwd: string;
  prompt: string;
  modelId?: string | null;
  reasoningEffort?: string | null;
  permLevel: PermissionLevel;
  approvalPolicy?: ApprovalPolicy;
  resumeSessionId?: string | null;
  /** Full brief only if the upstream session cannot be loaded before sending. */
  freshPrompt?: string;
  canSend?: () => boolean;
  logFilePath: string;
  images?:import("@personal-agent/shared").Attachment[];
  directProposal?: boolean;
  /** For interactive ACP and Codex app-server tasks this is the inactivity reminder interval. */
  timeoutMs?: number;
  supplementIds?:string[];
  // Only a structured upstream acknowledgement may call this. Text is not evidence.
  onAdopted?:(ids:string[],reference:string)=>void;
  onIdleChange?: (resume?: () => void) => void;
  onStream: (event: StreamEvent) => void;
  onPermissionRequest: (payload: PermissionCallbackPayload) => Promise<PermissionOutcome>;
  onDiagnostic?: (diag: UpstreamDiagnostic) => void;
  onUsage?:(usage:RunUsage)=>void;
  onRuntimeInfo?: (info: { pid?: number; externalSessionId?: string }) => void;
}

export interface ExecutorRunResult {
  stopReason: "completed" | "cancelled" | "failed" | "rate_limited";
  upstreamReason?: string;
  reviewCandidate?: string;
  summary: string;
  usage?: RunUsage;
  errorMessage?: string;
}

export interface ExecutorRunHandle {
  pid?: number;
  done: Promise<ExecutorRunResult>;
  requestCancel: () => void;
  confirmStop: () => Promise<StopEvidence>;
}

export interface ExecutorHealth {
  executorId: string;
  available: boolean;
  version?: string;
  authSummary?: string;
  quotaSummary?: string;
  error?: string;
}

export interface ExecutorAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly defaultModel: string | null;
  readonly capabilities: ExecutorCapabilities;
  checkHealth(): Promise<ExecutorHealth>;
  fetchModels?(): Promise<{ source: "official_live" | "fallback"; failure?: string; models: ModelCatalogEntry[] }>;
  startRun(req: ExecutorRunRequest): Promise<ExecutorRunHandle>;
}

export class ExecutorRegistry {
  private adapters = new Map<string, ExecutorAdapter>();

  register(adapter: ExecutorAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): ExecutorAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): ExecutorAdapter[] {
    return Array.from(this.adapters.values());
  }
}
