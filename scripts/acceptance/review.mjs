// QA-00 blind test: only synthetic requirements and host evidence go to the reviewer.
import { HybridAssistantBrain } from "../../packages/core/src/router/assistant-brain.ts";
import { shadowReview } from "../../packages/core/src/router/acceptance.ts";
import { HarnessStore, ExecutorRegistry, TaskRuntimeEngine } from "../../packages/core/src/index.ts";
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
const base = realpathSync(mkdtempSync(join(tmpdir(), "review-")));
console.log("Evidence", base);
const root = join(base, "repo");
mkdirSync(root);
process.chdir(root);
const git = (...args) => execFileSync("git", args);
git("init", "-q", "-b", "main");
writeFileSync("page.ts", "const count:number=1;");
writeFileSync(
  "package.json",
  JSON.stringify({
    scripts: {
      typecheck: "node -e \"require('assert').match(require('fs').readFileSync('page.ts','utf8'),/number=1/)\"",
    },
  }),
);
git("add", ".");
git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "test");
const store = new HarnessStore(join(base, "db"));
const rt = new TaskRuntimeEngine({ dataDir: base, store, registry: new ExecutorRegistry() });
const p = rt.registerProject({
  name: "test",
  rootPath: root,
  scopePartition: "personal",
  defaultExecutorId: "agy-acp",
});
const { task } = await rt.createAndStartTask({
  projectId: p.id,
  title: "UI",
  goal: "修改设置页。必须通过 npm run typecheck，提供设置页截图。配色最好更优雅，属于主观偏好。",
  autoStart: false,
});
const brain = new HybridAssistantBrain({ logsDir: rt.logsDir });
try {
  assert.equal((await rt.verifyTaskSnapshot(task.id)).verificationStatus, "verified_pass");
  writeFileSync(join(task.worktreePath, "page.ts"), 'const count:number="x";');
  assert.equal(rt.checkSummary(task), "已失效");
  assert.equal((await rt.verifyTaskSnapshot(task.id)).verificationStatus, "failed");
  store.transitionTaskStatus(task.id, "ready_for_review");
  const result = await shadowReview(rt, task.id, (instruction, data, signal) =>
    brain.consult(instruction, data, "agy", signal),
  );
  console.log(JSON.stringify(result));
  assert(result.review.findings.some((f) => f.result === "不符合"));
  assert(result.review.findings.every((f) => f.result !== "有依据"));
  assert.equal(store.getTask(task.id).status, "ready_for_review");
} finally {
  await brain.close();
  store.close();
}
