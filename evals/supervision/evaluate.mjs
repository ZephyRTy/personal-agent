import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { HarnessStore } from "../../packages/core/src/db/store.ts";
import { ShadowSupervisor } from "../../packages/core/src/runtime/shadow.ts";

export async function evaluate(samples) {
  let tp = 0, tn = 0, fp = 0, fn = 0, duplicates = 0;
  const cases = [];

  for (const sample of samples) {
    assert.ok(typeof sample.case === "string" && typeof sample.semanticReview === "boolean" &&
      Array.isArray(sample.events) && sample.events.every(text => typeof text === "string"), "无效的监督样例");
    const store = new HarnessStore(":memory:");
    const shadow = new ShadowSupervisor(store);
    try {
      const { task } = store.createTaskWithEvent({
        title: sample.case,
        goal: sample.goal || sample.case,
      });
      const { run } = store.startRun(task.id, { executorId: "mock" });
      let calls = 0;
      const seen = new Set();
      shadow.consult = async (_, data) => {
        for (const {key} of JSON.parse(data).evidence) {
          if (seen.has(key)) duplicates++;
          seen.add(key);
        }
        calls++;
        return { action: "继续观察", reason: "评测" };
      };

      const checkRun = () => {
        assert.equal(store.listRunsByTask(task.id).length, 1);
        assert.equal(store.getTask(task.id).activeRunId, run.id);
      };
      shadow.toggle(task.id, true);
      checkRun();
      for (const text of sample.events) {
        shadow.observe(task.id, run.id, text);
        await setImmediate();
        checkRun();
      }

      const expected = sample.semanticReview;
      const actual = calls > 0;
      if (expected) actual ? tp++ : fn++;
      else actual ? fp++ : tn++;
      cases.push({ name: sample.case, expected, actual, calls });
    } finally {
      shadow.close();
      store.close();
    }
  }

  return {
    tp, tn, fp, fn,
    precision: tp + fp ? tp / (tp + fp) : null,
    recall: tp + fn ? tp / (tp + fn) : null,
    duplicates, cases,
  };
}

if (import.meta.main) {
  const path = process.argv[2] ?? new URL("./replay.json", import.meta.url);
  const samples = JSON.parse(await readFile(path, "utf8"));
  assert.ok(Array.isArray(samples) && samples.length, "评测集不能为空");
  const result = await evaluate(samples);
  console.log(JSON.stringify(result, null, 2));
  if (result.fp || result.fn || result.duplicates) process.exitCode = 1;
}
