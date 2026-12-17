import test from "node:test";
import assert from "node:assert/strict";
import { executeCheck } from "../src/runtime/verification.ts";

test("V-03 distinguishes missing dependencies, assertion failures and benign log messages", async () => {
  const check = (command: string) => executeCheck(process.cwd(), command, new AbortController().signal, () => {});
  assert.equal((await check("node -e 'require(\"__missing_dep_24__\")'")).unavailable, true);
  const failure = await check("node -e 'require(\"node:assert\").fail(\"ENOENT\")'");
  assert.equal(failure.exitCode, 1);
  assert.equal(failure.unavailable, false);
  assert.equal((await check("echo ENOENT")).unavailable, false);
});

import { HarnessStore } from "../src/index.ts";
import { ShadowSupervisor } from "../src/runtime/shadow.ts";
import { beginCall, costReport, supervisionRatio } from "../src/runtime/cost.ts";
import { setImmediate as tick } from "node:timers/promises";

function supervision(t: test.TestContext) {
  const store = new HarnessStore(":memory:");
  const shadow = new ShadowSupervisor(store);
  const { task } = store.createTaskWithEvent({title:"测试", goal:"修复页面 token=SECRET"});
  const { run } = store.startRun(task.id, {executorId:"codex-exec"});
  const inputs: string[] = [];
  shadow.consult = async (_, data) => {
    inputs.push(data);
    beginCall("mock")({totalTokens:23});
    return {action:"继续观察", reason:"证据不足"};
  };
  const report = (text: string, source?: string) => shadow.observe(task.id, run.id, text, source);
  t.after(() => { shadow.close(); store.close(); });
  return { shadow, store, inputs, report, id:task.id, run };
}

test("SUP-01 opt-in, deduplication, lease isolation, cost and no dispatch", async t => {
  const { shadow, store, inputs, report, id, run } = supervision(t);
  report("无法继续");
  shadow.toggle(id,true);
  shadow.observe(id,"old","无法继续");
  report("正在查看代码");
  report("与原要求不冲突");
  report("没有超出授权范围");
  report('{"content":"无法继续"}');
  report("测试失败","old");
  report("已完成测试");
  report("等待审批");
  report("测试失败", "one");
  report("测试失败", "one");
  assert.equal(inputs.length,0);
  report("测试失败", "two");
  report("测试失败", "three");
  await tick();
  assert.equal(inputs.length,1);
  assert.doesNotMatch(inputs[0], /SECRET/);
  assert.equal(JSON.parse(inputs[0]).evidence[0].trigger,"重复失败");
  assert.match(shadow.view(id)!.summary!,/继续观察/);
  assert.equal(costReport(store,id).total,23);
  assert.equal(store.getTask(id)!.activeRunId,run.id);
  assert.equal(store.listRunsByTask(id).length,1);
  assert.equal(store.listEventsByTask(id).filter(e=>e.payload.kind==="shadow_result")[0].payload.interventions,0);
  shadow.toggle(id,false);
  shadow.toggle(id,true);
  report("测试失败","four");
  assert.equal(inputs.length,1);
});

test("SUP-01 merges new evidence, drops stale results, limits wakeups", async t => {
  const { shadow, store, report, id } = supervision(t);
  const calls: any[] = [];
  shadow.consult = async (_,data,signal)=>{
    const d = Promise.withResolvers<unknown>();
    calls.push({d, signal, data: JSON.parse(data)});
    return d.promise;
  };
  shadow.toggle(id,true);
  report("与要求冲突");
  report("无法继续 1");
  report("无法继续 2");
  assert.equal(calls.length,1);
  calls[0].d.resolve({action:"定向提醒",reason:"过时"});
  await tick();
  assert.equal(calls.length,2);
  assert.equal(calls[1].data.evidence[0].text,"无法继续 2");
  assert.equal(shadow.view(id)?.summary,undefined);
  store.recordTaskSupplement(id,{text:"改为只读",mode:"queue",queued:false,addAsConstraint:true});
  assert.equal(calls[1].signal.aborted,true);
  calls[1].d.resolve({action:"定向提醒",reason:"迟到"});
  await tick();
  assert.equal(shadow.view(id)?.summary,undefined);
  report("无法继续 3");
  calls[2].d.resolve({action:"自动写入",reason:"非法动作"});
  await tick();
  assert.match(shadow.view(id)!.summary!,/结果无效/);
  report("无法继续 4");
  assert.equal(calls.length,3);
  assert.match(shadow.view(id)!.summary!,/上限/);
  store.invalidateControl(id);
  assert.equal(shadow.view(id)?.summary,undefined);
});

test("SUP-01 paused or revoked tasks discard late results", async t => {
  const { shadow, store, report, id, run } = supervision(t);
  const d = Promise.withResolvers<unknown>();
  shadow.consult = () => d.promise;
  shadow.toggle(id,true);
  report("超出授权范围");
  store.confirmRunStopped(run.id,{nextTaskStatus:"paused",stopEvidence:{
    confirmed:true, method:"already_exited",cancelSent:true,confirmedAt:new Date().toISOString()}});
  d.resolve({action:"请用户决定",reason:"过时"});
  await tick();
  assert.equal(shadow.view(id)?.summary,undefined);
  assert.equal(store.listEventsByTask(id).some(e=>e.payload.kind==="shadow_result"),false);
});

test("COST-08 supervision relative to execution excludes other roles and preserves unknowns", () => {
  const rows = [{role:"执行",usage:{totalTokens:200}},{role:"监督",usage:{totalTokens:25}},{role:"复核"}];
  assert.equal(supervisionRatio(rows),0.125);
  assert.equal(supervisionRatio([...rows,{role:"监督"}]),null);
  assert.equal(supervisionRatio([{role:"执行",usage:{totalTokens:0}}]),null);
});

test("BOOT-01 only a current verdict carries evidence and optional redacted impact", async t => {
  const {shadow, store, report, id} = supervision(t);
  shadow.consult = async () => ({action:"定向提醒",reason:"范围变化",impact:"登录 token=SECRET"});
  shadow.toggle(id,true);
  report("与要求冲突");
  await tick();
  const advice = shadow.view(id)?.advice;
  assert.ok(advice);
  const source = store.listEventsByTask(id).find(e=>e.payload.kind==="shadow_evidence");
  assert.deepEqual(advice.sources,[source!.seq]);
  assert.deepEqual(advice.triggers,["计划冲突"]);
  assert.equal(advice.impact,"登录 token=***");
  assert.ok(advice.durationMs>=0);
  shadow.consult = async () => { throw Error("unavailable"); };
  report("无法继续");
  assert.equal(shadow.view(id)?.advice,undefined);
  await tick();
  assert.equal(shadow.view(id)?.advice,undefined);
  assert.match(shadow.view(id)!.summary!,/不可用/);
  shadow.toggle(id,false);
  assert.equal(shadow.view(id),undefined);
});

test("BOOT-04 supervision replay checks false alarms, misses and distinct evidence", async () => {
  const {evaluate} = await import("../../../evals/supervision/evaluate.mjs");
  const {readFile} = await import("node:fs/promises");
  const samples = JSON.parse(await readFile(new URL("../../../evals/supervision/replay.json",import.meta.url),"utf8"));
  const score = await evaluate(samples);
  assert.equal(score.fp + score.fn + score.duplicates, 0, JSON.stringify(score.cases));
  assert.ok(score.tp && score.tn);
  const counter = await evaluate([
    {case:"false alarm",events:["无法继续","与要求冲突"],semanticReview:false},
    {case:"miss",events:["正常进度"],semanticReview:true}
  ]);
  assert.deepEqual([counter.fp,counter.fn,counter.duplicates],[1,1,0]);
  assert.equal(counter.cases[0].calls,2);
});
