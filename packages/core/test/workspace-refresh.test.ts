import test from "node:test";
import assert from "node:assert/strict";
import { createWorkspaceRefresh } from "../../../apps/desktop/src/lib/workspace-refresh.ts";

test("工作台启动与重连合并历史回放，慢请求期间只保留一次后续刷新", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = Promise.withResolvers<void>();
  let requests = 0;
  const refresh = createWorkspaceRefresh(async () => {
    if (++requests === 1) await first.promise;
  });
  refresh.connection();
  for (let i = 0; i < 874; i++) refresh.event();
  refresh.replayed();
  t.mock.timers.tick(500);
  assert.equal(requests, 1);
  first.resolve();
  await first.promise;
  await Promise.resolve();
  t.mock.timers.tick(100);
  assert.equal(requests, 2);
  await Promise.resolve();
  refresh.connection();
  for (let i = 0; i < 1000; i++) refresh.event();
  t.mock.timers.tick(500);
  assert.equal(requests, 2);
  refresh.replayed();
  for (let i = 0; i < 50; i++) refresh.event();
  t.mock.timers.tick(100);
  assert.equal(requests, 3);
  await Promise.resolve();
  refresh.event();
  refresh.dispose();
  t.mock.timers.tick(500);
  assert.equal(requests, 3);
});
