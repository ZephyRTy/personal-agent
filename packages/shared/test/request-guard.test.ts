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
});
