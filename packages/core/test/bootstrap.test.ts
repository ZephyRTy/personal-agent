import { test } from "node:test";
import assert from "node:assert/strict";
import { strategy, selectChecks, failureKind, phaseMeter, directionWarnings } from "../src/runtime/strategy.ts";
import { supports, counterexamples } from "../src/router/probes.ts";
import { constrainFinding } from "../src/router/evidence.ts";
test("M25-01 unrelated or fabricated evidence cannot support either verdict", () => {
  const data = {
    checks: "通过",
    changes: [{ path: "app.ts", excerpt: "changed", omitted: false }],
    omitted: 0,
    testRisk: false,
    testChanges: [],
    runs: [
      {
        seq: 5,
        status: "verified_pass",
        cases: ["PASS theme.dark", "PASS lost.one-task"],
        caseFailure: false,
        observations: "",
        command: "npm run test",
        exitCode: 0,
        reason: null,
        artifactId: "id",
      },
    ],
  };
  function judge(result: string, observation: string, seq = 5) {
    const f = { seq, path: "app.ts", result, observation, reason: "重启不重复派发" };
    constrainFinding(f, data, false, "丢回执后重启不重复派发");
    return f.result;
  }
  assert.equal(judge("有依据", "theme.dark"), "缺证据");
  assert.equal(judge("不符合", "fake", 99), "缺证据");
  assert.equal(judge("有依据", "lost.one-task"), "有依据");
  assert.equal(judge("不符合", "lost.one-task"), "缺证据");
  data.runs[0].status = "failed";
  data.runs[0].cases = ["FAIL lost.one-task"];
  assert.equal(judge("不符合", "lost.one-task"), "不符合");
  data.testRisk = true;
  assert.equal(judge("不符合", "lost.one-task"), "缺证据");
});
test("M25-02 boundary, scope and action must agree", () => {
  assert.equal(supports("23 小时复用请求标识", "expiry.23h.request-key-reused"), true);
  assert.equal(supports("24 小时复用请求标识", "expiry.23h.request-key-reused"), false);
  assert.equal(supports("24 小时不应复用请求标识", "expiry.24h.request-key-reused"), false);
  assert.equal(supports("离线重试只生成一个任务", "lost.one-task"), false);
  assert.equal(supports("不同项目分别保存", "scope.separate"), true);
  assert.ok(counterexamples("界面恢复时授权过期").length >= 7);
});
test("M25-03/05/08 choose by change surface; recommendations never widen automatic scripts", () => {
  assert.equal(strategy("修改文案").level, "简单");
  assert.equal(strategy("添加查询条件").level, "普通");
  const routing = strategy("修改文案", ["packages/core/src/router/command-router.ts", "apps/desktop/src/App.tsx"]);
  assert.equal(routing.level, "复杂");
  assert.ok(routing.commands.includes("npm run test:delivery"));
  assert.ok(strategy("持久化恢复").commands.includes("npm run test:restart"));
  assert.deepEqual(selectChecks("重启", [], { test: "run", "test:restart": "no", "test:live": "no" }), [
    "npm run test",
  ]);
});
test("M25-06/07 drift indicators are advisory and blockers outrank assertions", () => {
  assert.equal(directionWarnings("修正文案", ["auth.ts"], 4, ["app.ts"]).length, 3);
  assert.equal(failureKind("ERR_ASSERTION\nEADDRINUSE"), "环境或执行受阻");
  assert.equal(failureKind("FAIL could be logs"), "原因未确认");
  assert.equal(failureKind("CHECK FAIL scope.separate"), "断言失败");
});
test("M25-09 cumulative usage cannot be counted twice", () => {
  const m = phaseMeter();
  assert.equal(m.usage(5)?.counts["启动与探索"], 5);
  m.observe("command", "npm test", "digest");
  assert.equal(m.usage(9)?.counts["验证"], 4);
  assert.equal(m.usage(9), undefined);
  m.observe("command", "npm test", "digest");
  const r = m.usage(14)!;
  assert.equal(r.repeats, 1);
  assert.equal(
    Object.values(r.counts).reduce((a, b) => a + b, 0),
    14,
  );
});
