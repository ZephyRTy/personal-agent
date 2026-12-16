import type { PermissionLevel, PermissionOption } from "./schemas.ts";

export type PermissionDecision = "allow_once" | "allow_for_task" | "reject_once";

/**
 * B03: Enforces task permission level as a strict upper bound.
 * A step/run may narrow `worktree_write` -> `read_only`, but may NEVER widen `read_only` -> `worktree_write`.
 */
export function narrowPermissionLevel(
  taskCeiling: PermissionLevel,
  requested?: PermissionLevel | null
): PermissionLevel {
  if (!requested) return taskCeiling;
  if (taskCeiling === "read_only" && requested === "worktree_write") {
    throw new Error(
      `Permission ceiling violation: cannot widen step permission to 'worktree_write' under 'read_only' task`
    );
  }
  return requested;
}

export type PermissionOutcome =
  | { outcome: "selected"; optionId: string; matchedKind: string }
  | { outcome: "cancelled"; reason: string };

/**
 * F01: Strict, fail-closed permission option selector.
 * - Never falls back to options[0] or broadens scope (e.g. allow_once -> allow_always).
 * - If the exact requested decision option is absent or options are empty, returns `cancelled`
 *   so no unintended execution can ever occur.
 */
export function selectPermissionOption(
  options: PermissionOption[] | undefined | null,
  decision: PermissionDecision
): PermissionOutcome {
  if (!Array.isArray(options) || options.length === 0) {
    return { outcome: "cancelled", reason: "empty_permission_options" };
  }

  // Both `allow_once` and `allow_for_task` strictly map to wire `allow_once` (never `allow_always`);
  // task-scoped reuse is governed strictly inside Harness per-task memory and expires with the task.
  if (decision === "allow_once" || decision === "allow_for_task") {
    const exact = options.find(
      (o) => o.kind === "allow_once" && typeof o.optionId === "string" && o.optionId.length > 0
    );
    if (!exact) {
      return { outcome: "cancelled", reason: "missing_allow_once_option" };
    }
    return { outcome: "selected", optionId: exact.optionId, matchedKind: exact.kind };
  }

  const exactReject = options.find(
    (o) => o.kind === "reject_once" && typeof o.optionId === "string" && o.optionId.length > 0
  );
  if (!exactReject) {
    return { outcome: "cancelled", reason: "missing_reject_once_option" };
  }
  return { outcome: "selected", optionId: exactReject.optionId, matchedKind: exactReject.kind };
}

export interface PendingApprovalEntry {
  runId: string;
  requestId: string;
  options: PermissionOption[];
  consumed: boolean;
}

/**
 * F01: Binds every approval decision to `(runId, requestId)` so stale, duplicate,
 * or cross-run approvals can never authorize a different request or executor.
 */
export class ApprovalLedger {
  private activeRunId: string | null = null;
  private pending = new Map<string, PendingApprovalEntry>();

  setActiveRun(runId: string | null): void {
    if (this.activeRunId && this.activeRunId !== runId) {
      for (const entry of this.pending.values()) {
        entry.consumed = true;
      }
      this.pending.clear();
    }
    this.activeRunId = runId;
  }

  getActiveRun(): string | null {
    return this.activeRunId;
  }

  registerRequest(runId: string, requestId: string, options: PermissionOption[]): void {
    if (this.activeRunId !== runId) {
      throw new Error(`Cannot register approval for inactive run ${runId} (active=${this.activeRunId})`);
    }
    this.pending.set(requestId, { runId, requestId, options, consumed: false });
  }

  resolveDecision(
    runId: string,
    requestId: string,
    decision: PermissionDecision
  ): PermissionOutcome {
    if (this.activeRunId !== runId) {
      return { outcome: "cancelled", reason: "stale_run_approval_rejected" };
    }
    const entry = this.pending.get(requestId);
    if (!entry || entry.runId !== runId) {
      return { outcome: "cancelled", reason: "unknown_or_mismatched_request_id" };
    }
    if (entry.consumed) {
      return { outcome: "cancelled", reason: "duplicate_approval_rejected" };
    }
    entry.consumed = true;
    this.pending.delete(requestId);
    return selectPermissionOption(entry.options, decision);
  }
}
