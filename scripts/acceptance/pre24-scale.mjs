import { HarnessStore } from "../../packages/core/src/index.ts";
import { matchesTaskTitleSearch } from "../../apps/desktop/src/lib/task-search.ts";
import { createWorkspaceRefresh } from "../../apps/desktop/src/lib/workspace-refresh.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
const dir = mkdtempSync(join(tmpdir(), "sa-scale-"));
try {
  for (const [projects, tasks, events] of [
    [2, 9, 874],
    [20, 1000, 10000],
    [100, 10000, 100000],
  ]) {
    const path = join(dir, "fixture" + tasks + ".db");
    let store = new HarnessStore(path);
    const sql = store.database.db;
    const ts = new Date().toISOString();
    const project = sql.prepare(
      "INSERT INTO projects (id,name,root_path,is_git_repo,default_executor_id,created_at,updated_at) VALUES(?,?,?,0,'agy-acp',?,?)",
    );
    const task = sql.prepare(
      "INSERT INTO tasks (id,project_id,title,goal,status,perm_level,created_at,updated_at) VALUES(?,?,?,?,?,'worktree_write',?,?)",
    );
    const ev = sql.prepare("INSERT INTO events (task_id,event_type,payload_json,created_at) VALUES(?,?,?,?)");
    store.database.transaction(() => {
      for (let i = 0; i < projects; i++) project.run("p" + i, "project" + i, join(dir, "p" + i), ts, ts);
      for (let i = 0; i < tasks; i++)
        task.run(
          "t" + i,
          "p" + (i % projects),
          i % 7 ? "普通" : "查找任务",
          i % 80 ? "test" : "记录".repeat(2000),
          ["archived", "paused", "needs_input", "ready_for_review"][i % 4],
          ts,
          ts,
        );
      for (let i = 0; i < events; i++) ev.run("t" + (i % tasks), "run_progress", '{"text":"test"}', ts);
    });
    store.close();
    const load = [],
      search = [],
      detail = [];
    for (let i = 0; i < 20; i++) {
      let t = performance.now();
      store = new HarnessStore(path);
      assert.equal(store.listProjects().length, projects);
      const all = store.listTasksWithResults();
      assert.equal(all.length, tasks);
      load.push(performance.now() - t);
      t = performance.now();
      const hits = all.filter((a) => a.projectId === "p0" && matchesTaskTitleSearch(a.title, "查 找"));
      assert.equal(hits.length, Math.ceil(tasks / (projects * 7)));
      search.push(performance.now() - t);
      t = performance.now();
      assert.ok(store.listEventsByTask("t" + (i % 2 ? 0 : tasks - 1)).length);
      detail.push(performance.now() - t);
      assert.equal(store.getLatestSeq(), events);
      store.close();
    }
    function agg(a) {
      a.sort((x, y) => x - y);
      return { median: a[9], p95: a[18] };
    }
    console.log(
      JSON.stringify({
        tasks,
        projects,
        events,
        ms: { reopenLists: agg(load), search: agg(search), events: agg(detail) },
      }),
    );
    if (tasks === 9) {
      store = new HarnessStore(path);
      let inFlight = 0,
        peak = 0,
        rounds = 0,
        seq = 0;
      const refresh = createWorkspaceRefresh(async () => {
        rounds++;
        peak = Math.max(peak, ++inFlight);
        await wait(180);
        seq = store.getLatestSeq();
        inFlight--;
      });
      for (const e of store.listEventsAfterSeq(0, 1000)) refresh.event();
      refresh.replayed();
      await wait(650);
      assert.ok(rounds <= 2);
      assert.equal(seq, 874);
      const start = performance.now();
      for (let i = 0; i < 3000; i++) {
        await wait(Math.max(0, start + 20 * i - performance.now()));
        store.appendEvent({ taskId: "t0", eventType: "run_progress", payload: { text: "回放" + i } });
        refresh.event();
      }
      await wait(700);
      assert.equal(peak, 1);
      assert.equal(seq, 3874);
      const old = rounds;
      refresh.connection();
      refresh.replayed();
      await wait(350);
      assert.equal(rounds, old + 1);
      refresh.dispose();
      store.close();
      console.log({ seconds: (performance.now() - start) / 1000, peak, rounds, seq });
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
