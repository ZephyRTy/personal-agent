import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { CommandRouter, ExecutorRegistry, HarnessStore, TaskRuntimeEngine } from "../src/index.ts";
import { AgyAcpAdapter } from "../src/executors/agy-acp.ts";
import { checkPaths, batchReport } from "../src/runtime/quality.ts";
import { checkObservations } from "../src/runtime/verification.ts";
import { makePlan, shadowReview, currentReview } from "../src/router/acceptance.ts";
import { explicitDispatchRequest } from "../src/router/command-router.ts";

function dir(t: test.TestContext) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "qa-")));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
test("BOOT-06 preflight checks targets and refuses escape without writes", (t) => {
  const d = dir(t);
  symlinkSync(tmpdir(), join(d, "outside"));
  for (const file of ["../out", "missing/file", "outside/file", "/etc/passwd", ".git/config"])
    assert.equal(checkPaths(d, [file], "test").ok, false);
  mkdirSync(join(d, "missing"));
  assert.equal(checkPaths(d, ["missing/file"], "test").ok, true);
});
test("QA-04 distinguish request from requirement text", () => {
  for (const text of [
    "派发产生的多个新任务",
    "调用上限。已有任务",
    "修复创建任务失败",
    "不要创建任务",
    "「派发一个任务」是什么意思",
  ])
    assert.equal(explicitDispatchRequest(text), false);
  for (const text of ["帮我派发一个任务", "新建子任务", "创建一个子代理"])
    assert.ok(explicitDispatchRequest(text));
});
async function fixture(t: test.TestContext, mode: string) {
  const temp = dir(t),
    root = join(temp, "repo");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q", "-b", "main");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ scripts: { test: "node check.test.cjs", "test:restart": "node check.test.cjs restart" } }),
  );
  writeFileSync(
    join(root, "check.test.cjs"),
    "if(process.argv[2]==='restart'){const text=require('node:fs').readFileSync('result','utf8'); require('node:assert').equal(text.length,1200);console.log('CHECK PASS lost.retry');console.log('CHECK PASS invalid value');process.exit(0)}" +
      "require('node:assert').equal(require('node:fs').readFileSync('result','utf8'),'ok');console.log('PASS result verified')",
  );
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "base");
  const store = new HarnessStore(join(temp, "db")),
    registry = new ExecutorRegistry(),
    adapter = new AgyAcpAdapter();
  let count = 0;
  adapter.startRun = async (req) => {
    count++;
    writeFileSync(
      join(req.cwd, "result"),
      mode === "regression" && count > 1
        ? "x".repeat(1200)
        : mode === "pass" || (count > 1 && mode !== "fail")
          ? "ok"
          : "bad" + count,
    );
    if (count > 1 && mode === "weaken") writeFileSync(join(req.cwd, "check.test.cjs"), "");
    return {
      done:
        mode === "cancel" && count > 1
          ? new Promise<never>(() => {})
          : Promise.resolve({ stopReason: "completed" as const, summary: "SELF_SCORE_PASS" }),
      requestCancel() {},
      async confirmStop() {
        return {
          confirmed: true,
          method: "already_exited" as const,
          cancelSent: false,
          confirmedAt: new Date().toISOString(),
        };
      },
    };
  };
  registry.register(adapter);
  const rt = new TaskRuntimeEngine({ store, registry, dataDir: temp });
  t.after(async () => {
    await rt.shutdownAll();
    store.close();
  });
  const p = rt.registerProject({
    name: "qa",
    rootPath: root,
    scopePartition: "personal",
    defaultExecutorId: adapter.id,
  });
  rt.updateProject(p.id, { postVerify: false });
  const { task } = await rt.createAndStartTask({
    title: "BOOT-05 交付",
    goal: "实现结果",
    projectId: p.id,
    deliveryMode: "isolated",
  });
  const id = task.id;
  await until(() => store.getTask(id)?.status === "ready_for_review");
  if (mode !== "denied") rt.updateProject(p.id, { postVerify: true });
  const state = () => store.meta<{ state: string }>(id, "repair")?.state;
  return { rt, id, store, state, count: () => count, p };
}
async function until(done: () => boolean) {
  for (let i = 0; i < 160; i++) {
    if (done()) return;
    await delay(50);
  }
  assert.fail("timed out");
}
for (const mode of ["pass", "repair", "fail", "weaken", "denied", "cancel"])
  test("BOOT-08 " + mode, async (t) => {
    const { rt, id, count, state } = await fixture(t, mode);
    assert.equal(count(), 1);
    assert.equal(state(), undefined);
    if (mode === "denied") {
      await assert.rejects(rt.checkWithRepair(id), /未授权/);
      assert.equal(count(), 1);
      return;
    }
    const r = await rt.checkWithRepair(id);
    if (mode === "pass") {
      assert.equal(r.state, "首次检查通过");
      assert.equal(count(), 1);
      return;
    }
    if (mode === "cancel") await rt.cancelTask(id);
    await until(() => state() !== "修复中");
    assert.match(
      state()!,
      mode === "cancel" ? /停止/ : mode === "weaken" ? /拒绝复验/ : mode === "repair" ? /复验通过/ : /复验失败/,
    );
    await assert.rejects(rt.checkWithRepair(id));
    assert.equal(count(), 2);
  });
test("QA-02/03 independent planning, missing proof, stale evidence and batch reporting", async (t) => {
  const { rt, id, store, p } = await fixture(t, "pass");
  const plan = await makePlan(rt, id, async (_, s) => {
    assert.ok(!s.includes("SELF_SCORE_PASS"));
    return { items: [{ source: "goal", assertion: "结果正确", manual: false }] };
  });
  assert.equal(plan.items.length, 1);
  const result = await shadowReview(rt, id, async (_, s) => {
    assert.ok(!s.includes("SELF_SCORE_PASS"));
    assert.match(s, /result/);
    return { findings: [{ item: 1, reason: "ok", result: "有依据" }], suggestions: [] };
  });
  assert.equal(result.review.findings[0].result, "缺证据");
  for (const path of ["", "   "]) {
    const blank = await shadowReview(rt, id, async () => ({
      findings: [{ item: 1, reason: "缺失文件引用", result: "有依据", path }],
      suggestions: [],
    }));
    assert.equal(blank.review.findings[0].path, undefined);
    assert.equal(blank.review.findings[0].result, "缺证据");
  }
  assert.equal(currentReview(rt, id)?.stale, false);
  writeFileSync(join(store.getTask(id)!.worktreePath!, "result"), "changed");
  assert.equal(currentReview(rt, id)?.stale, true);
  const router = new CommandRouter(rt);
  const reply = await router.handleCommand({
    text: "开始验收 BOOT-05",
    source: "assistant",
    projectId: p.id,
    idempotencyKey: "lookup",
  });
  assert.equal(reply.action, "direct_reply");
  assert.equal(store.listTasks().length, 1);
  store.saveMeta(id, "bootTag", { batch: "two", ticket: "BOOT-05", manual: 1 });
  assert.equal(batchReport(store, "two").unknown, 1);
  assert.equal(batchReport(store, "two").average, null);
  assert.equal(batchReport(store, "other").items.length, 0);
});

test("BOOT-10 retries grouped by batch, cost zero vs unknown, persists across restart", (t) => {
  const path = join(dir(t), "stats.db");
  let store = new HarnessStore(path);
  for (const [n, ticket] of ["retry", "retry", "first", "pending"].entries()) {
    const { task } = store.createTaskWithEvent({ title: ticket, goal: ticket });
    store.saveMeta(task.id, "bootTag", { batch: "B", ticket, manual: n === 0 ? 1 : 0 });
    const { run } = store.startRun(task.id, { executorId: "mock" });
    store.confirmRunStopped(run.id, {
      nextTaskStatus: "ready_for_review",
      stopEvidence: {
        confirmed: true,
        cancelSent: false,
        method: "already_exited",
        confirmedAt: new Date().toISOString(),
      },
      usage: n === 3 ? null : { totalTokens: n * 10 },
    });
    if (n === 1 || n === 2) store.saveMeta(task.id, "acceptances", [{ runId: run.id }]);
  }
  store.close();
  store = new HarnessStore(path);
  try {
    const r = batchReport(store, "B");
    assert.deepEqual(
      [r.items.length, r.first, r.accepted, r.pending, r.average, r.known, r.unknown],
      [3, 1, 2, 1, 15, 3, 1],
    );
    const retry = r.items.find((i) => i.ticket === "retry")!;
    assert.deepEqual([retry.manual, retry.ids.length, retry.tokens], [1, 2, 10]);
  } finally {
    store.close();
  }
});

test("QA-03 only real matched evidence qualifies", async (t) => {
  const { rt, id } = await fixture(t, "pass");
  const root = rt.store.getTask(id)!.worktreePath!;
  writeFileSync(join(root, "check.test.cjs"), "console.log('PASS result verified')");
  // Changing the baseline blocks a positive assessment even with a valid check.
  await rt.verifyTaskSnapshot(id);
  const assess = async (_: string, s: string) => {
    const v = JSON.parse(s);
    if (!v.checklist) return { items: [{ source: "goal", assertion: "result verified", manual: false }] };
    assert.equal(v.runs[0].status, "verified_pass");
    return {
      findings: [{ seq: v.runs[0].seq, path: "result", item: 1, result: "有依据", reason: "result verified" }],
      suggestions: [],
    };
  };
  assert.equal((await shadowReview(rt, id, assess)).review.findings[0].result, "缺证据");
});

test("QA-03 verified check and exact path can support a traceable finding", async (t) => {
  const { rt, id } = await fixture(t, "pass");
  await rt.verifyTaskSnapshot(id);
  const report = await shadowReview(rt, id, async (_, s) => {
    const v = JSON.parse(s);
    if (!v.checklist) return { items: [{ source: "goal", assertion: "result verified", manual: false }] };
    assert.match(v.runs[0].observations, /PASS result verified/);
    assert.equal(v.changes[0].path, "result");
    return {
      findings: [{ seq: v.runs[0].seq, path: "result", item: 1, result: "有依据", reason: "result verified" }],
      suggestions: [],
    };
  });
  assert.equal(report.review.findings[0].result, "有依据");
  assert.match(report.review.findings[0].reason, /检查 #/);
});

test("BOOT-06/07 missing target stops before model, manual recheck does not restart", async (t) => {
  const { rt, p, store, count } = await fixture(t, "pass");
  await assert.rejects(
    rt.createAndStartTask({
      title: "blocked",
      goal: "实现文件",
      projectId: p.id,
      targetPaths: ["missing/a.ts"],
      deliveryMode: "isolated",
    }),
    /预检失败/,
  );
  const task = store.listTasks().find((t) => t.title === "blocked")!;
  assert.equal(task.status, "failed");
  assert.equal(count(), 1);
  mkdirSync(join(task.worktreePath!, "missing"));
  const { preflight } = await import("../src/runtime/quality.ts");
  assert.equal(preflight(store, task.id, "手动复查").ok, true);
  assert.equal(store.getTask(task.id)?.status, "failed");
  assert.equal(count(), 1);
});

test("QA-03 named behavior must match the current run even with a truncated diff", async (t) => {
  const { rt, id, store } = await fixture(t, "pass");
  const file = join(store.getTask(id)!.worktreePath!, "result");
  writeFileSync(file, "x".repeat(1200));
  assert.equal(rt.hasRestartCheck(store.getTask(id)!), true);
  await rt.verifyTaskSnapshot(id, { command: "npm run test:restart" });
  const review = async (observation: string, stale = false) =>
    shadowReview(rt, id, async (_, s) => {
      const data = JSON.parse(s);
      if (!data.checklist) return { items: [{ source: "goal", assertion: "retry", manual: false }] };
      assert.equal(data.changes[0].omitted, true);
      assert.equal(data.runs[0].cases.length, Number(data.runs[0].command === "npm run test:restart"));
      return {
        findings: [
          {
            item: 1,
            seq: data.runs[0].seq - Number(stale),
            path: "result",
            observation,
            result: "有依据",
            reason: "retry",
          },
        ],
        suggestions: [],
      };
    });
  assert.equal((await review("lost.retry")).review.findings[0].result, "有依据");
  assert.equal((await review("lost.retry", true)).review.findings[0].result, "缺证据");
  assert.equal((await review("other")).review.findings[0].result, "缺证据");
  await rt.verifyTaskSnapshot(id, { command: "echo CHECK PASS lost.retry" });
  // An arbitrary shell command cannot manufacture a named snapshot assertion.
  assert.equal((await review("lost.retry")).review.findings[0].result, "缺证据");
  writeFileSync(file, "changed");
  assert.equal(currentReview(rt, id)?.stale, true);
});

test("QA-03 capped labels retain failure signal and exclude unsafe output", () => {
  const text = [
    "CHECK PASS sk-abcdefghijklmnop",
    "CHECK PASS bad value",
    ...Array.from({ length: 90 }, (_, i) => "# CHECK PASS valid." + i),
    "CHECK FAIL late.failure",
  ].join("\n");
  const result = checkObservations(text, true);
  assert.equal(result.cases.length, 80);
  assert.equal(result.cases[0], "PASS valid.0");
  assert.equal(result.caseFailure, true);
  assert.deepEqual(checkObservations(text, false).cases, []);
});

test("M25-04/11 additive tests, duplicate evidence, risk and drift", async (t) => {
  const { rt, id, store } = await fixture(t, "pass");
  const root = store.getTask(id)!.worktreePath!;
  writeFileSync(join(root, "result"), "x".repeat(1200));
  writeFileSync(join(root, "added.test.ts"), "// new test only");
  await rt.verifyTaskSnapshot(id, { command: "npm run test:restart" });
  const report = await shadowReview(rt, id, async (_, s) => {
    const v = JSON.parse(s);
    if (!v.checklist)
      return {
        items: [true, false, false].map((risk) => ({ source: "goal", assertion: "retry", manual: false, risk })),
      };
    assert.equal(v.testRisk, false);
    assert.equal(v.testChanges[0].kind, "新增测试");
    return {
      findings: [1, 2, 3].map((item) => ({
        item,
        seq: v.runs[0].seq,
        path: "result",
        observation: "lost.retry",
        result: "有依据",
        reason: "retry",
      })),
      suggestions: [],
    };
  });
  assert.deepEqual(
    report.review.findings.map((f) => f.result),
    ["缺证据", "有依据", "缺证据"],
  );
  const { deliveryReport } = await import("../src/runtime/delivery-report.ts");
  const { costReport } = await import("../src/runtime/cost.ts");
  const read = () =>
    deliveryReport(
      rt,
      store.getTask(id)!,
      costReport(store, id),
      currentReview(rt, id),
      rt.checkSummary(store.getTask(id)!),
    );
  const info = read();
  assert.deepEqual(info.coverage, {
    total: 2,
    supported: 1,
    manual: 0,
    failed: 0,
    missing: 1,
    stale: false,
    uniqueEvidence: 1,
  });
  assert.equal(info.tokens.total, null);
  assert.ok(info.links[0].artifactId);
  writeFileSync(join(root, "result"), "changed");
  assert.equal(read().coverage.stale, true);
  assert.equal(read().coverage.supported, 0);
});
test("M25-07 rejects non allowlisted repair commands", async (t) => {
  const { rt, id } = await fixture(t, "pass");
  await assert.rejects(rt.checkWithRepair(id, "npm run arbitrary"), /不支持/);
});

test("M25-07 successful targeted repair stops on a newly failing regression", async (t) => {
  const { rt, id, state, count, store } = await fixture(t, "regression");
  await rt.checkWithRepair(id, "npm run test:restart");
  await until(() => state() !== "修复中");
  assert.equal(state(), "回归失败，已停止");
  assert.equal(count(), 2);
  const executed = store
    .verificationHistory(id)
    .filter((e) => e.payload.command && e.payload.status !== "running");
  assert.deepEqual(
    executed.map((e) => e.payload.status),
    ["failed", "verified_pass", "failed"],
  );
  await assert.rejects(rt.checkWithRepair(id), /已使用/);
});
test("M25-07 rechecks the test baseline on disk before invoking a repair", async (t) => {
  const { rt, id, count, store } = await fixture(t, "repair");
  writeFileSync(join(store.getTask(id)!.worktreePath!, "check.test.cjs"), "throw Error('AssertionError')");
  await assert.rejects(rt.checkWithRepair(id), /核对基准/);
  assert.equal(count(), 1);
});
