import { fixture, root } from "./fixture.mjs";
import { setTimeout as wait } from "node:timers/promises";
import { mkdtempSync } from "node:fs";
import { _electron as electron } from "playwright-core";
const f = await fixture(),
  profile = mkdtempSync(f.dataDir + "/profile-"),
  sent = [];
let app, p;
import electronPath from "electron";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
function exp(label, a, b) {
  console.log(JSON.stringify({ label, expected: a, actual: b }));
  const id="delivery."+label.toLowerCase().replace(/[^a-z0-9]+/g,"-");
  try {assert.deepEqual(b, a, label);} catch(e){console.log("CHECK FAIL "+id);throw e;}
  console.log("CHECK PASS "+id);
}
async function start() {
  app = await electron.launch({
    executablePath: electronPath,
    args: [import.meta.dirname + "/hidden.cjs"],
    env: {
      ...process.env,
      GATES: profile,
      HTML: root + "/apps/desktop/dist/index.html",
      BASE: f.server.baseUrl,
      TEST_TOKEN: f.token,
    },
  });
  p = await app.firstWindow();
  p.setDefaultTimeout(8000);
  p.on("pageerror", (e) => console.log("pageerror", e.message.slice(0, 140)));
  p.on("request", (req) => {
    if (req.url().endsWith("/api/commands") && req.method() === "POST") {
      const j = req.postDataJSON();
      sent.push(j);
      console.log("sent", j.text.substring(0, 23), j.runOptions);
    }
  });
  await p.locator(".project-switcher-name").first().waitFor();
  await wait(400);
}
const nav = async (text) => {
  await p.getByRole("button", { name: text, exact: true }).first().click();
  await wait(280);
};
const summary = () => p.locator(".composer-box summary").filter({ hasText: "运行选项" }).first();
const options = async () => {
  if (!(await summary().evaluate((e) => e.parentElement.open))) await summary().click();
  return summary().locator("..");
};
const flags = async () => {
  let t = await summary().innerText();
  return [/影子监督\s*开/.test(t), /TaskKernel\s*开/.test(t)];
};
async function choose(s, k) {
  const section = await options();
  for (const [i, val] of [s, k].entries()) {
    if (await section.locator("select").count()) await section.locator("select").nth(i).selectOption(String(val));
    else await section.locator("input[role=switch]").nth(i).setChecked(val);
  }
}
async function settings(s, k) {
  await nav("设置");
  for (const [i, val] of [s, k].entries()) {
    const control = p.locator(".settings-column input[role=switch]").filter({ visible: true }).nth(i);
    await control.setChecked(val);
  }
  await nav("超级助理");
}
const draft = () => p.locator(".composer-input").first();
const send = async (text) => {
  await draft().fill(text);
  await p.locator(".send-circle-btn").first().click();
  await wait(900);
};
const pause = async () => {
  for (const t of f.store.listTasks()) if (t.activeRunId) await f.pause(t.id);
};
const retry = async () => {
  await p.getByRole("button", { name: "原样重试" }).last().click();
  await p
    .getByText(/发送失败/)
    .first()
    .waitFor({ state: "hidden" });
  await wait(350);
};
const fault = process.argv[2];
try {
  if (fault !== "panel") {
    await start();
    for (const identical of [false, true]) {
      const before = f.store.listTasks().length,
        offset = sent.length;
      const names = (identical ? ["乙", "乙", "乙"] : ["甲", "乙", "丙"]).map((x) => "实现模块" + x);
      const text = names.join("\n---\n");
      await choose(false, true);
      await draft().fill(text);
      await (await options()).locator("input[type=checkbox]").last().check();
      let i = 0;
      const fail = (route) =>
        route.request().method() === "POST" && ++i === 2 ? route.abort() : route.continue();
      await p.route("**/api/commands", fail);
      await send(text);
      await p
        .getByText(/发送失败/)
        .first()
        .waitFor();
      await p.unroute("**/api/commands", fail);
      const remaining = names.slice(1).join("\n---\n");
      exp("remaining before retry", remaining, await draft().inputValue());
      await pause();
      await retry();
      if (fault === "stale-draft") await draft().fill(remaining);
      const tail = await draft().inputValue();
      await pause();
      await send(tail);
      const tasks = f.store.listTasks().slice(0, f.store.listTasks().length - before);
      exp(
        "created tasks",
        names,
        tasks.reverse().map((t) => t.title),
      );
      exp("remaining after retry", names[2], tail);
      exp(
        "per-task options",
        names.map(() => [false, true]),
        tasks.map((t) => f.flags(t.id)),
      );
      const keys = sent.slice(offset).map((x) => x.idempotencyKey);
      exp("retry key", keys[1], keys[2]);
      exp("distinct requests", 3, new Set(keys).size);
      await pause();
    }
    for (const button of [false, true]) {
      await settings(true, false);
      const before = f.store.listTasks().length;
      const lost = async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const r = await route.fetch();
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          headers: { "Access-Control-Allow-Origin": "*" },
          body: '{"error":"lost response"}',
        });
        exp("accepted before loss", 200, r.status());
      };
      const text = "实现历史查询模块";
      await p.route("**/api/commands", lost);
      await send(text);
      await p.unroute("**/api/commands", lost);
      await settings(false, true);
      exp("frozen options", [true, false], await flags());
      if (fault === "new-key")
        await p.route("**/api/commands", (route) =>
          route.request().method() === "POST"
            ? route.continue({
                postData: JSON.stringify({
                  ...route.request().postDataJSON(),
                  idempotencyKey: crypto.randomUUID(),
                }),
              })
            : route.continue(),
        );
      if (button) await retry();
      else await send(text);
      exp("accepted once", 1, f.store.listTasks().length - before);
      exp("key reused", sent.at(-2).idempotencyKey, sent.at(-1).idempotencyKey);
      exp("options reused", sent.at(-2).runOptions, sent.at(-1).runOptions);
      await pause();
      await send(text);
      exp("intentional new send", 2, f.store.listTasks().length - before);
      await pause();
    }
  }
  if (fault === "panel") {
    const cfg = f.store.getExecutorConfig("codex-exec");
    const model = "gpt-6.3-astra";
    f.store.upsertExecutorConfig({
      ...cfg,
      defaultModel: model,
      config: {
        ...cfg.config,
        defaultEffort: "low",
        modelCatalog: {
          executorId: cfg.executorId,
          source: "fallback",
          fetchedAt: new Date().toISOString(),
          models: [
            {
              id: model,
              displayName: model,
              defaultEffort: "low",
              efforts: ["low", "medium"].map((id) => ({ id, label: id, wireEffort: id })),
            },
          ],
        },
      },
    });
    const result = await f.submit("qa-effort", {}, { text: "实现推理强度核对" });
    assert.equal(result.status, 200);
    const id = result.body.task.id;
    const current = () => f.store.listRunsByTask(id)[0].reasoningEffort;
    exp("current run", "medium", current());
    await start();
    await p.locator(".sidebar-task-btn").filter({ hasText: "推理强度核对" }).first().click();
    const panel = p.locator(".quality-panel");
    await panel.locator("summary").first().click();
    const report = panel.locator(".qa-report");
    await report.locator("summary").first().click();
    await report.getByText("开发耗时", {exact:false}).first().waitFor();
    await report.getByRole("button",{name:"导出交付报告 JSON"}).waitFor();
    await report.locator("summary").first().click();
    console.log("PASS delivery report");
    await panel.getByRole("button", { name: "重新检查" }).click();
    await panel.getByText(/手动复查/).waitFor();
    await panel.getByLabel("人工检查项").fill("检查恢复后的实际参数");
    await panel.getByRole("button", { name: /添加人工检查/ }).click();
    await panel.locator("li").filter({ hasText: "检查恢复后的实际参数" }).waitFor();
    await panel.getByLabel("批次").fill("qa");
    await panel.getByLabel("工单号").fill("BUG-01");
    await panel.getByRole("button", { name: "保存并统计" }).click();
    await panel.getByText(/首次成功/).waitFor();
    await panel.locator("summary").first().click();
    const picker = p.locator(".model-picker-trigger").last();
    exp("next inherits live run", true, (await picker.innerText()).includes("中"));
    await picker.click();

    await p.getByRole("button", { name: "low", exact: true }).click();
    await p.keyboard.press("Escape");
    exp("next explicitly changed", true, (await picker.innerText()).includes("轻"));
    exp("current still unchanged", "medium", current());
    const supplement = p.locator('textarea[placeholder*="排入下一轮"]').last();
    await supplement.fill("继续实现推理强度核对");
    await supplement.press("Enter");
    await wait(600);
    exp("queued selection", "low", f.store.listPendingSupplements(id)[0]?.reasoningEffort);
    await pause();
    await f.rt.handoffOrResumeTask(id, {});
    exp("resumed effort", "low", current());
    await p.reload();
    await p.locator(".sidebar-task-btn").filter({ hasText: "推理强度核对" }).first().click();
    await picker.waitFor();
    exp("reload keeps effective effort", true, (await picker.innerText()).includes("轻"));
    await p.getByText("立即插话", { exact: true }).first().click();
    await picker.click();
    await p.getByRole("button", { name: "medium", exact: true }).click();
    await p.keyboard.press("Escape");
    const interrupt = p.locator(".composer-input").last();
    await interrupt.fill("立即修改推理强度场景");
    await interrupt.press("Enter");
    for (let i = 0; i < 50 && current() !== "medium"; i++) await wait(100);
    exp("interrupt effort", "medium", current());
    await pause();
  }
  console.log("PASS delivery", fault ?? "regression");
} catch (e) {
  console.error(e.code === "ERR_ASSERTION" ? "FAIL" : "BLOCKED", e);
  process.exitCode = e.code === "ERR_ASSERTION" ? 1 : 2;
} finally {
  await app?.close();
  await pause();
  await f.close();
  rmSync(f.dataDir, { recursive: true, force: true });
}
