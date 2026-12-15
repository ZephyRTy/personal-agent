import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, isProcessGroupAlive, type SessionUpdateParams } from "./acp-client.ts";
import { CodexExecClient } from "./codex-client.ts";
import { ApprovalLedger, type PermissionDecision } from "./permission.ts";
import { SpikeReporter } from "./reporter.ts";
import {
  captureCandidateSnapshot,
  createSampleRepo,
  createWorktree,
  listWorktrees,
  mergeReviewedSnapshot,
  removeWorktree,
} from "./worktree.ts";

// Live end-to-end Spike across official AGY (Google OAuth) + Codex (ChatGPT) subscriptions.
const AGY_MODEL = process.env.SPIKE_MODEL ?? "gemini-4-neon-low";
const CODEX_MODEL = process.env.CODEX_MODEL; // undefined = Codex default

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function initOfficialAgy(client: AcpClient): Promise<string> {
  await client.initialize();
  const authRes = await client.authenticate("oauth-personal");
  return authRes?._meta?.antigravity?.tier?.name ?? "oauth-personal";
}

function createStatsCollector() {
  const stats = { updateTypes: {} as Record<string, number>, textLength: 0, toolCalls: [] as string[] };
  const handler = (params: SessionUpdateParams) => {
    const t = params.update?.sessionUpdate ?? "unknown";
    stats.updateTypes[t] = (stats.updateTypes[t] ?? 0) + 1;
    if (t === "agent_message_chunk" && typeof (params.update.content as any)?.text === "string") {
      stats.textLength += (params.update.content as any).text.length;
    }
    if (t === "tool_call") {
      stats.toolCalls.push(String(params.update.title ?? params.update.name ?? "tool"));
    }
  };
  return { stats, handler };
}

async function main() {
  const reporter = new SpikeReporter();
  const baseRoot = join(tmpdir(), `personal-agent-live-${Date.now()}`);

  const runLive = async (id: string, name: string, executor: string, fn: () => Promise<string>) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      reporter.record({ id, name, mode: "REAL", status: "PASS", executor, durationMs: Date.now() - t0, detail });
    } catch (err: any) {
      reporter.record({
        id,
        name,
        mode: "REAL",
        status: "FAIL",
        executor,
        durationMs: Date.now() - t0,
        detail: err?.message ?? String(err),
      });
    }
  };

  try {
    console.log(`=== Phase 0 Live Official-Subscription Spike (AGY=${AGY_MODEL} + Codex=${CODEX_MODEL ?? "default"}) ===\n`);

    // Live 1: AGY parallel worktrees on non-main branch + immutable snapshot merge + post-success cleanup
    await runLive("LIVE-1", "AGY parallel worktrees (non-main) + reviewed snapshot merge", `agy/${AGY_MODEL}`, async () => {
      const repoDir = join(baseRoot, "repo-l1");
      const wtRoot = join(baseRoot, "wt-l1");
      createSampleRepo(repoDir, "feat/phase0");

      const wtA = createWorktree(repoDir, wtRoot, "task-math");
      const wtB = createWorktree(repoDir, wtRoot, "task-greet");
      const colA = createStatsCollector();
      const colB = createStatsCollector();

      const clientA = new AcpClient({ useOfficialSubscription: true, logFile: join(baseRoot, "l1-a.log"), onUpdate: colA.handler });
      const clientB = new AcpClient({ useOfficialSubscription: true, logFile: join(baseRoot, "l1-b.log"), onUpdate: colB.handler });
      clientA.start();
      clientB.start();

      try {
        await Promise.all([initOfficialAgy(clientA), initOfficialAgy(clientB)]);
        const [sessA, sessB] = await Promise.all([clientA.newSession(wtA.path), clientB.newSession(wtB.path)]);
        await Promise.all([
          clientA.setModel(sessA.sessionId, AGY_MODEL).then(() => clientA.setMode(sessA.sessionId, "accept-edits")),
          clientB.setModel(sessB.sessionId, AGY_MODEL).then(() => clientB.setMode(sessB.sessionId, "accept-edits")),
        ]);

        await Promise.all([
          clientA.prompt(sessA.sessionId, "Create src/math.ts exporting `export function add(a: number, b: number): number { return a + b; }`. No shell commands. Reply briefly."),
          clientB.prompt(sessB.sessionId, "Create src/greet.ts exporting `export function greet(name: string): string { return `Hello, ${name}!`; }`. No shell commands. Reply briefly."),
        ]);
      } finally {
        const [sA, sB] = await Promise.all([clientA.confirmStop(), clientB.confirmStop()]);
        assert(sA.confirmed && sB.confirmed, "Both AGY process groups must confirm stop before merge");
      }

      const snapA = captureCandidateSnapshot(wtA);
      const snapB = captureCandidateSnapshot(wtB);
      assert(snapA.changedFiles.includes("src/math.ts"), "Snapshot A missing src/math.ts");
      assert(snapB.changedFiles.includes("src/greet.ts"), "Snapshot B missing src/greet.ts");

      const mA = mergeReviewedSnapshot(repoDir, wtA, snapA, "feat: add math");
      const mB = mergeReviewedSnapshot(repoDir, wtB, snapB, "feat: add greet");
      assert(mA.merged && mB.merged, `Merge failed: A=${JSON.stringify(mA)}, B=${JSON.stringify(mB)}`);

      // F03: Cleanup strictly AFTER merge verified
      removeWorktree(repoDir, wtA);
      removeWorktree(repoDir, wtB);
      assert(listWorktrees(repoDir).split("\n").filter(Boolean).length === 1, "Leftover worktree after cleanup");

      return `Merged src/math.ts & src/greet.ts into feat/phase0 cleanly; 0 leftover worktrees.`;
    });

    // Live 2: AGY real permission gate via shared Fail-Closed ApprovalLedger
    await runLive("LIVE-2", "AGY real permission gate (Deny then Allow Once via ApprovalLedger)", `agy/${AGY_MODEL}`, async () => {
      const repoDir = join(baseRoot, "repo-l2");
      createSampleRepo(repoDir);

      const isolatedCliDir = "personal-agent-spike-profile";
      const isolatedCliPath = join(homedir(), ".gemini", "antigravity-cli", isolatedCliDir);
      mkdirSync(isolatedCliPath, { recursive: true });
      writeFileSync(
        join(isolatedCliPath, "settings.json"),
        JSON.stringify({ toolPermission: "request-review", allowNonWorkspaceAccess: false }, null, 2)
      );

      const ledger = new ApprovalLedger();
      ledger.setActiveRun("live-run-perm");
      let desired: PermissionDecision = "reject_once";
      let intercepted = 0;

      const client = new AcpClient({
        useOfficialSubscription: true,
        args: ["acp", "--stdio", "--sandbox"],
        cliDirName: isolatedCliDir,
        logFile: join(baseRoot, "l2.log"),
        onPermissionRequest: async (params, reqId) => {
          intercepted++;
          ledger.registerRequest("live-run-perm", reqId, params.options);
          return ledger.resolveDecision("live-run-perm", reqId, desired);
        },
      });

      client.start();
      try {
        await initOfficialAgy(client);
        const sess = await client.newSession(repoDir);
        await client.setModel(sess.sessionId, AGY_MODEL);
        await client.setMode(sess.sessionId, "default");

        desired = "reject_once";
        await client.prompt(
          sess.sessionId,
          "Run `echo denied > denied_marker.txt` using run_command with BypassSandbox: true. Do not use write_file."
        );
        assert(!existsSync(join(repoDir, "denied_marker.txt")), "Denied command must not create denied_marker.txt");

        desired = "allow_once";
        await client.prompt(
          sess.sessionId,
          "Run `echo approved > approved_marker.txt` using run_command with BypassSandbox: true. Do not use write_file."
        );
        assert(existsSync(join(repoDir, "approved_marker.txt")), "Allowed command must create approved_marker.txt");
        assert(intercepted >= 2, `Expected >=2 permission callbacks, got ${intercepted}`);
      } finally {
        const stopEv = await client.confirmStop();
        rmSync(isolatedCliPath, { recursive: true, force: true });
        assert(stopEv.confirmed, "AGY process group must confirm stop");
      }

      return `Intercepted ${intercepted} real callbacks via fail-closed ApprovalLedger (deny=blocked, allow=executed).`;
    });

    // Live 3: AGY cooperative cancel + confirmed process-group exit
    await runLive("LIVE-3", "AGY cooperative cancel + confirmed process-group exit", `agy/${AGY_MODEL}`, async () => {
      const repoDir = join(baseRoot, "repo-l3");
      createSampleRepo(repoDir);

      let sid = "";
      let cancelAt = 0;
      const client = new AcpClient({
        useOfficialSubscription: true,
        logFile: join(baseRoot, "l3.log"),
        onUpdate: (p) => {
          const t = p.update?.sessionUpdate;
          if (!cancelAt && sid && (t === "agent_thought_chunk" || t === "agent_message_chunk")) {
            cancelAt = Date.now();
            client.cancel(sid);
          }
        },
      });

      client.start();
      const pid = client.pid;
      let cancelLatency = -1;
      try {
        await initOfficialAgy(client);
        const sess = await client.newSession(repoDir);
        sid = sess.sessionId;
        await client.setModel(sid, AGY_MODEL);
        await client.setMode(sid, "plan");

        const res = await client.prompt(
          sid,
          "Write a 25-section treatise comparing Raft, Paxos, Viewstamped Replication, and PBFT with full pseudocode."
        );
        cancelLatency = cancelAt ? Date.now() - cancelAt : -1;
        assert(client.cancelSent === true, "cancelSent must be recorded");
        assert(res.stopReason === "cancelled", `Expected stopReason=cancelled, got ${res.stopReason}`);
        await client.closeSession(sid);
      } finally {
        const stopEv = await client.confirmStop();
        assert(stopEv.confirmed && !isProcessGroupAlive(pid), "Process group must be fully dead");
      }

      return `cancelSent=true, stopReason=cancelled in ${cancelLatency}ms, process group PID ${pid} confirmed dead.`;
    });

    // Live 4: Cross-Executor Handoff (AGY -> Codex on the SAME Worktree via Independent Task Brief, F04!)
    await runLive("LIVE-4", "Cross-executor handoff (AGY -> Codex) on same Worktree via Task Brief", "agy -> codex", async () => {
      const repoDir = join(baseRoot, "repo-l4");
      const wtRoot = join(baseRoot, "wt-l4");
      createSampleRepo(repoDir, "main");
      const wt = createWorktree(repoDir, wtRoot, "task-handoff");

      // Step A: AGY implements src/calc.ts and exits completely
      const agy = new AcpClient({ useOfficialSubscription: true, logFile: join(baseRoot, "l4-agy.log") });
      agy.start();
      try {
        await initOfficialAgy(agy);
        const sess = await agy.newSession(wt.path);
        await agy.setModel(sess.sessionId, AGY_MODEL);
        await agy.setMode(sess.sessionId, "accept-edits");
        await agy.prompt(
          sess.sessionId,
          "Create src/calc.ts exporting `export function multiply(a: number, b: number): number { return a * b; }`. Do not create tests yet. Reply briefly."
        );
      } finally {
        const stopEv = await agy.confirmStop();
        assert(stopEv.confirmed, "AGY must be confirmed stopped before Codex handoff!");
      }

      // Harness builds independent Task Brief from actual filesystem snapshot (no AGY private session)
      const midSnapshot = captureCandidateSnapshot(wt);
      assert(midSnapshot.changedFiles.includes("src/calc.ts"), "AGY did not create src/calc.ts");

      const handoffPrompt = [
        "You are taking over an existing task in this Git worktree from a previous executor.",
        "Task Goal: Implement `multiply(a, b)` in `src/calc.ts` and add a Node test in `test/calc.test.ts` verifying `multiply(6, 7) === 42`.",
        "Constraints: Keep existing `src/calc.ts` intact unless buggy. Use Node's built-in `node:test` and `node:assert/strict`.",
        `Completed so far (verified from git diff): changed files = ${JSON.stringify(midSnapshot.changedFiles)}.`,
        "Remaining work: Create `test/calc.test.ts` importing `../src/calc.ts`, run `node --test test/calc.test.ts` to verify it passes, then summarize.",
      ].join("\n");

      // Step B: Codex (ChatGPT subscription) takes over the SAME Worktree
      const codex = new CodexExecClient();
      const codexRes = await codex.run({
        cwd: wt.path,
        model: CODEX_MODEL,
        prompt: handoffPrompt,
        sandbox: "workspace-write",
        useChatGptSubscription: true,
      });

      assert(codexRes.stopEvidence.confirmed, "Codex process group must be confirmed stopped");
      assert(codexRes.exitCode === 0, `Codex exited with code ${codexRes.exitCode}`);
      assert(existsSync(join(wt.path, "src/calc.ts")), "Codex must preserve AGY's src/calc.ts");
      assert(existsSync(join(wt.path, "test/calc.test.ts")), "Codex must create test/calc.test.ts");

      // Independent harness verification: run the unit test ourselves!
      execFileSync("node", ["--test", "test/calc.test.ts"], { cwd: wt.path, encoding: "utf8" });

      const finalSnap = captureCandidateSnapshot(wt);
      const mergeRes = mergeReviewedSnapshot(repoDir, wt, finalSnap, "feat: add multiply + test (AGY -> Codex handoff)");
      assert(mergeRes.merged, `Final handoff merge failed: ${JSON.stringify(mergeRes)}`);
      removeWorktree(repoDir, wt);

      return `AGY created src/calc.ts & stopped; Codex took over same Worktree (${codexRes.events.length} JSONL events), wrote & verified test/calc.test.ts, merged cleanly.`;
    });

    const summary = reporter.summarize();
    if (!summary.allStrictlyPassed) {
      process.exitCode = 1;
    }
  } finally {
    rmSync(baseRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
