import test from "node:test";
import assert from "node:assert/strict";
import { createLatestRequestGuard } from "../src/request-guard.ts";

test("CR-08: createLatestRequestGuard deterministically discards out-of-order late responses", async () => {
  const guard = createLatestRequestGuard<string>();
  let renderedTaskId: string | null = null;

  // Simulate user clicking Task A (slow response 50ms), then immediately clicking Task B (fast response 10ms)
  const tokA = guard.begin("task-A");
  const reqA = new Promise<void>((resolve) => {
    setTimeout(() => {
      if (guard.isCurrent(tokA)) {
        renderedTaskId = "task-A";
      }
      resolve();
    }, 50);
  });

  const tokB = guard.begin("task-B");
  const reqB = new Promise<void>((resolve) => {
    setTimeout(() => {
      if (guard.isCurrent(tokB)) {
        renderedTaskId = "task-B";
      }
      resolve();
    }, 10);
  });

  await Promise.all([reqA, reqB]);
  assert.equal(renderedTaskId, "task-B", "Late Task A response MUST NOT overwrite Task B");
  assert.equal(guard.getActiveKey(), "task-B");

  // Navigating away (setActiveKey(null)) also invalidates any in-flight fetch
  const tokC = guard.begin("task-C");
  guard.setActiveKey(null);
  assert.equal(guard.isCurrent(tokC), false);

  // CR-08 re-audit counterexample: late callback from inactive Task A (e.g. Verify finishing after switch to B)
  // MUST NOT hijack activeKey or invalidate Task B's live token!
  const tokLiveB = guard.begin("task-B");
  const lateRefreshA = guard.beginIfActive("task-A");
  assert.equal(lateRefreshA, null, "Inactive Task A callback must be refused");
  assert.equal(guard.getActiveKey(), "task-B", "Active key must stay on Task B");
  assert.equal(guard.isCurrent(tokLiveB), true, "Task B token must remain valid");
});
