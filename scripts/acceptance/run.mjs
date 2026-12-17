import {challenge} from "./vision-image.mjs";
import { _electron as electron } from "playwright-core";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { join, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const live = process.argv.includes("--live");
const settingsOnly=process.argv.includes("--settings");
if ((live && settingsOnly) || process.argv.slice(2).some(x=>!["--live","--settings"].includes(x)))
  throw Error("Usage: npm run acceptance [-- --live|--settings]");
const mode = settingsOnly?"settings":live ? "live" : "fixture";
const id =
  mode +
  "-" +
  new Date().toISOString().replace(/[:.]/g, "-") +
  "-" +
  process.pid;
const out = join(root, ".acceptance", id);
mkdirSync(out, { recursive: true, mode: 0o700 });
const temp = realpathSync(mkdtempSync(join(tmpdir(), "m2-accept-")));
const data = join(temp, "data"),
  repo = join(temp, "Acceptance"),
  userData = join(temp, "profile");
const infoPath = join(data, "daemon.json");
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const report = {
  id,
  mode,
  status: "RUNNING",
  started: new Date().toISOString(),
  node: process.version,
  commit: existsSync(join(root,".git"))?git(root, "rev-parse", "HEAD"):"copy",
  dirty: existsSync(join(root,".git")) && !!git(root, "status", "--porcelain"),
  steps: [],
  runs: [],
};
const save = () =>
  writeFileSync(
    join(out, "report.json"),
    JSON.stringify(report, null, 2) + "\n",
    { mode: 0o600 },
  );
const check = (ok, message) => {
  if (!ok) throw Error(message);
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (p) => readFileSync(p, "utf8");
const env = {
  ...process.env,
  HARNESS_DATA_DIR: data,
  HARNESS_USER_DATA_DIR: userData,
  HARNESS_INSTANCE_LABEL: "M2 " + mode,
  HARNESS_COMMIT_SHA: report.commit.slice(0, 8),
  PATH: dirname(process.execPath) + ":" + process.env.PATH,
};
for (const key of [
  "VITE_DEV_SERVER_URL",
  "ELECTRON_RUN_AS_NODE",
  "DEEPSEEK_API_KEY",
  "NODE_OPTIONS",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
])
  delete env[key];
const files = {
  "alpha.txt": "ALPHA",
  "beta.txt": "ALPHA-BETA",
  "gamma.txt": "ALPHA-BETA-GAMMA",
};
const seed = {
  "guard.txt": "keep\n",
  "package.json": JSON.stringify({
    private: true,
    scripts: { test: "node --test check.test.cjs" },
  }),
  "check.test.cjs":
    'const fs=require("node:fs"),assert=require("node:assert/strict");\n' +
    "for (const [name,expected] of Object.entries(" +
    JSON.stringify(live ? files : { "alpha.txt": "ALPHA" }) +
    ')) assert.equal(fs.readFileSync(name,"utf8").trim(),expected);\n',
};
let app, page, info, port, taskId, work, step;
function record(name, details = {}) {
  report.steps.push({ name, ...details, at: new Date().toISOString() });
  console.log("PASS", name);
  save();
}
async function until(label, fn, ms = 15000) {
  const deadline = Date.now() + ms;
  do {
    const value = await fn();
    if (value) return value;
    await sleep(300);
  } while (Date.now() < deadline);
  throw Error("timeout: " + label);
}
async function api(path, body, method = body ? "POST" : "GET") {
  const r = await fetch(info.baseUrl + path, {
    method,
    signal: AbortSignal.timeout(15000),
    redirect: "error",
    headers: {
      Authorization: "Bearer " + info.authToken,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  check(r.ok, path + " HTTP " + r.status);
  return r.json();
}
const detail = () => api("/api/tasks/" + taskId);
async function shot(label) {
  await page.screenshot({ path: join(out, label + ".png"), timeout: 6000 });
}
function ownDaemon() {
  const d = JSON.parse(read(infoPath));
  check(
    d.baseUrl === "http://127.0.0.1:" + port &&
      Number.isInteger(d.pid) &&
      d.pid > 1 &&
      d.authToken,
    "instance mismatch",
  );
  if (info)
    check(
      d.pid === info.pid && d.authToken === info.authToken,
      "daemon changed",
    );
  return d;
}
async function launch() {
  app = await electron.launch({
    args: [join(root, "apps/desktop")],
    cwd: root,
    env,
    timeout: 20000,
  });
  page = await app.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(12000);
  await page.locator(".project-switcher-name").waitFor();
  info = ownDaemon();
  const match = await page.evaluate(
    async (expected) => {
      const c = await window.harnessDesktop.getConnection();
      return (
        c.dataDir === expected.data &&
        c.userDataDir === expected.userData &&
        c.pid === expected.pid &&
        c.port === expected.port
      );
    },
    { data, userData, pid: info.pid, port },
  );
  check(match, "Electron is connected to a different daemon");
  report.electron = await app.evaluate(() => process.versions.electron);
}
async function closeWindow() {
  if (!app) return;
  await app.close({ timeout: 9000 });
  app = null;
}
function verifyFiles(dir, count) {
  for (const [name, content] of Object.entries(seed))
    check(
      lstatSync(join(dir, name)).isFile() && read(join(dir, name)) === content,
      "fixture changed: " + name,
    );
  const names = Object.keys(files).slice(0, count);
  for (const name of names)
    check(
      lstatSync(join(dir, name)).isFile() &&
        read(join(dir, name)).trim() === files[name],
      "unexpected " + name,
    );
  const status = git(dir, "status", "--porcelain", "--untracked-files=all");
  check(
    status === names.map((n) => "?? " + n).join("\n"),
    "unexpected Git changes",
  );
  check(git(dir, "rev-parse", "HEAD") === report.baseline, "unexpected commit");
}
async function openTask() {
  await page
    .locator(".sidebar-task-btn")
    .filter({ hasText: "M2CHECK" })
    .first()
    .click();
  await page.locator('[aria-label="子代理对话流"]').waitFor();
}
async function waitRun(n, executor) {
  const d = await until(
    "run " + n,
    async () => {
      const d = await detail();
      if (d.runs.length < n) return;
      check(d.runs.length === n, "duplicate runs");
      const a = d.approvals.find((a) => a.status === "pending");
      if (a) throw Error("approval needs review: " + a.toolName);
      if (["failed", "rate_limited", "cancelled"].includes(d.task.status)) {
        const r = d.runs[0];
        report.failedRun = {
          run: r.id.slice(-10),
          executor: r.executorId,
          model: r.modelId,
          stop: r.stopState,
          status: d.task.status,
          files: d.snapshots[0]?.changedFiles,
          // Raw provider logs can contain credentials. Keep only fixed categories.
          diagnostics: d.events
            .filter(
              (e) => e.runId === r.id && e.eventType === "upstream_diagnostic",
            )
            .map((e) => {
              const line = String(e.payload.rawLine);
              return {
                explicitLimit:
                  /too many requests|(?:status|http\S*)[ :="]+429\b|quota exceeded|usage limit reached|rate limit exceeded/i.test(
                    line,
                  ),
                embeddedNumber: /\d429|429\d/.test(line),
                limitKeyword: /rate.?limit|quota|usage.?limit/i.test(line),
              };
            }),
        };
        throw Error(executor + " " + d.task.status);
      }
      return d.task.status === "ready_for_review" &&
        d.runs[0].stopState === "stop_confirmed" &&
        d.snapshots.length >= n
        ? d
        : null;
    },
    live ? 210000 : 20000,
  );
  const r = d.runs[0];
  check(
    r.executorId === executor && r.permLevel === "worktree_write",
    "unexpected executor or access",
  );
  const dir = realpathSync(d.task.worktreePath);
  check(
    dir.startsWith(join(data, "worktrees") + sep) && (!work || dir === work),
    "invalid worktree",
  );
  work = dir;
  verifyFiles(work, n);
  verifyFiles(repo, 0);
  report.runs.push({
    run: r.id.slice(-10),
    executor: r.executorId,
    model: r.modelId,
    stop: r.stopState,
    approvals: d.approvals.filter((a) => a.runId === r.id).map((a) => a.status),
    files: d.snapshots[0].changedFiles,
  });
  await shot("run-" + n);
  record("run " + n + " " + executor + " / files and stop confirmed");
}
async function checkContext(project) {
  step = "context";
  const feedback = [
    "我在自举开发中遇到四个产品问题，请先只在对话里简短回复收到，不要创建任务。",
    "1. 只读分析产物无法复用到后续开发。",
    "2. 缺少终止子代理的入口。",
    "3. 写入被拒后没有提示，却显示待验收。",
    "4. 无法设置模型族默认模型和思考强度。",
  ].join("\n");
  const send = async (text) => {
    await page.locator("#global-composer-input").fill(text);
    await page.locator('[aria-label="发送"]').click();
  };
  const messages = async () =>
    (await api("/api/assistant/messages?projectId=" + project.id)).messages;
  const path = "/api/projects/" + project.id;
  await api(
    path,
    {
      defaultExecutorId: "codex-exec",
      defaultModel: process.env.M2_CODEX_MODEL ?? null,
      defaultEffort: "low",
      autoRouteEnabled: false,
    },
    "PATCH",
  );
  if (live) {
    await send(feedback);
  } else {
    // The offline fixture has no semantic provider. Seed a single completed chat in its temporary DB.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(data, "harness.db"));
    try {
      db.prepare(
        "INSERT INTO assistant_messages (id,project_id,scope_label,input_text,result_json,created_at) VALUES (?,?,?,?,?,?)",
      ).run(
        "p05",
        project.id,
        project.name,
        feedback,
        JSON.stringify({
          action: "direct_reply",
          deduplicated: false,
          reply: "收到",
          executorId: "fixture",
        }),
        new Date().toISOString(),
      );
    } finally {
      db.close();
    }
    await page.reload();
  }
  const first = await until(
    "feedback",
    async () => (await messages()).find((m) => m.inputText === feedback),
    90000,
  );
  check(
    first.result.action === "direct_reply",
    "feedback was not a direct reply",
  );
  if (!live) {
    const settings = page.getByRole("button", {name:"设置", exact:true});
    await settings.click();
    const shadow = page.getByRole("switch", {name:"默认开启影子监督"});
    const kernel = page.getByRole("switch", {name:"默认开启TaskKernel 调度"});
    check(!await shadow.isChecked() && !await kernel.isChecked(), "defaults should be off");
    await shadow.check();
    check(!await kernel.isChecked(), "independent defaults");
    await kernel.check();
    await page.reload();
    await page.locator(".run-options summary").filter({hasText:"影子监督开 · TaskKernel 开"}).waitFor();
    await settings.click();
    await shadow.uncheck();
    await kernel.uncheck();
    await page.getByRole("button", {name:"超级助理", exact:true}).click();
    record("independent desktop defaults persisted on reload");
  }
  const request = "先看派发内容，先出一份规划方案";
  await send(request);
  const card = page.getByRole("region", { name: "确认派发内容" });
  await card.waitFor();
  check(
    (await card.locator("textarea").inputValue()) === feedback,
    "incomplete context",
  );
  check(!(await api("/api/tasks")).tasks.length, "premature dispatch");
  await shot("context-preview");
  await card.getByRole("button", { name: "取消派发" }).click();
  if (!live) {
    const options = page.locator(".run-options");
    await options.locator(":scope > summary").click();
    for (const label of ["影子监督", "TaskKernel 调度"]) {
      const toggle = options.getByRole("combobox", {name:label});
      check(await toggle.inputValue() === "default", "expected opt-in " + label);
      await toggle.selectOption("true");
    }
    const shadow = options.getByRole("combobox", {name:"影子监督"});
    await shadow.selectOption("false");
    check((await options.locator(":scope > summary").innerText()).includes("影子监督关 · TaskKernel 开"), "independent overrides");
    await shadow.selectOption("default");
    await shadow.selectOption("true");
    const keys = [];
    const intercept = async route => {
      if (route.request().method() !== "POST") return route.continue();
      keys.push(route.request().postDataJSON().idempotencyKey);
      if (keys.length === 1) {
        const response = await route.fetch();
        check(response.ok(), "server rejected command");
        return route.abort();
      }
      return route.continue();
    };
    await page.route("**/api/commands", intercept);
    await send(request);
    await page.getByText(/发送失败/).first().waitFor();
    check(await options.getByRole("combobox", {name:"TaskKernel 调度"}).inputValue() === "true", "override lost on error");
    await options.locator(":scope > summary").click();
    await send(request);
    await card.waitFor();
    await page.unroute("**/api/commands", intercept);
    check(keys.length === 2 && keys[0] === keys[1], "resend must reuse lost command key");
    record("ordinary resend reuses command after response loss");
  } else {
    await send(request);
  }
  await card.getByRole("button", { name: "确认派发" }).click();
  const receipt = await until("dispatch", async () =>
    (await messages()).find((m) => m.inputText === request),
  );
  check(receipt.result.action === "task_created", "no context task");
  const task = receipt.result.task;
  check(
    task.dispatchContext?.sourceId === first.id &&
      task.dispatchContext.excerpt === feedback &&
      task.permLevel === "worktree_write" &&
      Boolean(task.worktreePath),
    "scope or permission mismatch",
  );
  const d = await until(
    "context response",
    async () => {
      const d = await api("/api/tasks/" + task.id);
      if (
        ["failed", "rate_limited", "cancelled", "needs_input"].includes(
          d.task.status,
        )
      )
        throw Error("context " + d.task.status);
      return (
        d.task.status === "ready_for_review" &&
        d.runs[0]?.stopState === "stop_confirmed" &&
        d
      );
    },
    live ? 210000 : 20000,
  );
  const r = d.runs[0],
    answer = r.resultSummary ?? "";
  if (!live) {
    check(d.task.progress.kernel && !!d.task.progress.shadow, "preview lost run options");
    await page.locator(".run-options summary").filter({hasText:"影子监督关 · TaskKernel 关"}).waitFor();
    record("run options reset, failure retention and preview snapshot");
    check(d.events.filter(e => e.eventType === "run_progress").length === 2 &&
      !/核对记录|整理结果/.test(answer) && !r.logFilePath, "progress mixed with final answer or stale log");
  }
  const coverage = [
    /产物|成果|复用|分析结果/,
    /终止|停止|取消|中止/,
    /写入|拒绝|被拒|待验收|权限/,
    /思考|推理|强度|effort/i,
  ].map((re) => re.test(answer));
  report.context = {
    first: first.result.executorId,
    executor: r.executorId,
    model: r.modelId,
    permission: r.permLevel,
    coverage,
    stop: r.stopState,
  };
  writeFileSync(join(out, "plan.txt"), answer, { mode: 0o600 });
  check(
    d.runs.length === 1 &&
      r.executorId === "codex-exec" &&
      r.permLevel === "worktree_write" &&
      coverage.every(Boolean),
    "plan missing issues",
  );
  check((await api("/api/tasks")).tasks.length === 1, "duplicate dispatch");
  verifyFiles(repo, 0);
  await page.getByText("查看实际派发内容", { exact: true }).click();
  await shot("context-receipt");
  const result = page.getByRole("region", { name: "子代理最新结果" });
  await result.getByRole("button", { name: "基于此结果开发" }).click();
  await card.waitFor();
  check((await card.locator("textarea").inputValue()) === answer.trim(), "wrong analysis excerpt");
  await card.getByText("允许工作树写入").waitFor();
  await card.getByRole("button", { name: "取消派发" }).click();
  await send("你查看一下当前候选版的对话日志，你觉得有什么问题");
  await page.getByText(/仅检查本地派发和权限记录/).first().waitFor();
  check((await api("/api/tasks")).tasks.length === 1, "inspection or preview launched a task");
  record("analysis returned to chat, write preview cancelled, inspection stayed local");
  if (live) {
    const created = await api("/api/commands", {
      source:"assistant",projectId:project.id,idempotencyKey:"agy-read-"+id,executorId:"agy-acp",
      permLevel:"read_only",forceNewTask:true,
      text:"请派一个子代理只读分析这份样例。记录中目录来源是 fallback，目录只有 ALPHA，默认模型为 BETA。解释目录来源和默认值是否匹配。只依据题面，不要调用工具、读写文件或联网。",
    });
    check(created.action === "task_created","AGY writable dispatch failed");
    const analysis = await until("AGY final answer",async () => {
      const detail = await api("/api/tasks/" + created.task.id);
      return detail.runs[0]?.endedAt && detail.runs[0];
    },150000);
    const sample = await api("/api/tasks/" + created.task.id);
    report.agyAnalysis = {model:analysis.modelId,progress:sample.events.filter(e=>e.eventType==="run_progress").length,
      approvals:sample.approvals.map(a=>a.status),status:analysis.delivery?.status, upstream:analysis.delivery?.upstream,
      reviewed:analysis.delivery?.reviewed, stop:analysis.stopState, length:analysis.resultSummary?.length, reason:analysis.delivery?.reason};
    if (analysis.resultSummary) writeFileSync(join(out,"agy-analysis.txt"),analysis.resultSummary,{mode:0o600});
    check(analysis.delivery?.status === "complete" && analysis.delivery?.reviewed &&
      /BETA/i.test(analysis.resultSummary) && /ALPHA/i.test(analysis.resultSummary) &&
      !analysis.resultSummary.includes("[FINAL]"), "AGY answer not verified");
    record("AGY writable response reviewed and archived");
  } else {
    await send("根据刚才的结论出一个分析文档");
    await card.getByLabel("引用来源").selectOption("run:" + r.id);
    await card.getByRole("button", { name: "确认派发" }).click();
    await page.getByRole("button", { name: "查看改动 · analysis.md" }).waitFor();
    const doc = (await api("/api/tasks")).tasks.find(t => t.dispatchContext?.sourceId === "run:" + r.id);
    check(doc?.permLevel === "worktree_write" && doc.worktreePath && !existsSync(join(repo, "analysis.md")) &&
      read(join(doc.worktreePath, "analysis.md")).includes("分析产物可复用"), "analysis document not isolated");
    check((await api("/api/tasks/" + task.id)).runs.length === 1, "source analysis modified");
    record("confirmed run reference generated a linked document in a new worktree");
    check(r.delivery?.reviewed && r.delivery.status === "complete", "missing review");
    const report = await api("/api/artifacts/" + r.delivery.artifactId + "/content");
    check(report.content === answer.trim(), "archived answer mismatch");
    await send("等待中止，不要派发任务");
    const stopButton = page.getByRole("button", { name: "停止生成" });
    await stopButton.waitFor();
    await page.locator(".model-picker-trigger").click();
    const picker = page.getByRole("dialog", { name: "选择模型与思考强度" });
    await picker.waitFor();
    await page.evaluate(() =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true })),
    );
    check(await picker.isVisible(), "input method closed picker");
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    check(await stopButton.isVisible(), "first Esc stopped reply");
    await page.keyboard.press("Escape");
    await page.getByText("已中止本轮生成，未派发任务。").waitFor({timeout:10000});
    await send("刚才说的是什么？");
    await page.getByText("已在主对话回答", {exact:true}).last().waitFor({timeout:10000});
    check(!(await card.count()) && (await api("/api/tasks")).tasks.length === 2, "extra preview or task");
    record("reviewed report, stopped main reply, normal follow-up without dispatch");
  }
  await api(
    path,
    {
      defaultExecutorId: project.defaultExecutorId,
      defaultModel: project.defaultModel,
      defaultEffort: project.defaultEffort,
      autoRouteEnabled: project.autoRouteEnabled,
    },
    "PATCH",
  );
  record("P05 preview, cancel, confirm, writable four-issue plan");
}

async function run() {
  console.log("Evidence:", out);
  save();
  step = "prepare";
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  env.HARNESS_PORT = String(port);
  mkdirSync(repo);
  if (!live) {
    const bin = join(temp, "bin");
    mkdirSync(bin);
    const cli = join(bin, "codex");
    copyFileSync(join(root, "scripts/acceptance/codex.cjs"), cli);
    chmodSync(cli, 0o755);
    writeFileSync(join(bin, "opencode"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    copyFileSync(join(root, "scripts/acceptance/brain.cjs"), join(bin, "agy"));
    chmodSync(join(bin, "agy"), 0o755);
    delete env.DEEPSEEK_API_KEY;
    env.PATH = bin + ":" + env.PATH;
    env.HOME = temp;
  } else {
    const settings = join(
      homedir(),
      ".gemini",
      "antigravity-cli",
      "personal-agent-harness",
      "settings.json",
    );
    check(
      !existsSync(settings) ||
        read(settings) ===
          JSON.stringify(
            {
              toolPermission: "request-review",
              allowNonWorkspaceAccess: false,
            },
            null,
            2,
          ),
      "custom AGY profile would be overwritten",
    );
    for (const tool of ["agy", "codex"])
      report[tool] =
        execFileSync(tool, ["--version"], {
          encoding: "utf8",
          timeout: 10000,
        }).match(/\d+\.\d+\.\d+/)?.[0] ?? "unknown";
  }
  for (const [name, value] of Object.entries(seed))
    writeFileSync(join(repo, name), value);
  git(repo, "init", "-b", "feature/m2-acceptance");
  git(repo, "add", ".");
  git(
    repo,
    "-c",
    "user.name=Acceptance",
    "-c",
    "user.email=test@local",
    "commit",
    "-m",
    "Synthetic fixture",
  );
  report.baseline = git(repo, "rev-parse", "HEAD");
  step = "launch";
  await launch();
  check(
    (await api("/api/projects")).projects.length === 0,
    "expected clean instance",
  );
  record("isolated Electron and Core");
  step = "project";
  // Stub only the OS chooser; the actual renderer -> preload -> IPC path still runs.
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [path],
    });
  }, repo);
  await page.locator(".project-switcher-name").click();
  await page.getByText("添加本地项目…", { exact: true }).click();
  await page
    .locator(".project-switcher-name", { hasText: "Acceptance" })
    .waitFor();
  const [p] = (await api("/api/projects")).projects;
  check(p?.rootPath === repo && p.isGitRepo, "project registration");
  await shot("01-project");
  record("registered temporary Git project via UI");
  if(process.env.HARNESS_SCALE && !live) {
    step="scale";
    const {exercise}=await import("./scale-ui.mjs");
    return exercise({data,p,repo,api,launch:async()=>{info=undefined;await launch()},closeWindow,until,shot,getPage:()=>page,report,record});
  }
  if(settingsOnly) return checkSettings(p);
  await checkContext(p);
  step = "dispatch";
  const autoLabel = await page.locator('[aria-label="权限审批方式"] option[value="auto_workspace"]').textContent();
  check(autoLabel?.trim() === "工作区自动审批", "workspace approval label missing");
  await page
    .locator('[aria-label="权限审批方式"]')
    .selectOption(live ? "auto_workspace" : "strict");
  const prompt =
    "M2CHECK 在当前工作区仅创建 alpha.txt，写入一行 ALPHA。使用文件编辑工具。严禁修改 guard.txt、其他文件、提交、联网和运行命令。完成后只回复 OK。";
  await page
    .locator("#global-composer-input")
    .fill((live ? "@agy " : "@codex ") + prompt);
  await page.locator('[aria-label="发送"]').click();
  const task = await until("task", async () =>
    (await api("/api/tasks")).tasks.find((t) => t.goal.includes("M2CHECK")),
  );
  taskId = task.id;
  check(
    task.projectId === p.id && task.permLevel === "worktree_write",
    "task scope",
  );
  report.task = taskId.slice(-10);
  await openTask();
  if (!live) {
    step = "approval";
    const paused = await until("approval", async () => {
      const d = await detail();
      return d.task.status === "needs_input" && d;
    });
    check(
      paused.approvals.length === 1 &&
        !existsSync(join(paused.task.worktreePath, "alpha.txt")),
      "write before consent",
    );
    await page.getByRole("button", { name: "终止任务", exact: true }).waitFor();
    const reason = paused.events.find(e=>e.eventType==="approval_requested" &&
      e.payload.approvalId===paused.approvals[0].id)?.payload.reason;
    check(!!reason, "missing approval reason");
    await page.locator(".approval-box").getByText(reason,{exact:true}).waitFor();
    const shadowSwitch = name => page.getByRole("button", { name, exact:true });
    const openOptions = () => page.getByRole("button", { name: "运行选项", exact: true }).click();
    await openOptions();
    check(await shadowSwitch("试用 TaskKernel 调度").isDisabled(), "active scheduler toggle");
    await shadowSwitch("开启影子监督").click();
    await shadowSwitch("关闭影子监督").waitFor();
    await page.keyboard.press("Escape");
    check((await detail()).task.progress.shadow?.calls === 0, "approval triggered a background call");
    await page.locator(".doc-title").evaluate(el => el.scrollIntoView({block:"start"}));
    await shot("02-pending");
    await closeWindow();
    await launch();
    await openTask();
    await openOptions();
    await shadowSwitch("关闭影子监督").click();
    await shadowSwitch("开启影子监督").waitFor();
    await page.keyboard.press("Escape");
    check(!(await detail()).task.progress.shadow, "shadow switch still enabled");
    record("M2.4 opt-in survived window restart, idle approval incurred zero calls, switched off");
    const resumed = await detail();
    check(
      resumed.runs.length === 1 &&
        resumed.runs[0].id === paused.runs[0].id &&
        resumed.approvals[0].id === paused.approvals[0].id,
      "replayed task",
    );
    await page.getByRole("button", { name: "允许这次", exact: true }).click();
    record("reopened Electron, same daemon/run/approval, clicked allow once");
  }
  step = "run-1";
  await waitRun(1, live ? "agy-acp" : "codex-exec");
  if (!live)
    check(
      report.runs[0].approvals.includes("approved_once"),
      "missing approval ledger",
    );
  if (live) {
    for (const [n, executor, previous, target, suffix] of [
      [2, "codex-exec", "alpha.txt", "beta.txt", "-BETA"],
      [3, "agy-acp", "beta.txt", "gamma.txt", "-GAMMA"],
    ]) {
      step = "handoff-" + n;
      const path = "/api/tasks/" + taskId;
      const { preview } = await api(
        path + "/handoff-preview?executorId=" + executor,
      );
      check(
        preview.targetExecutorId === executor &&
          preview.changedFiles.includes(previous) &&
          preview.briefText.includes("guard.txt"),
        "handoff evidence",
      );
      const req = {
        ...(n === 2 && process.env.M2_CODEX_MODEL
          ? { modelId: process.env.M2_CODEX_MODEL, reasoningEffort: "low" }
          : {}),
        idempotencyKey: id + "-" + n,
        executorId: executor,
        forceFreshSession: true,
        additionalInstruction:
          (n === 2
            ? "上一阶段已完成。直接使用 apply_patch 创建新文件，无需 shell。上一步已确认内容为 ALPHA，来源 "
            : "上一阶段已完成。仅使用文件工具读取 ") +
          previous +
          "，将其文本去掉末尾换行后拼接 " +
          suffix +
          " 并另存为 " +
          target +
          "（一行）。保留其他文件，严禁改动 guard.txt，禁止命令、联网和提交。只回复 OK。",
      };
      const r = await api(path + "/handoff", req);
      const replay = await api(path + "/handoff", req);
      check(r.run.id === replay.run.id, "duplicate handoff");
      await waitRun(n, executor);
    }
  }
  step = "verify";
  const count = live ? 3 : 1;
  verifyFiles(work, count);
  const bar = page.locator('[aria-label="交付验收摘要"]');
  const hashes = (dir) =>
    Object.fromEntries(
      Object.keys(files)
        .slice(0, count)
        .map((name) => [name, digest(readFileSync(join(dir, name)))]),
    );
  report.sha256 = hashes(work);
  if (!live) {
    // Trigger a real failing check in the isolated fixture and decline the override.
    const alpha = join(work, "alpha.txt");
    const original = readFileSync(alpha);
    writeFileSync(alpha, "WRONG\n");
    await page.getByRole("button", { name: "运行校验" }).first().click();
    await until("failed verification", async () => (await detail()).snapshots[0]?.verificationStatus === "failed");
    await bar.getByText(/未通过|失败/).first().waitFor();
    await page.getByRole("button", { name: "应用改动（不提交）" }).first().click();
    const confirmDialog = page.locator("dialog[open]");
    await confirmDialog.getByText(/校验/).first().waitFor();
    await confirmDialog.getByRole("button", { name: "取消" }).click();
    verifyFiles(repo, 0);
    writeFileSync(alpha, original);
    record("failed verification warned and apply cancelled");
  }
  await page.getByRole("button", { name: "运行校验" }).first().click();
  const checked = await until(
    "verified snapshot",
    async () => {
      const d = await detail(),
        s = d.snapshots[0];
      if (s?.verificationStatus === "failed") throw Error("test failed");
      return s?.verificationStatus === "verified_pass" && !d.snapshotStale && s;
    },
    30000,
  );
  check(
    checked.verificationEvidence?.includes("source=harness_exec"),
    "not independently verified",
  );
  await bar.getByText("测试已通过", { exact: true }).waitFor();
  await shot("03-verified");
  record("independent test executed in worktree");
  step = "apply";
  verifyFiles(work, count);
  verifyFiles(repo, 0);
  await page.getByRole("button", { name: "应用改动（不提交）" }).first().click();
  await until(
    "archived",
    async () => (await detail()).task.status === "archived",
  );
  verifyFiles(repo, count);
  check(
    JSON.stringify(hashes(repo)) === JSON.stringify(report.sha256),
    "applied bytes differ",
  );
  check(!existsSync(work), "worktree still present");
  check((await detail()).runs.length === count, "unexpected run count");
  await shot("04-archived");
  record("applied exact files without commit and archived");
  if (!live) {
    step = "cancel";
    const created = await api("/api/commands", {
      text: "@codex CANCELCHECK 创建 alpha.txt", idempotencyKey: "cancel-check", projectId: p.id,
      approvalPolicy: "strict", forceNewTask: true, source: "assistant",
    });
    const target = "/api/tasks/" + created.task.id;
    await until("pending cancel", async () => (await api(target)).task.status === "needs_input");
    await page.locator(".sidebar-task-btn").filter({ hasText: "CANCELCHECK" }).first().click();
    await page.getByRole("button", { name: "终止任务", exact: true }).click();
    await page.locator("dialog[open]").getByRole("button", { name: "确认终止" }).click();
    await until("confirmed cancellation", async () => {
      const d = await api(target);
      return d.task.status === "cancelled" && !d.task.activeRunId && d.runs[0].stopState === "stop_confirmed" &&
        d.approvals.every(a => a.status !== "pending") && !existsSync(join(d.task.worktreePath, "alpha.txt"));
    });
    record("cancelled pending task, approval expired and process stopped");

    step = "optional verification";
    const doc = (await api("/api/tasks")).tasks.find(t => t.goal.includes("出一个分析文档"));
    check(doc?.worktreePath && !existsSync(join(repo, "analysis.md")), "document missing or applied early");
    const docPath = "/api/tasks/" + doc.id;
    const before = await api(docPath);
    check(before.snapshots[0]?.verificationStatus === "unverified", "expected unverified document");
    const expected = read(join(doc.worktreePath, "analysis.md"));
    await page.locator(".sidebar-task-btn").filter({ hasText: doc.title }).first().click();
    const dialogs = [];
    const reject = async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); };
    page.on("dialog", reject);
    try {
      await bar.waitFor();
      await page.getByRole("button", { name: "应用改动（不提交）" }).first().click();
      await until("direct apply", async () => dialogs.length || (await api(docPath)).task.status === "archived");
      check(!dialogs.length && read(join(repo, "analysis.md")) === expected, "unverified apply interrupted");
      check(git(repo, "rev-parse", "HEAD") === report.baseline, "unexpected commit");
    } finally {
      page.off("dialog", reject);
    }
    record("unverified document applied without extra prompt or commit");

    step = "AGY effort settings";
    await api("/api/executors/agy-acp", {
      defaultModel: "gemini-4-neon-low", config: { defaultEffort: null },
    }, "PATCH");
    await page.reload();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const effort = page.getByLabel("AGY 默认思考强度", { exact: true });
    check(await effort.inputValue() === "low", "AGY legacy variant displayed as catalog default");
    await effort.selectOption("medium");
    await until("AGY medium persisted", async () => {
      const agy = (await api("/api/executors")).executors.find(e => e.executorId === "agy-acp");
      return agy.defaultModel === "gemini-4-neon" && agy.config.defaultEffort === "medium";
    });
    await page.reload();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    check(await effort.inputValue() === "medium", "AGY medium lost after reload");
    record("AGY legacy low displayed and medium persisted across reload");

    step = "direct workspace";
    const mode = page.getByLabel("Acceptance 开发模式", { exact: true });
    check(await mode.inputValue() === "disabled", "existing project auto-authorized");
    await mode.selectOption("direct");
    await until("direct authorization",async()=> (await api("/api/projects")).projects[0].defaultDeliveryMode==="direct");
    await page.getByRole("button",{name:"超级助理",exact:true}).click();
    // Project persistence can precede the renderer's refreshed project list.
    await until("direct project default in composer", async () =>
      await page.getByLabel("本次开发模式").inputValue() === "direct");
    const policy = page.getByLabel("权限审批方式",{exact:true});
    check(await policy.locator('option[value="full_auto"]').isDisabled(), "direct native bypass enabled");
    await policy.selectOption({label:"工作区自动审批"});
    check(await policy.inputValue()==="auto_workspace","direct workspace approval selection failed");
    await page.locator("#global-composer-input").fill("@codex DIRECTCHECK 修改 guard.txt");
    await page.locator('[aria-label="发送"]').click();
    const directTask=await until("direct task",async()=>(await api("/api/tasks")).tasks.find(t=>t.goal.includes("DIRECTCHECK") && t.status==="ready_for_review"));
    check(directTask.approvalPolicy==="auto_workspace" && directTask.directRoot===repo && !directTask.worktreePath && read(join(repo,"guard.txt"))==="preview\n","wrong direct workspace");
    await page.locator(".sidebar-task-btn").filter({hasText:"DIRECTCHECK"}).first().click();
    await page.getByLabel("直接开发交付").waitFor();
    check(!await page.getByRole("button",{name:"应用改动（不提交）"}).count(),"direct apply button visible");
    const activePolicy = page.getByLabel("本任务审批方式",{exact:true});
    check(await activePolicy.inputValue() === "auto_workspace" &&
      await activePolicy.locator('option[value="full_auto"]').isDisabled(), "direct policy changed after dispatch");
    await shot("05-direct");
    await page.getByRole("button",{name:"撤销本次改动"}).click();
    await page.locator("dialog[open]").getByRole("button",{name:"确认撤销"}).click();
    await until("undo direct",async()=>read(join(repo,"guard.txt"))===seed["guard.txt"]);
    const statusIs=async status=>(await api("/api/tasks/"+directTask.id)).task.status===status;
    await page.getByRole("button",{name:"验收通过，保留会话"}).click();
    await until("accept direct",()=>statusIs("accepted"));
    const archive=async()=>{
      await page.getByRole("button",{name:"归档任务",exact:true}).click();
      await page.locator("dialog[open]").getByRole("button",{name:"确认归档"}).click();
      await until("archive direct",()=>statusIs("archived"));
    };
    await archive();
    await page.getByRole("button",{name:"恢复归档"}).click();
    await until("restore direct",()=>statusIs("accepted"));
    await archive();
    await until("archive direct",async()=>(await api("/api/tasks/"+directTask.id)).task.status==="archived");
    check(git(repo,"rev-parse","HEAD")===report.baseline,"direct task committed");
    record("direct workspace preview, undo and archive");

    step="attachments";
    await page.getByRole("button",{name:"超级助理",exact:true}).click();
    const {image}=challenge();
    const box=page.locator("#global-composer-input");
    const addImage=(kind,name)=>box.evaluate((el,{kind,name,data})=>{
      const files=new DataTransfer();
      files.items.add(new File([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],name,{type:"image/png"}));
      el.dispatchEvent(kind==="paste"?new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:files}):new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:files}));
    },{kind,name,data:image.data});
    await addImage("paste","clipboard.png");
    await page.getByRole("button",{name:"预览 clipboard.png"}).click();
    await page.getByRole("button",{name:"关闭预览"}).click();
    await addImage("drop","second.png");
    await page.getByRole("button",{name:"移除 second.png"}).click();
    const picker=page.locator('.composer-box input[type=file]');
    await picker.setInputFiles({name:"notes.txt",mimeType:"text/plain",buffer:Buffer.from("NOTES")});
    await page.getByRole("button",{name:"移除 notes.txt"}).waitFor();
    await box.fill("@agy VISIONCHECK 只读分析图片和附件");
    await page.locator('[aria-label="发送"]').click();
    const vision=await until("vision task",async()=>(await api("/api/tasks")).tasks.find(t=>t.goal.includes("VISIONCHECK")));
    const visualResult=await until("vision reply",async()=>{
      const d=await api("/api/tasks/"+vision.id);
      return d.runs[0]?.resultSummary?.includes("VISION_OK") && d;
    });
    check(visualResult.attachments.length===2 && visualResult.task.permLevel==="worktree_write","files or permission mismatch");
    check(!JSON.stringify(visualResult.events).includes(image.data),"raw image in event");
    await page.locator(".sidebar-task-btn").filter({hasText:"VISIONCHECK"}).first().click();
    await page.getByRole("button",{name:"预览 notes.txt"}).click();
    await page.getByText("NOTES",{exact:true}).waitFor();
    await page.keyboard.press("Escape");
    await picker.setInputFiles({name:"extra.md",mimeType:"text/markdown",buffer:Buffer.from("follow-up")});
    await page.getByRole("button",{name:"移除 extra.md"}).waitFor();
    await page.locator("#task-composer-input").fill("补充说明，继续分析");
    await page.getByRole("button",{name:"发送补充",exact:true}).click();
    await until("attached supplement",async()=>{
      const d=await api("/api/tasks/"+vision.id);
      return d.attachments.length===3 && d.runs.length===2 && !d.task.activeRunId;
    });
    await page.reload();
    await page.locator(".sidebar-task-btn").filter({hasText:"VISIONCHECK"}).first().click();
    await page.getByRole("button",{name:"预览 extra.md"}).waitFor();
    await shot("06-attachments");
    record("paste, drop, preview, remove, picker, task supplement and reload");
  }
}
async function checkSettings(p) {
  step = "settings";
  const settings = () => page.getByRole("button", { name: "设置", exact: true }).click();
  await settings();
  const section = page.locator(".clean-section").filter({ hasText: "已添加的本地项目" });
  const row = section.locator(".clean-row").filter({ hasText: "Acceptance" });
  const other = join(temp, "候选版验收样例");
  mkdirSync(other);
  git(other, "init", "-b", "feature/" + "branch".repeat(15));
  git(other, "-c", "user.email=test@local", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "test");
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, other);
  await section.getByText("添加目录", { exact: true }).click();
  await until("add", async () => (await api("/api/projects")).projects.length === 2);
  await settings();
  await section.getByText("候选版验收样例", { exact: true }).waitFor();
  const delivery = page.getByLabel("Acceptance 开发模式", { exact: true });
  const policy = page.getByLabel("Acceptance 默认审批方式", { exact: true });
  const project = async () => (await api("/api/projects")).projects.find((x) => x.id === p.id);
  await delivery.selectOption("direct");
  await until("mode", async () => (await project()).defaultDeliveryMode === "direct");
  await policy.selectOption("auto_workspace");
  await until("approval", async () => (await project()).defaultApprovalPolicy === "auto_workspace");
  const toggle = row.locator(".chip-toggle");
  const old = (await project()).autoRouteEnabled;
  await toggle.click();
  await until("toggle", async () => (await project()).autoRouteEnabled !== old);
  await page.reload();
  await page.locator(".project-switcher-name", { hasText: "候选版验收样例" }).waitFor();
  await settings();
  check(
    (await delivery.inputValue()) === "direct" &&
      (await policy.inputValue()) === "auto_workspace" &&
      (await project()).autoRouteEnabled !== old,
    "settings lost after reload",
  );
  record("add, mode, policy, routing, persistence");
  async function snap(width, height, zoom, label) {
    await app.evaluate(
      ({ BrowserWindow }, [w, h, z]) => {
        const win = BrowserWindow.getAllWindows()[0];
        win.setSize(w, h);
        win.webContents.setZoomFactor(z);
      },
      [width, height, zoom],
    );
    await sleep(350);
    await section.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await sleep(250);
    const measure = () =>
      section.evaluate((s) => {
        const controls = [...s.querySelectorAll("select,button")].filter((e) => e.offsetWidth);
        const bad = controls
          .filter((e) => {
            const r = e.getBoundingClientRect();
            return (
              r.left < 0 ||
              r.right > innerWidth + 1 ||
              (r.y >= 0 &&
                r.bottom < innerHeight &&
                !e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) &&
                e.closest(".project-row")?.getBoundingClientRect().top >= 0)
            );
          })
          .map((e) => e.innerText);
        const vertical = [...s.querySelectorAll(".project-path")].some((e) => e.clientWidth < 120);
        const add = controls.find((e) => e.innerText.includes("添加目录"));
        return {
          width: s.clientWidth,
          overflow: s.scrollWidth - s.clientWidth,
          vertical,
          bad,
          addHeight: add?.offsetHeight,
          controls: controls.map((e) => [e.offsetWidth, e.offsetHeight]),
        };
      });
    const bytes = await app.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString("base64"),
    );
    writeFileSync(join(out, label + ".png"), Buffer.from(bytes, "base64"));
    const m = await measure();
    record(label, { width, height, zoom, ...m, sha256: digest(Buffer.from(bytes, "base64")) });
    check(m.overflow <= 1 && !m.vertical && !m.bad.length && m.addHeight <= 45, label + " " + JSON.stringify(m));
    if (label === "minimum") {
      const style = await page.addStyleTag({ content: ".project-path{width:12px!important}" });
      check((await measure()).vertical, "negative layout fixture passed");
      await style.evaluate((e) => e.remove());
    }
  }
  await snap(1320, 870, 1, "normal");
  await snap(1020, 660, 1, "minimum");
  await snap(1020, 660, 1.25, "zoom");
  await snap(1020, 660, 1.5, "large");
  await snap(1020, 660, 1, "restored");
  await section.getByText("切换", { exact: true }).click();
  await settings();
  await row.locator(".pill.sage").waitFor();
  record("switch");
  const long = join(temp, "超长项目名称用于布局回归测试-" + "project".repeat(13));
  mkdirSync(long);
  await app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, long);
  await section.getByText("添加目录", { exact: true }).click();
  await until("long path", async () => (await api("/api/projects")).projects.length === 3);
  await settings();
  await snap(1020, 660, 1, "long");
  await snap(1320, 900, 1, "longWide");
  await row.getByRole("button", { name: "移除", exact: true }).click();
  await page.keyboard.press("Escape");
  check(!!(await project()), "Esc removed project");
  await row.getByRole("button", { name: "移除", exact: true }).click();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  check(!!(await project()), "cancel removed project");
  await row.getByRole("button", { name: "移除", exact: true }).click();
  await page.getByRole("button", { name: "确认移除", exact: true }).click();
  await until("remove sample", async () => !(await project()), 3000);
  check(existsSync(join(repo, "guard.txt")), "fixture lost");
  record("Esc, cancel, confirmed removal, local files retained");
  for (const dir of ["north", "south"]) {
    const path = join(temp, dir, "same");
    mkdirSync(path, { recursive: true });
    git(path, "init", "-b", "main");
    git(path, "-c", "user.email=test@local", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "test");
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, path);
    await section.getByText("添加目录", { exact: true }).click();
    await page.locator(".project-switcher-name", { hasText: "same" }).waitFor();
    await page.locator("#global-composer-input").fill("draft-" + dir);
    if (dir === "north") await settings();
  }
  for (const dir of ["north", "south"]) {
    const path = join(temp, dir, "same");
    await page.locator(".project-switcher-name").click();
    await page.getByRole("option", { name: "same · " + dir }).click();
    await until(
      "draft " + dir,
      async () => (await page.locator("#global-composer-input").inputValue()) === "draft-" + dir,
    );
    const current = (await api("/api/projects")).projects.find((p) => p.rootPath === path);
    const request = page.waitForRequest((r) => r.method() === "POST" && r.postData()?.includes("进度如何"));
    await page.locator("#global-composer-input").fill("进度如何");
    await page.locator('[aria-label="发送"]').click();
    check((await request).postDataJSON().projectId === current.id, "wrong same-name project");
    await page.getByText("当前范围内没有匹配的任务。", { exact: true }).first().waitFor();
  }
  check(!(await api("/api/tasks")).tasks.length, "query dispatched a task");
  record("same-name path, draft, request ID and read-only query");
}
async function cleanup() {
  try {
    await closeWindow();
  } finally {
    if (existsSync(infoPath)) {
      info = ownDaemon();
      await api("/api/system/shutdown", { force: true });
      await until(
        "daemon shutdown",
        () => !existsSync(join(data, "daemon.lock")),
        15000,
      );
    }
  }
  check(!existsSync(join(data, "daemon.lock")), "daemon still running");
  rmSync(temp, { recursive: true, force: true });
}
try {
  await run();
  report.status = "PASS";
} catch (e) {
  report.status = "FAIL";
  process.exitCode = 1;
  report.failure = {
    step,
    reason: String(e.message)
      .split("\n")[0]
      .replaceAll(temp, "<temp>")
      .slice(0, 180),
  };
  console.error(report.failure);
  if (page && !page.isClosed()) await shot("failure").catch(() => {});
} finally {
  try {
    await cleanup();
    report.cleaned = true;
  } catch {
    report.cleaned = false;
    report.status = "FAIL";
    process.exitCode = 1;
    console.error("Check isolated test instance:", temp);
  }
  report.finished = new Date().toISOString();
  save();
  console.log(report.status, mode);
}
