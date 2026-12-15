export interface PermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export type PermissionDecision = "allow_once" | "reject_once";

export type PermissionOutcome =
  | { outcome: "selected"; optionId: string; matchedKind: string }
  | { outcome: "cancelled"; reason: string };

/**
 * F01 Fix: Strict, fail-closed permission option selector.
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

  if (decision === "allow_once") {
    const exact = options.find((o) => o.kind === "allow_once" && typeof o.optionId === "string" && o.optionId.length > 0);
    if (!exact) {
      return { outcome: "cancelled", reason: "missing_allow_once_option" };
    }
    return { outcome: "selected", optionId: exact.optionId, matchedKind: exact.kind };
  }

  // decision === "reject_once"
  const exactReject = options.find(
    (o) => o.kind === "reject_once" && typeof o.optionId === "string" && o.optionId.length > 0
  );
  if (!exactReject) {
    // Fail-closed: cancelling the permission RPC denies execution without risking selecting an allow option
    return { outcome: "cancelled", reason: "missing_reject_once_option" };
  }
  return { outcome: "selected", optionId: exactReject.optionId, matchedKind: exactReject.kind };
}

export interface PendingApproval {
  runId: string;
  requestId: string;
  options: PermissionOption[];
  consumed: boolean;
}

/**
 * F01 Fix: Binds every approval decision to `(runId, requestId)` so stale, duplicate,
 * or cross-run approvals can never authorize a different request or executor.
 */
export class ApprovalLedger {
  private activeRunId: string | null = null;
  private pending = new Map<string, PendingApproval>();

  setActiveRun(runId: string): void {
    // Invalidate any approvals from previous runs immediately
    if (this.activeRunId && this.activeRunId !== runId) {
      for (const entry of this.pending.values()) {
        entry.consumed = true;
      }
      this.pending.clear();
    }
    this.activeRunId = runId;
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
