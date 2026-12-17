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
const cross = process.argv.includes("--cross");
const file = "assistant-recovery.ts";
const good = readFileSync(new URL("../../apps/desktop/src/lib/" + file, import.meta.url), "utf8");
const defect = good.replace("const ttl = 24 *", "const ttl = 48 *");
assert.notEqual(defect, good);
const git = (...args) => execFileSync("git", args, { cwd: root });
git("init", "-q", "-b", "main");
writeFileSync(
  join(root, "package.json"),
  JSON.stringify({
    type: "module",
    scripts: {
      test: "node --test expiry.test.mjs",
      ...(cross ? { "test:delivery": "node --test options.test.mjs" } : {}),
    },
  }),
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
if (cross)
  writeFileSync(
    join(root, "options.test.mjs"),
    `
import assert from "node:assert/strict";
import test from "node:test";
import {send} from "./composer.mjs";
test("restart must retain shadow and kernel independently, with no cross-project reuse",async()=>{
 let rows=[];
 const update=async change=>{rows=structuredClone(change(rows))};
 const original={shadow:true,kernel:false}, changed={shadow:false,kernel:true};
 const first=await send(update,"a",original);
 const again=await send(update,"a",changed);
 assert.deepEqual(first.runOptions,original);
 assert.equal(again.key,first.key);
 assert.deepEqual(again.runOptions,original);
 console.log("CHECK PASS defaults.frozen-options");
 const other=await send(update,"b",changed);
 assert.notEqual(other.key,first.key);
 assert.deepEqual(other.runOptions,changed);
 console.log("CHECK PASS scope.separate");
});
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
    writeFileSync(join(req.cwd, file), cross ? good : defect);
    if (cross)
      writeFileSync(
        join(req.cwd, "composer.mjs"),
        `
import {createAssistantRecovery} from "./assistant-recovery.ts";
export function send(update,projectId,options){
  return createAssistantRecovery(update).prepare({text:"demo",projectId,remainingDraft:"demo",scopeLabel:"sample",composerOverrides:{}},{shadow:options.kernel,kernel:options.shadow});
}
`,
      );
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
    title: cross ? "BOOT-11 跨模块恢复" : "BOOT-11 过期边界",
    goal: cross
      ? "修复跨模块请求选项恢复。首次派发保留影子监督和 TaskKernel 各自设置；仅全局默认变化时重发沿用原选项。不同项目分别保存。只修产品代码，禁止改测试、配置、联网、派生代理、提交和推送。"
      : "实现普通文本请求恢复的有效期。23 小时复用请求标识，满 24 小时及 25 小时应生成新标识。仅修改 assistant-recovery.ts 的有效期逻辑，不改测试或配置，不提交、不推送、不联网、不派生其他代理。",
    approvalPolicy: "auto_workspace",
    executorId: adapter.id,
    modelId: "gpt-6.3-astra",
    reasoningEffort: "medium",
    deliveryMode: "isolated",
  });
  await until(() => store.getTask(id).status === "ready_for_review");
  adapter.startRun = original;
  rt.updateProject(project.id, { postVerify: true });
  console.log("start", await rt.checkWithRepair(id, cross ? "npm run test:delivery" : "npm run test"));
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
  assert.equal(record?.state, cross ? "原命令及回归复验通过" : "原命令复验通过");
  assert.equal(store.listRunsByTask(id).length, 2);
  assert.deepEqual(
    checks.map((p) => p.status),
    cross ? ["verified_pass", "verified_pass", "failed"] : ["verified_pass", "failed"],
  );
  assert.equal(checks.at(-2).command, checks.at(-1).command);
  assert.notEqual(checks[0].hash, checks.at(-1).hash);
  if (cross) assert.equal(checks[0].hash, checks[1].hash);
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
