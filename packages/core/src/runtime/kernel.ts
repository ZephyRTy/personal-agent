import type { TaskStatus } from "@personal-agent/shared";

export interface DecisionInput {
  request: "paused" | "cancelled" | "handoff" | "continue";
  status: TaskStatus;
  intent: "paused" | "cancelled" | null;
  active: boolean;
  epoch: number;
  expected: number;
  authorized: boolean;
  pending: number;
}

// Pure arbitration. The caller owns the transaction, lease and physical effects.
export function decide(i: DecisionInput) {
  if (i.status === "archived") return "hold";
  if (i.intent === "cancelled" || i.status === "cancelled" || i.request === "cancelled") return "cancelled";
  if (i.request === "paused" || i.epoch !== i.expected) return "paused";
  if (i.active || !i.authorized) return "hold";
  if (i.request === "continue" && (i.intent || i.status !== "ready_for_review" || !i.pending)) return "hold";
  return "dispatch";
}
