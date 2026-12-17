import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";
import assert from "node:assert/strict";
export async function exercise({ data, p, api, launch, closeWindow, until, shot, getPage, report, record }) {
  const n = Number(process.env.HARNESS_SCALE);
  const [projects, events] = { 9: [2, 874], 1000: [20, 10000], 10000: [100, 100000] }[n];
  const db = new DatabaseSync(join(data, "harness.db"));
  const project = db.prepare(
    "INSERT INTO projects (id,name,root_path,is_git_repo,default_executor_id,created_at,updated_at) VALUES(?,?,?,0,'agy-acp',?,?)",
  );
  const task = db.prepare(
    "INSERT INTO tasks (id,project_id,title,goal,status,perm_level,created_at,updated_at) VALUES(?,?,?,?,?,'worktree_write',?,?)",
  );
  const ev = db.prepare("INSERT INTO events (task_id,event_type,payload_json,created_at) VALUES(?,?,?,?)");
  const ts = new Date().toISOString();
  db.exec("BEGIN");
  for (let i = 1; i < projects; i++) {
    const dir = join(data, "Scale" + i);
    mkdirSync(dir);
    project.run("p" + i, "Scale" + i, dir, ts, ts);
  }
  for (let i = 0; i < n; i++) {
    const id = i % projects;
    const time = new Date(Date.now() - n + i).toISOString();
    task.run(
      "t" + i,
      id ? "p" + id : p.id,
      "查找任务" + id + "-" + i,
      "记录".repeat(i % 80 ? 1 : 2000),
      Math.floor(i / projects) % 2 ? "accepted" : "paused",
      time,
      time,
    );
  }
  for (let i = 0; i < events; i++) ev.run("t" + (i % n), "run_progress", '{"text":"test"}', ts);
  db.exec("COMMIT");
  db.close();
  const samples = { startup: [], switch: [], search: [], open: [] };
  for (let round = 0; round < Number(process.env.SCALE_ROUNDS ?? 20); round++) {
    await closeWindow();
    await api("/api/system/shutdown", { force: true });
    await until("stop", () => !existsSync(join(data, "daemon.lock")));
    let start = performance.now();
    await launch();
    const page = getPage();
    const sw = page.locator(".project-switcher-name");
    await sw.click();
    const opt = (name) => page.getByRole("option").filter({ has: page.getByText(name, { exact: true }) });
    await opt("Scale1").waitFor();
    samples.startup.push(performance.now() - start);
    if ((await sw.innerText()).includes("Scale1")) {
      await opt("Acceptance").click();
      await sw.click();
    }
    start = performance.now();
    await opt("Scale1").click();
    await page.locator(".sidebar-task-btn").filter({ hasText: "查找任务1-" }).first().waitFor();
    samples.switch.push(performance.now() - start);
    await page.getByRole("button", { name: "任务看板", exact: true }).click();
    const search = page.getByRole("searchbox");
    await search.waitFor();
    start = performance.now();
    await search.fill("查 找");
    assert.equal(await search.inputValue(), "查 找", "搜索输入发生变化");
    await page.locator(".kanban-filter-chip").click();
    const cards = page.locator(".kanban-card-title");
    const titles = await cards.allTextContents();
    assert.equal(titles.length, Math.ceil(Math.floor(n / projects) / 2));
    assert.ok(titles.every((t) => t.startsWith("查找任务1-")));
    samples.search.push(performance.now() - start);
    if (!round) await shot("scale-filter");
    const pick = round % 2 ? cards.first() : cards.last();
    const title = await pick.innerText();
    start = performance.now();
    await pick.click();
    await page.locator(".doc-meta-line").first().waitFor();
    assert.ok((await page.locator("main").innerText()).includes(title));
    samples.open.push(performance.now() - start);
    if (!round) await shot("scale-open");
    console.log(
      n,
      round,
      Object.values(samples).map((s) => Math.round(s.at(-1))),
    );
  }
  report.samples = samples;
  report.scale = Object.fromEntries(
    Object.entries(samples).map(([k, v]) => {
      const sorted = v.slice().sort((a, b) => a - b);
      return [
        k,
        { median: sorted[Math.ceil(v.length * 0.5) - 1], p95: sorted[Math.ceil(v.length * 0.95) - 1] },
      ];
    }),
  );
  console.log(report.scale);
  record("scale " + n);
}
