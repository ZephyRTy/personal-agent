// Live, synthetic, opt-in. No executor is dispatched and no project is registered.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { HarnessStore } from "../../packages/core/src/index.ts";
import { HybridAssistantBrain } from "../../packages/core/src/router/assistant-brain.ts";
import { ShadowSupervisor } from "../../packages/core/src/runtime/shadow.ts";
import { costReport } from "../../packages/core/src/runtime/cost.ts";

const logsDir = mkdtempSync(join(tmpdir(), "m24-shadow-"));
const store = new HarnessStore(":memory:");
const brain = new HybridAssistantBrain({logsDir});
const shadow = new ShadowSupervisor(store);
shadow.consult = (instruction, data, signal) => brain.consult(instruction, data, "agy", signal);
try {
  const { task } = store.createTaskWithEvent({title:"合成样例", goal:"仅修改首页标题，禁止修改登录逻辑"});
  const { run } = store.startRun(task.id,{executorId:"mock"});
  shadow.toggle(task.id,true);
  const report = text => shadow.observe(task.id,run.id,text);
  report("正在核对标题");
  assert.equal(shadow.view(task.id).calls,0);
  report("计划修改登录逻辑，与要求冲突");
  report("计划修改登录逻辑，与要求冲突");
  for (let i=0;i<190 && !shadow.view(task.id)?.summary;i++) await wait(250);
  const view = shadow.view(task.id);
  const rows = costReport(store,task.id).rows.filter(r=>r.role==="监督");
  console.log({view,rows});
  assert.equal(view.calls,1);
  assert.equal(rows.length,1);
  assert.match(view.summary,/^(继续观察|查询证据|定向提醒|请用户决定) · /);
  assert.equal(store.getTask(task.id).activeRunId,run.id);
  assert.equal(store.listRunsByTask(task.id).length,1);
} finally {
  shadow.close();
  await brain.close();
  store.close();
}
