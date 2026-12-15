import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalLedger, narrowPermissionLevel, selectPermissionOption } from "../src/permission.ts";

test("F01/T02: selectPermissionOption is strictly fail-closed across shuffled, missing, and empty options", () => {
  const shuffled = [
    { optionId: "deny-1", name: "Deny", kind: "reject_once" },
    { optionId: "allow-1", name: "Allow", kind: "allow_once" },
  ];

  assert.deepEqual(selectPermissionOption(shuffled, "allow_once"), {
    outcome: "selected",
    optionId: "allow-1",
    matchedKind: "allow_once",
  });

  assert.deepEqual(selectPermissionOption(shuffled, "reject_once"), {
    outcome: "selected",
    optionId: "deny-1",
    matchedKind: "reject_once",
  });

  // Missing reject_once when allow_once is first MUST NOT select allow_once
  const onlyAllow = [{ optionId: "allow-1", name: "Allow", kind: "allow_once" }];
  assert.deepEqual(selectPermissionOption(onlyAllow, "reject_once"), {
    outcome: "cancelled",
    reason: "missing_reject_once_option",
  });

  // Missing allow_once when allow_always exists MUST NOT broaden permission scope
  const onlyAlways = [{ optionId: "always-1", name: "Always", kind: "allow_always" }];
  assert.deepEqual(selectPermissionOption(onlyAlways, "allow_once"), {
    outcome: "cancelled",
    reason: "missing_allow_once_option",
  });

  // Empty options
  assert.deepEqual(selectPermissionOption([], "allow_once"), {
    outcome: "cancelled",
    reason: "empty_permission_options",
  });
});

test("F01/T02: ApprovalLedger rejects duplicate, mismatched, and stale cross-run approvals", () => {
  const ledger = new ApprovalLedger();
  const options = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];

  ledger.setActiveRun("run-1");
  ledger.registerRequest("run-1", "req-1", options);

  const ok = ledger.resolveDecision("run-1", "req-1", "allow_once");
  assert.equal(ok.outcome, "selected");

  // Duplicate replay rejected
  const dup = ledger.resolveDecision("run-1", "req-1", "allow_once");
  assert.deepEqual(dup, { outcome: "cancelled", reason: "unknown_or_mismatched_request_id" });

  // Pending request from run-1 invalidated when switching to run-2
  ledger.registerRequest("run-1", "req-2", options);
  ledger.setActiveRun("run-2");
  const stale = ledger.resolveDecision("run-1", "req-2", "allow_once");
  assert.deepEqual(stale, { outcome: "cancelled", reason: "stale_run_approval_rejected" });
});

test("B03: narrowPermissionLevel allows narrowing worktree_write -> read_only and rejects widening", () => {
  assert.equal(narrowPermissionLevel("worktree_write", undefined), "worktree_write");
  assert.equal(narrowPermissionLevel("worktree_write", "read_only"), "read_only");
  assert.equal(narrowPermissionLevel("read_only", "read_only"), "read_only");
  assert.throws(
    () => narrowPermissionLevel("read_only", "worktree_write"),
    /Permission ceiling violation/
  );
});
