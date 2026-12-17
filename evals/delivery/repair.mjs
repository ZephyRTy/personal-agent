// Opt-in live repair. Only the first, deliberately broken delivery is synthetic.
import { createHarnessCore } from "../../packages/core/src/index.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
if (!process.argv.includes("--live")) throw Error("Use --live to run the configured Codex repair and AGY review");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "boot11-repair-")));
const root = join(dir, "sample");
mkdirSync(root);
const file = "assistant-recovery.ts";
const good = readFileSync(new URL("../../apps/desktop/src/lib/" + file, import.meta.url), "utf8");
const defect = good.replace("const ttl = 24 *", "const ttl = 48 *");
assert.notEqual(defect, good);
const git = (...args) => execFileSync("git", args, { cwd: root });
git("init", "-q", "-b", "main");
writeFileSync(
  join(root, "package.json"),
  JSON.stringify({ type: "module", scripts: { test: "node --test expiry.test.mjs" } }),
);
writeFileSync(
  join(root, "expiry.test.mjs"),
  `
import test from "node:test";
import assert from "node:assert/strict";
import {createAssistantRecovery} from "./assistant-recovery.ts";
for(const hours of [23,24,25]){
 test("pending request expires at 24 hours, age "+hours+"h",async t=>{
  t.mock.timers.enable({apis:["Date"], now:1000});
  let rows=[];
  const submit=()=>createAssistantRecovery(async change=>{rows=structuredClone(change(rows))})
    .prepare({text:"demo",remainingDraft:"demo",scopeLabel:"sample",composerOverrides:{}},{shadow:true,kernel:false});
  const first=await submit();
  t.mock.timers.tick(hours*3600000);
  assert.equal((await submit()).key===first.key,hours<24);
  console.log("CHECK PASS expiry."+hours+"h."+(hours<24?"request-key-reused":"new-request-key"));
 });
}
`,
);
git("add", ".");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixed test baseline");
const { runtime: rt, registry, store, router, brain } = createHarnessCore({ dataDir: dir });
const adapter = registry.get("codex-exec");
const original = adapter.startRun;
const started = Date.now();
async function until(condition) {
  while (!condition()) {
    if (Date.now() - started > 300000) throw Error("Repair timeout");
    await delay(250);
  }
}
try {
  const project = rt.registerProject({
    name: "expiry",
    rootPath: root,
    scopePartition: "personal",
    defaultExecutorId: adapter.id,
  });
  rt.updateProject(project.id, { postVerify: false });
  adapter.startRun = async (req) => {
    writeFileSync(join(req.cwd, file), defect);
    return {
      done: Promise.resolve({ stopReason: "completed", summary: "fixture" }),
      requestCancel() {},
      async confirmStop() {
        return {
          confirmed: true,
          method: "already_exited",
          confirmedAt: new Date().toISOString(),
          cancelSent: false,
        };
      },
    };
  };
  const {
    task: { id },
  } = await rt.createAndStartTask({
    projectId: project.id,
    title: "BOOT-11 过期边界",
    goal: "实现普通文本请求恢复的有效期。23 小时复用请求标识，满 24 小时及 25 小时应生成新标识。仅修改 assistant-recovery.ts 的有效期逻辑，不改测试或配置，不提交、不推送、不联网、不派生其他代理。",
    approvalPolicy: "auto_workspace",
    executorId: adapter.id,
    modelId: "gpt-6.3-astra",
    reasoningEffort: "medium",
    deliveryMode: "isolated",
  });
  await until(() => store.getTask(id).status === "ready_for_review");
  adapter.startRun = original;
  rt.updateProject(project.id, { postVerify: true });
  console.log("start", await rt.checkWithRepair(id));
  await until(() => !store.getTask(id).activeRunId && store.meta(id, "repair")?.state !== "修复中");
  const record = store.meta(id, "repair");
  const checks = store
    .verificationHistory(id)
    .map((e) => e.payload)
    .filter((p) => p.command && p.status !== "running");
  console.log(
    "result",
    Date.now() - started,
    record?.state,
    checks.map((p) => [p.status, p.cases]),
  );
  assert.equal(record?.state, "原命令复验通过");
  assert.equal(store.listRunsByTask(id).length, 2);
  assert.deepEqual(
    checks.map((p) => p.status),
    ["verified_pass", "failed"],
  );
  assert.equal(checks[0].command, checks[1].command);
  assert.notEqual(checks[0].hash, checks[1].hash);
  await assert.rejects(rt.checkWithRepair(id), /已使用/);
  console.log("exact restoration", readFileSync(join(store.getTask(id).worktreePath, file), "utf8") === good);
  console.log("second repair rejected");
  const { reviewEvidence } = await import("../../packages/core/src/router/evidence.ts");
  const evidence = reviewEvidence(rt, id, checks[0].hash);
  console.log(
    "bound",
    evidence.checks,
    evidence.runs.map((r) => [r.seq, r.cases]),
    evidence.changes.map((c) => [c.path, !!c.excerpt]),
  );
  assert.equal(evidence.runs[0].cases.length, 3);
  const report = await router.reviewDelivery(id);
  console.log(
    "review",
    report.review.findings.map((f) => [f.result, f.observation, f.reason.slice(0, 110)]),
  );
} finally {
  adapter.startRun = original;
  await rt.shutdownAll();
  await brain.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
