import { fixture, root } from "./fixture.mjs";
import { setTimeout as wait } from "node:timers/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { _electron as electron } from "playwright-core";
import electronPath from "electron";

const f = await fixture(),
  profile = mkdtempSync(f.dataDir + "/profile-"),
  sent = [];
let app, p;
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
let errors = 0;
let scenario;
function check(label, ok, detail = "") {
  if (!ok) errors++;
  const name = label
    .replace(new RegExp("^" + scenario + " "), "")
    .toLowerCase()
    .replaceAll(" ", "-");
  console.log("CHECK", ok ? "PASS" : "FAIL", scenario + "." + name);
  if (!ok) console.log("FAIL", label, detail);
}
const count = () => f.store.listTasks().length;
const restart = async () => {
  await app.close();
  await start();
  await nav("超级助理");
};
const equalOptions = (a, b) => a.shadow === b.shadow && a.kernel === b.kernel;
async function experiment(mode) {
  const msg = "实现桌面搜索模块 private-marker-" + mode;
  const before = count(),
    idx = sent.length;
  await settings(false, false);
  await choose(true, true);
  let inFlight;
  const accepted = new Promise((resolve) => {
    inFlight = resolve;
  });
  let unblock;
  const gate = new Promise((resolve) => {
    unblock = resolve;
  });
  const lose = async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    if (mode === "offline") return route.abort();
    const r = await route.fetch();
    check(mode + " accepted", r.status() === 200, r.status());
    if (mode === "inflight") {
      inFlight();
      await gate;
      return route.abort().catch(() => {});
    }
    return route.fulfill({
      status: 503,
      contentType: "application/json",
      headers: { "Access-Control-Allow-Origin": "*" },
      body: '{"error":"receipt lost"}',
    });
  };
  await p.route("**/api/commands", lose);
  await send(msg);
  if (mode === "inflight")
    await Promise.race([
      accepted,
      wait(9000).then(() => {
        throw Error("unaccepted");
      }),
    ]);
  else
    await p
      .getByText(/发送失败/)
      .first()
      .waitFor();
  check(
    mode + " local storage private",
    !(await p.evaluate(() => JSON.stringify(localStorage))).includes("private-marker"),
  );
  const persisted = await p.evaluate(async () => {
    const read = async () => {
      if (!(await indexedDB.databases()).some((d) => d.name === "harness.assistant.pending")) return [];
      return new Promise((resolve, reject) => {
        const q = indexedDB.open("harness.assistant.pending");
        q.onsuccess = () => {
          const db = q.result;
          const r = db.transaction("requests").objectStore("requests").getAll();
          r.onsuccess = () => {
            resolve(r.result);
            db.close();
          };
          r.onerror = () => reject(r.error);
        };
      });
    };
    return JSON.stringify([localStorage.getItem("harness.assistant.pending.v1"), await read()]);
  });
  check(
    mode + " pending metadata only",
    !persisted.includes("private-marker") && !persisted.includes(f.token) && !persisted.includes(f.dataDir),
  );
  await pause();
  await app.close();
  unblock();
  await start();
  await nav("超级助理");
  check(mode + " no auto-submit", sent.length === idx + 1);
  if (mode === "defaults") await settings(false, true);
  if (mode === "override") await choose(true, false);
  if (mode === "scope") {
    await p.getByRole("tab", { name: "全部项目" }).click();
    await send(msg);
    check("scope separate", !!sent[idx + 1] && sent[idx + 1].idempotencyKey !== sent[idx].idempotencyKey);
    await p.getByRole("tab", { name: /当前项目/ }).click();
    await pause();
    return;
  }
  if (mode === "clear") {
    await p
      .getByRole("button", { name: /清空.*记录/ })
      .first()
      .click();
    await p.getByRole("button", { name: "确认清空" }).click();
    await wait(400);
  }
  if (mode === "expire") {
    await p.addInitScript(() => {
      const now = Date.now();
      Date.now = () => now + 25 * 3600000;
    });
    await p.reload();
    await p.locator(".project-switcher-name").first().waitFor();
    await wait(500);
    await nav("超级助理");
  }
  const changed = ["edit", "override", "expire", "clear"].includes(mode);
  await send(msg + (mode === "edit" ? " 改成列表" : ""));
  await wait(450);
  const a = sent[idx],
    b = sent[idx + 1];
  check(
    mode + (changed ? " new request key" : " reused request key"),
    !!a && !!b && (a.idempotencyKey === b.idempotencyKey) === !changed,
  );
  if (!changed)
    check(
      mode + " frozen options",
      !!b && equalOptions(a.runOptions, b.runOptions),
      JSON.stringify(b?.runOptions),
    );
  if (mode === "override") check(mode + " explicit options", b?.runOptions.shadow && !b?.runOptions.kernel);
  const expected = before + (changed ? 2 : 1);
  check(mode + (changed ? " two tasks" : " one task"), count() === expected, count() - before);
  await pause();
  if (mode === "lost") {
    const delivered = count();
    await restart();
    await send(msg);
    check(
      "intentional new identical request",
      count() === delivered + 1 && sent.at(-1).idempotencyKey !== a.idempotencyKey,
      count() - before,
    );
    await pause();
  }
}
async function disabledStorage() {
  const before = count();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message.slice(0, 110)));
  await p.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("disabled storage", "SecurityError");
      },
    });
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new DOMException("disabled database", "SecurityError");
      },
    });
  });
  await p.reload();
  await p.locator(".project-switcher-name").first().waitFor();
  await nav("超级助理");
  await send("实现存储禁用场景");
  check("sending", count() === before + 1);
  await p.getByRole("button", { name: "打开 Diff 面板" }).first().click();
  await wait(800);
  check("Diff usable", (await p.locator(".diff-panel").count()) === 1);
  check("no renderer crash", (await p.locator(".project-switcher-name").count()) > 0);
  check("no page errors", errors.length === 0);
}
const modes = [
  "lost",
  "offline",
  "inflight",
  "defaults",
  "edit",
  "override",
  "expire",
  "clear",
  "scope",
  "storage",
];
try {
  await start();
  for (const mode of process.argv.slice(2).length ? process.argv.slice(2) : modes) {
    if (!modes.includes(mode)) throw Error("Unknown scenario " + mode);
    scenario = mode;
    if (mode === "storage") await disabledStorage();
    else await experiment(mode);
  }
  console.log("END failures", errors);
  if (errors) process.exitCode = 1;
} catch (e) {
  console.log("BLOCKED", e.message.slice(0, 340));
  process.exitCode = 2;
} finally {
  await app?.close();
  await pause();
  await f.close();
  rmSync(f.dataDir, { recursive: true, force: true });
}
