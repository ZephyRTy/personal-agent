import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient, isProcessGroupAlive, parseAgyLogLine, signalProcessGroup } from "./acp-client.ts";
import { buildOfficialCodexEnv } from "./codex-client.ts";
import { ApprovalLedger, selectPermissionOption } from "./permission.ts";
import { SpikeReporter } from "./reporter.ts";
import {
  captureCandidateSnapshot,
  createSampleRepo,
  createWorktree,
  getCurrentBranch,
  listWorktrees,
  mergeReviewedSnapshot,
  removeWorktree,
} from "./worktree.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = join(__dirname, "mock-acp-server.ts");

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function runCheck(
  reporter: SpikeReporter,
  id: string,
  name: string,
  mode: "REAL" | "MOCK" | "FIXTURE",
  fn: () => Promise<{ status?: "PASS" | "SKIPPED" | "BLOCKED"; executor?: string; detail: string }>
) {
  const t0 = Date.now();
  try {
    const out = await fn();
    reporter.record({
      id,
      name,
      mode,
      status: out.status ?? "PASS",
      executor: out.executor,
      durationMs: Date.now() - t0,
      detail: out.detail,
    });
  } catch (err: any) {
    reporter.record({
      id,
      name,
      mode,
      status: "FAIL",
      durationMs: Date.now() - t0,
      detail: err?.message ?? String(err),
    });
  }
}

async function main() {
  const reporter = new SpikeReporter();
  const baseRoot = join(tmpdir(), `personal-agent-verify-${Date.now()}`);

  try {
    console.log("=== Phase 0 Hardened Verification Suite (F01 / F02 / F03 / F05) ===\n");

    // F01-1: Fail-closed permission option selection
    await runCheck(reporter, "F01-1", "Fail-closed permission option matching (shuffled / missing / empty)", "FIXTURE", async () => {
      const shuffled = [
        { optionId: "deny-id", name: "Deny", kind: "reject_once" },
        { optionId: "allow-id", name: "Allow", kind: "allow_once" },
      ];
      const r1 = selectPermissionOption(shuffled, "allow_once");
      assert(r1.outcome === "selected" && r1.optionId === "allow-id", "Shuffled allow_once mismatch");

      const r2 = selectPermissionOption(shuffled, "reject_once");
      assert(r2.outcome === "selected" && r2.optionId === "deny-id", "Shuffled reject_once mismatch");

      // Critical audit case: user says reject_once, but options[0] is allow_once and no reject_once exists!
      const onlyAllow = [{ optionId: "allow-id", name: "Allow", kind: "allow_once" }];
      const r3 = selectPermissionOption(onlyAllow, "reject_once");
      assert(r3.outcome === "cancelled", `Must fail-closed when reject_once missing, got: ${JSON.stringify(r3)}`);

      // Critical audit case: user says allow_once, only allow_always exists -> must NOT silently escalate
      const onlyAlways = [{ optionId: "always-id", name: "Allow Always", kind: "allow_always" }];
      const r4 = selectPermissionOption(onlyAlways, "allow_once");
      assert(r4.outcome === "cancelled", `Must not escalate allow_once to allow_always, got: ${JSON.stringify(r4)}`);

      // Empty options -> fail-closed
      const r5 = selectPermissionOption([], "allow_once");
      assert(r5.outcome === "cancelled", "Empty options must fail-closed");

      return { detail: "All 5 edge cases passed with strict fail-closed semantics." };
    });

    // F01-2: Run/Request bound ApprovalLedger
    await runCheck(reporter, "F01-2", "ApprovalLedger binds (runId, requestId) and rejects stale/duplicate approvals", "FIXTURE", async () => {
      const ledger = new ApprovalLedger();
      const opts = [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ];
      ledger.setActiveRun("run-1");
      ledger.registerRequest("run-1", "req-A", opts);

      const first = ledger.resolveDecision("run-1", "req-A", "allow_once");
      assert(first.outcome === "selected" && first.optionId === "allow", "First valid approval failed");

      // Duplicate replay must be rejected
      const dup = ledger.resolveDecision("run-1", "req-A", "allow_once");
      assert(dup.outcome === "cancelled", "Duplicate approval must be rejected");

      // Switching active run must invalidate pending approvals from old run
      ledger.registerRequest("run-1", "req-B", opts);
      ledger.setActiveRun("run-2");
      const stale = ledger.resolveDecision("run-1", "req-B", "allow_once");
      assert(stale.outcome === "cancelled" && stale.reason === "stale_run_approval_rejected", "Stale run approval must be rejected");

      return { detail: "Cross-run invalidation and duplicate-replay rejection verified." };
    });

    // F02-1: Process-group termination kills grandchild writers too
    await runCheck(reporter, "F02-1", "Process-group termination kills descendant grandchild processes", "MOCK", async () => {
      // Spawn a detached parent node process that spawns a long-lived sleeping grandchild
      const child = spawn(
        "node",
        [
          "-e",
          `const { spawn } = require('node:child_process');
           const g = spawn('sleep', ['30']);
           console.log(g.pid);
           setInterval(() => {}, 1000);`,
        ],
        { detached: true, stdio: ["ignore", "pipe", "pipe"] }
      );
      const grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for grandchild PID")), 3000);
        child.stdout.once("data", (d) => {
          clearTimeout(timer);
          resolve(Number(d.toString().trim()));
        });
      });

      assert(child.pid && grandchildPid > 0, "Expected valid parent and grandchild PIDs");
      assert(isProcessGroupAlive(child.pid), "Process group should be alive before kill");

      signalProcessGroup(child.pid!, "SIGTERM");
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && isProcessGroupAlive(child.pid)) {
        await new Promise((r) => setTimeout(r, 30));
      }
      if (isProcessGroupAlive(child.pid)) {
        signalProcessGroup(child.pid!, "SIGKILL");
      }

      const groupAlive = isProcessGroupAlive(child.pid);
      let grandchildAlive = false;
      try {
        process.kill(grandchildPid, 0);
        grandchildAlive = true;
      } catch {
        grandchildAlive = false;
      }
      assert(!groupAlive && !grandchildAlive, `Process leak detected: group=${groupAlive}, grandchild=${grandchildAlive}`);

      return { detail: `Parent PID ${child.pid} and grandchild PID ${grandchildPid} both confirmed dead.` };
    });

    // F02-2: Mock ACP permission gate + cooperative cancel + stop_confirmed
    await runCheck(reporter, "F02-2", "Mock ACP Deny/Allow + cooperative cancel + confirmStop state machine", "MOCK", async () => {
      const dir = join(baseRoot, "mock-perm");
      createSampleRepo(dir);

      const ledger = new ApprovalLedger();
      ledger.setActiveRun("mock-run-1");
      let desired: "reject_once" | "allow_once" = "reject_once";
      let activeSession = "";
      let cancelTriggered = false;

      const client = new AcpClient({
        command: "node",
        args: [MOCK_SERVER],
        onUpdate: (p) => {
          if (
            activeSession &&
            !cancelTriggered &&
            p.update?.sessionUpdate === "agent_message_chunk" &&
            String((p.update.content as any)?.text ?? "").includes("chunk-0")
          ) {
            cancelTriggered = true;
            client.cancel(activeSession);
          }
        },
        onPermissionRequest: async (params, reqId) => {
          ledger.registerRequest("mock-run-1", reqId, params.options);
          return ledger.resolveDecision("mock-run-1", reqId, desired);
        },
      });

      client.start();
      try {
        await client.initialize();
        const sess = await client.newSession(dir);
        activeSession = sess.sessionId;

        desired = "reject_once";
        await client.prompt(activeSession, "NEED_PERMISSION: denied.txt");
        assert(!existsSync(join(dir, "denied.txt")), "Denied file must not exist");

        desired = "allow_once";
        await client.prompt(activeSession, "NEED_PERMISSION: allowed.txt");
        assert(existsSync(join(dir, "allowed.txt")), "Allowed file must exist");

        const cancelRes = await client.prompt(activeSession, "LONG_STREAM");
        assert(client.cancelSent === true, "cancelSent evidence must be true");
        assert(cancelRes.stopReason === "cancelled", `Expected cancelled, got ${cancelRes.stopReason}`);
      } finally {
        const stopEv = await client.confirmStop();
        assert(stopEv.confirmed && client.state === "stop_confirmed", "confirmStop must verify full exit");
      }

      return { executor: "mock-acp-server", detail: "Deny/Allow verified via shared ledger; cancelSent=true & stop_confirmed." };
    });

    // F03-1: Non-main target branch + mixed changes complete snapshot
    await runCheck(reporter, "F03-1", "Non-main branch worktree + mixed changes (commit/staged/unstaged/untracked) snapshot", "REAL", async () => {
      const repoDir = join(baseRoot, "repo-f03-1");
      const wtRoot = join(baseRoot, "wt-f03-1");
      createSampleRepo(repoDir, "feat/checkout");

      const wt = createWorktree(repoDir, wtRoot, "task-mixed");
      assert(wt.targetBranch === "feat/checkout", `Expected targetBranch feat/checkout, got ${wt.targetBranch}`);

      // 1) Existing commit on task branch
      writeFileSync(join(wt.path, "src/committed.ts"), "export const c = 1;\n");
      git(wt.path, ["add", "src/committed.ts"]);
      git(wt.path, ["commit", "-m", "wip: committed inside task"]);

      // 2) Staged change
      writeFileSync(join(wt.path, "src/staged.ts"), "export const s = 2;\n");
      git(wt.path, ["add", "src/staged.ts"]);

      // 3) Unstaged modification
      writeFileSync(join(wt.path, "src/index.ts"), 'export const APP_NAME = "updated";\n');

      // 4) New untracked file
      writeFileSync(join(wt.path, "src/untracked.ts"), "export const u = 4;\n");

      const snap = captureCandidateSnapshot(wt);
      for (const f of ["src/committed.ts", "src/staged.ts", "src/index.ts", "src/untracked.ts"]) {
        assert(snap.changedFiles.includes(f), `Snapshot missed file: ${f}`);
        assert(snap.fullDiff.includes(f), `Snapshot diff missed file: ${f}`);
      }

      const mergeRes = mergeReviewedSnapshot(repoDir, wt, snap, "feat: mixed changes");
      assert(mergeRes.merged === true, `Expected clean merge into feat/checkout, got: ${JSON.stringify(mergeRes)}`);
      assert(getCurrentBranch(repoDir) === "feat/checkout", "Target branch should remain feat/checkout");
      for (const f of ["src/committed.ts", "src/staged.ts", "src/index.ts", "src/untracked.ts"]) {
        assert(existsSync(join(repoDir, f)), `Merged target branch missing ${f}`);
      }

      removeWorktree(repoDir, wt);
      assert(listWorktrees(repoDir).split("\n").filter(Boolean).length === 1, "Leftover worktree after clean merge");

      return { detail: `Merged 4 mixed change types cleanly into non-main branch '${wt.targetBranch}' and cleaned up.` };
    });

    // F03-2: TOCTOU guards & conflict preservation
    await runCheck(reporter, "F03-2", "Preview/Merge TOCTOU guards (branch switch / IDE edit / dirty target / conflict)", "REAL", async () => {
      const repoDir = join(baseRoot, "repo-f03-2");
      const wtRoot = join(baseRoot, "wt-f03-2");
      createSampleRepo(repoDir, "main");

      const wt = createWorktree(repoDir, wtRoot, "task-guard");
      writeFileSync(join(wt.path, "src/feature.ts"), "export const v = 1;\n");
      const reviewedSnap = captureCandidateSnapshot(wt);

      // Guard A: User switched target repo branch after preview
      git(repoDir, ["checkout", "-b", "other-branch"]);
      const resBranch = mergeReviewedSnapshot(repoDir, wt, reviewedSnap, "feat");
      assert(!resBranch.merged && resBranch.reason === "target_branch_changed", "Must reject when target branch changed");
      assert(existsSync(wt.path), "Worktree must be preserved on rejected merge");
      git(repoDir, ["checkout", "main"]);

      // Guard B: Target repo has dirty uncommitted edits
      writeFileSync(join(repoDir, "README.md"), "User dirty local edit\n");
      const resDirty = mergeReviewedSnapshot(repoDir, wt, reviewedSnap, "feat");
      assert(!resDirty.merged && resDirty.reason === "target_repo_dirty", "Must reject when target repo dirty");
      assert(readFileSync(join(repoDir, "README.md"), "utf8").includes("User dirty local edit"), "User local edit must stay intact");
      git(repoDir, ["checkout", "--", "README.md"]);

      // Guard C: IDE edited worktree file after preview
      writeFileSync(join(wt.path, "src/feature.ts"), "export const v = 2; // edited in IDE\n");
      const resStale = mergeReviewedSnapshot(repoDir, wt, reviewedSnap, "feat");
      assert(!resStale.merged && resStale.reason === "candidate_changed_since_review", "Must reject when worktree changed post-review");
      assert(existsSync(wt.path), "Worktree must be preserved when snapshot stale");

      // Guard D: Uncommitted worktree refuses non-forced removal
      let refusedUnforced = false;
      try {
        removeWorktree(repoDir, wt);
      } catch {
        refusedUnforced = true;
      }
      assert(refusedUnforced, "removeWorktree must refuse deleting dirty worktree without forceDiscard");

      // Guard E: Real merge conflict aborts cleanly and preserves both target and task worktree
      writeFileSync(join(repoDir, "src/index.ts"), 'export const APP_NAME = "main-edit";\n');
      git(repoDir, ["add", "src/index.ts"]);
      git(repoDir, ["commit", "-m", "main conflicting edit"]);

      writeFileSync(join(wt.path, "src/index.ts"), 'export const APP_NAME = "task-edit";\n');
      const freshSnap = captureCandidateSnapshot(wt);
      const resConflict = mergeReviewedSnapshot(repoDir, wt, freshSnap, "task conflicting edit");
      assert(!resConflict.merged && resConflict.reason === "merge_conflict", "Must detect and abort merge conflict");
      assert(readFileSync(join(repoDir, "src/index.ts"), "utf8").includes("main-edit"), "Main branch must remain uncorrupted");
      assert(existsSync(wt.path) && readFileSync(join(wt.path, "src/index.ts"), "utf8").includes("task-edit"), "Task worktree must remain openable after conflict");

      removeWorktree(repoDir, wt, { forceDiscard: true });
      return { detail: "All 5 F03 guards verified: branch switch, dirty target, IDE edit TOCTOU, unforced cleanup refusal, conflict abort." };
    });

    // F05-1: Real AGY control plane (honestly reports SKIPPED if sandbox blocks ~/.gemini/antigravity-cli)
    await runCheck(reporter, "F05-1", "Real `agy acp --stdio` official OAuth control plane", "REAL", async () => {
      const dir = join(baseRoot, "agy-ctrl");
      createSampleRepo(dir);
      const client = new AcpClient({ command: "agy", useOfficialSubscription: true, logFile: join(baseRoot, "agy.log") });
      client.start();
      try {
        const init = await client.initialize();
        assert(init.protocolVersion === 1, "Expected protocolVersion=1");
        try {
          const auth = await client.authenticate("oauth-personal");
          const tier = auth?._meta?.antigravity?.tier?.name ?? "oauth-personal";
          const sess = await client.newSession(dir);
          await client.setMode(sess.sessionId, "plan");
          await client.setModel(sess.sessionId, "gemini-4-neon-low");
          await client.closeSession(sess.sessionId);
          return {
            executor: `agy ${init.agentInfo?.version}`,
            detail: `Authenticated (${tier}), session/new (${sess.models?.availableModels?.length} models), set_mode, set_model, close OK.`,
          };
        } catch (err: any) {
          if (String(err?.message ?? "").includes("operation not permitted")) {
            return {
              status: "SKIPPED",
              executor: `agy ${init.agentInfo?.version}`,
              detail: "Initialize OK, but authenticate/session/new skipped inside sandbox (~/.gemini/antigravity-cli blocked).",
            };
          }
          throw err;
        }
      } finally {
        const stopEv = await client.confirmStop();
        assert(stopEv.confirmed, "Real agy process group failed confirmStop()");
      }
    });

    // F05-2: Real Codex CLI health & login check
    await runCheck(reporter, "F05-2", "Real `codex` CLI binary & ChatGPT subscription login check", "REAL", async () => {
      const verRes = spawnSync("codex", ["--version"], { encoding: "utf8" });
      const ver = `${verRes.stdout ?? ""}`.trim() || "codex";
      const loginRes = spawnSync("codex", ["login", "status"], {
        env: buildOfficialCodexEnv(),
        encoding: "utf8",
      });
      const combined = `${loginRes.stdout ?? ""}\n${loginRes.stderr ?? ""}`.trim();
      if (combined.includes("Operation not permitted")) {
        return {
          status: "SKIPPED",
          executor: ver,
          detail: "Binary verified, but `codex login status` skipped inside sandbox (~/.codex blocked).",
        };
      }
      assert(loginRes.status === 0 && combined.includes("Logged in"), `Unexpected login status (code=${loginRes.status}): ${combined}`);
      return { executor: ver, detail: combined.split("\n").filter((l) => l.includes("Logged in")).join("; ") };
    });

    // F05-3: Upstream diagnostic parser fixture
    await runCheck(reporter, "F05-3", "Upstream 429 / 502 / 404 log parser", "FIXTURE", async () => {
      assert(parseAgyLogLine("Run: attempt 1 failed (Error 502, Message: 【模型全池配额耗尽】)")?.kind === "quota_exhausted", "502 mismatch");
      assert(parseAgyLogLine("Run: attempt 1 failed (Error 429, Message: 【网关调度受限】)")?.kind === "rate_limited", "429 mismatch");
      assert(parseAgyLogLine("Error 404, Message: model not exist")?.kind === "model_not_found", "404 mismatch");
      return { detail: "All 3 upstream failure signatures matched." };
    });

    const summary = reporter.summarize();
    if (summary.fail > 0) {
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
