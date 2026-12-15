import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient, parseAgyLogLine } from "./acp-client.ts";
import {
  commitAndMergeToMain,
  createSampleRepo,
  createWorktree,
  getWorktreeChanges,
  listWorktrees,
  removeWorktree,
} from "./worktree.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = join(__dirname, "mock-acp-server.ts");

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function verifyWorktreeParallelAndConflict(baseRoot: string) {
  console.log("\n[1/4] Real Git Worktree: Parallel Edits + Diff + Clean Merge + Conflict Safety");
  const repoDir = join(baseRoot, "wt-repo");
  const wtRoot = join(baseRoot, "wt-worktrees");
  createSampleRepo(repoDir);

  // Part A: Parallel non-conflicting worktrees
  const wtA = createWorktree(repoDir, wtRoot, "task-math");
  const wtB = createWorktree(repoDir, wtRoot, "task-greet");

  const clientA = new AcpClient({ command: "node", args: [MOCK_SERVER] });
  const clientB = new AcpClient({ command: "node", args: [MOCK_SERVER] });
  clientA.start();
  clientB.start();

  try {
    await Promise.all([clientA.initialize(), clientB.initialize()]);
    const [sessA, sessB] = await Promise.all([
      clientA.newSession(wtA.path),
      clientB.newSession(wtB.path),
    ]);

    await Promise.all([
      clientA.prompt(sessA.sessionId, "WRITE_FILE: src/math.ts || export const add = (a: number, b: number) => a + b;"),
      clientB.prompt(sessB.sessionId, "WRITE_FILE: src/greet.ts || export const greet = (n: string) => `Hi ${n}`;"),
    ]);
  } finally {
    await Promise.all([clientA.stop(), clientB.stop()]);
  }

  const diffA = getWorktreeChanges(wtA.path);
  const diffB = getWorktreeChanges(wtB.path);
  assert(diffA.diff.includes("src/math.ts"), "Diff A should include newly created src/math.ts");
  assert(diffB.diff.includes("src/greet.ts"), "Diff B should include newly created src/greet.ts");

  const mergeA = commitAndMergeToMain(repoDir, wtA, "feat: add math");
  const mergeB = commitAndMergeToMain(repoDir, wtB, "feat: add greet");
  assert(mergeA.merged && mergeB.merged, "Both non-conflicting worktrees should merge cleanly");
  assert(existsSync(join(repoDir, "src/math.ts")), "main should contain src/math.ts");
  assert(existsSync(join(repoDir, "src/greet.ts")), "main should contain src/greet.ts");

  removeWorktree(repoDir, wtA);
  removeWorktree(repoDir, wtB);

  // Part B: Conflicting worktree must NOT corrupt main
  const wtC1 = createWorktree(repoDir, wtRoot, "task-conflict-1");
  const wtC2 = createWorktree(repoDir, wtRoot, "task-conflict-2");
  writeFileSync(join(wtC1.path, "src/index.ts"), 'export const APP_NAME = "branch-one";\n');
  writeFileSync(join(wtC2.path, "src/index.ts"), 'export const APP_NAME = "branch-two";\n');

  const m1 = commitAndMergeToMain(repoDir, wtC1, "feat: rename to branch-one");
  const m2 = commitAndMergeToMain(repoDir, wtC2, "feat: rename to branch-two");
  assert(m1.merged === true, "First conflicting branch merges cleanly");
  assert(m2.merged === false && Boolean(m2.conflict), "Second conflicting branch must abort safely");
  const mainContent = readFileSync(join(repoDir, "src/index.ts"), "utf8");
  assert(mainContent.includes("branch-one"), "Main repo must remain clean and uncorrupted after aborted merge");

  removeWorktree(repoDir, wtC1);
  removeWorktree(repoDir, wtC2);

  const remaining = listWorktrees(repoDir).split("\n").filter(Boolean);
  assert(remaining.length === 1, `Only main worktree should remain, got: ${remaining.length}`);
  console.log("  PASS: Parallel diff, clean merge, conflict abort safety, and zero leftover worktrees.");
}

async function verifyPermissionAndCancelFlow(baseRoot: string) {
  console.log("\n[2/4] ACP Protocol: Permission Gate (Deny & Allow) + Cooperative Cancel");
  const dir = join(baseRoot, "perm-dir");
  createSampleRepo(dir);

  let policy: "deny" | "allow" = "deny";
  let interceptedCount = 0;
  let cancelSent = false;
  let cancelLatency = -1;
  let cancelStartedAt = 0;

  let activeSession = "";
  const client = new AcpClient({
    command: "node",
    args: [MOCK_SERVER],
    onUpdate: (p) => {
      if (
        activeSession &&
        !cancelSent &&
        p.update?.sessionUpdate === "agent_message_chunk" &&
        String((p.update.content as any)?.text ?? "").includes("chunk-0")
      ) {
        cancelSent = true;
        cancelStartedAt = Date.now();
        client.cancel(activeSession);
      }
    },
    onPermissionRequest: async (params) => {
      interceptedCount++;
      const targetKind = policy === "deny" ? "reject_once" : "allow_once";
      const opt = params.options.find((o) => o.kind === targetKind);
      assert(opt, `Missing ${targetKind} option`);
      return { outcome: "selected", optionId: opt!.optionId };
    },
  });

  client.start();
  const pid = client.pid;
  try {
    await client.initialize();
    const sess = await client.newSession(dir);
    activeSession = sess.sessionId;

    // Deny
    policy = "deny";
    await client.prompt(activeSession, "NEED_PERMISSION: denied.txt");
    assert(!existsSync(join(dir, "denied.txt")), "Denied file must not be created");

    // Allow
    policy = "allow";
    await client.prompt(activeSession, "NEED_PERMISSION: allowed.txt");
    assert(existsSync(join(dir, "allowed.txt")), "Allowed file must be created");
    assert(interceptedCount === 2, `Expected 2 permission interceptions, got ${interceptedCount}`);

    // Cancel
    const cancelRes = await client.prompt(activeSession, "LONG_STREAM");
    cancelLatency = Date.now() - cancelStartedAt;
    assert(cancelRes.stopReason === "cancelled", `Expected stopReason=cancelled, got ${cancelRes.stopReason}`);
    await client.closeSession(activeSession);
  } finally {
    await client.stop();
  }

  assert(!isPidAlive(pid), "Mock ACP child process must exit cleanly");
  console.log(`  PASS: Deny/Allow gate verified (2/2), cooperative cancel in ${cancelLatency}ms, 0 zombies.`);
}

async function verifyRealAgyControlPlane(baseRoot: string) {
  console.log("\n[3/4] Real `agy acp --stdio` Control Plane: Handshake + Session + Config + Clean Shutdown");
  const dir = join(baseRoot, "agy-ctrl");
  createSampleRepo(dir);
  const logFile = join(baseRoot, "agy-ctrl.log");

  const client = new AcpClient({
    command: "agy",
    useOfficialSubscription: true,
    logFile,
  });

  client.start();
  const pid = client.pid;
  try {
    const init = await client.initialize();
    assert(init.protocolVersion === 1, "Expected protocolVersion 1");
    assert(init.agentInfo?.name === "Antigravity ACP Server", "Unexpected agentInfo.name");
    assert(init.agentCapabilities?.sessionCapabilities?.resume, "Expected resume capability");
    assert(init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append, "Expected systemPrompt.append capability");

    // Try authenticate + session/new (succeeds when outside sandbox / `~/.gemini/antigravity-cli` accessible)
    try {
      const auth = await client.authenticate("oauth-personal");
      const tierName = auth?._meta?.antigravity?.tier?.name ?? "oauth-personal";
      const sess = await client.newSession(dir);
      assert(typeof sess.sessionId === "string" && sess.sessionId.length > 0, "Expected sessionId");
      assert(Array.isArray(sess.models?.availableModels) && sess.models.availableModels.length > 0, "Expected models");
      assert(Array.isArray(sess.modes?.availableModes) && sess.modes.availableModes.length >= 3, "Expected modes");

      await client.setMode(sess.sessionId, "plan");
      await client.setModel(sess.sessionId, "gemini-4-neon-low");
      await client.closeSession(sess.sessionId);
      console.log(
        `  PASS: Real agy ${init.agentInfo.version} (${tierName}) + session/new (${sess.models.availableModels.length} models, ${sess.modes.availableModes.length} modes) + set_mode + set_model + close.`
      );
    } catch (err: any) {
      if (String(err?.message ?? "").includes("operation not permitted")) {
        console.log(
          `  PASS (handshake only in sandbox): Real agy ${init.agentInfo.version} initialize OK; session/new requires access to ~/.gemini/antigravity-cli.`
        );
      } else {
        throw err;
      }
    }
  } finally {
    await client.stop();
  }

  assert(!isPidAlive(pid), "Real agy acp process must exit cleanly without leaving zombies");
}

function verifyLogDiagnosticParser() {
  console.log("\n[4/4] Upstream Log Parser: Quota Exhausted / 429 Rate Limit / 404 Model Not Found");
  const d1 = parseAgyLogLine(
    "I1215 16:43:21 Run: attempt 1 failed (Error 502, Message: 【模型全池配额耗尽】[gemini-4-neon] ...)"
  );
  const d2 = parseAgyLogLine(
    "I1215 16:44:37 Run: attempt 1 failed (Error 429, Message: 【网关调度受限】 All accounts failed)"
  );
  const d3 = parseAgyLogLine(
    "E1215 16:43:24 Error 404, Message: model not exist, Status: NOT_FOUND"
  );
  assert(d1?.kind === "quota_exhausted", "Should detect quota_exhausted");
  assert(d2?.kind === "rate_limited", "Should detect rate_limited");
  assert(d3?.kind === "model_not_found", "Should detect model_not_found");
  console.log("  PASS: All 3 upstream failure signatures parsed accurately.");
}

async function main() {
  const baseRoot = join(tmpdir(), `personal-agent-verify-${Date.now()}`);
  try {
    await verifyWorktreeParallelAndConflict(baseRoot);
    await verifyPermissionAndCancelFlow(baseRoot);
    await verifyRealAgyControlPlane(baseRoot);
    verifyLogDiagnosticParser();
    console.log("\nALL 4 LOCAL PHASE 0 VERIFICATIONS PASSED!");
  } finally {
    rmSync(baseRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\nVERIFICATION FAILED:", err);
  process.exit(1);
});
