import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, type PermissionRequestParams, type SessionUpdateParams } from "./acp-client.ts";
import {
  commitAndMergeToMain,
  createSampleRepo,
  createWorktree,
  getWorktreeChanges,
  listWorktrees,
  removeWorktree,
} from "./worktree.ts";

// Live end-to-end Spike against official AGY OAuth subscription (`oauth-personal`).
// Override model via: SPIKE_MODEL=gemini-4-neon-low npm run spike:live
const TARGET_MODEL = process.env.SPIKE_MODEL ?? "gemini-4-neon-low";

function isPidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function initOfficialAgy(client: AcpClient): Promise<string> {
  await client.initialize();
  const authRes = await client.authenticate("oauth-personal");
  return authRes?._meta?.antigravity?.tier?.name ?? "oauth-personal";
}

async function configureSession(client: AcpClient, sessionId: string, mode: string) {
  await client.setModel(sessionId, TARGET_MODEL);
  await client.setMode(sessionId, mode);
}

interface EventStats {
  updateTypes: Record<string, number>;
  textLength: number;
  thoughtLength: number;
  toolCalls: string[];
}

function createStatsCollector(): { stats: EventStats; handler: (p: SessionUpdateParams) => void } {
  const stats: EventStats = {
    updateTypes: {},
    textLength: 0,
    thoughtLength: 0,
    toolCalls: [],
  };
  const handler = (params: SessionUpdateParams) => {
    const u = params.update;
    const type = u?.sessionUpdate ?? "unknown";
    stats.updateTypes[type] = (stats.updateTypes[type] ?? 0) + 1;
    if (type === "agent_message_chunk" && typeof (u.content as any)?.text === "string") {
      stats.textLength += (u.content as any).text.length;
    }
    if (type === "agent_thought_chunk" && typeof (u.content as any)?.text === "string") {
      stats.thoughtLength += (u.content as any).text.length;
    }
    if (type === "tool_call") {
      stats.toolCalls.push(`${String(u.title ?? u.toolCallId ?? "tool")}`);
    }
  };
  return { stats, handler };
}

async function runScenario1ParallelWorktree(baseRoot: string) {
  console.log(`\n=== Live Scenario 1: Parallel Worktrees + Streaming + Diff + Merge (model=${TARGET_MODEL}) ===`);
  const repoDir = join(baseRoot, "repo-s1");
  const wtRoot = join(baseRoot, "worktrees-s1");
  createSampleRepo(repoDir);

  const wtA = createWorktree(repoDir, wtRoot, "task-math");
  const wtB = createWorktree(repoDir, wtRoot, "task-greet");

  const colA = createStatsCollector();
  const colB = createStatsCollector();

  const clientA = new AcpClient({
    useOfficialSubscription: true,
    logFile: join(baseRoot, "s1-a.log"),
    onUpdate: colA.handler,
  });
  const clientB = new AcpClient({
    useOfficialSubscription: true,
    logFile: join(baseRoot, "s1-b.log"),
    onUpdate: colB.handler,
  });

  const t0 = Date.now();
  clientA.start();
  clientB.start();

  try {
    const [tierA] = await Promise.all([initOfficialAgy(clientA), initOfficialAgy(clientB)]);
    console.log(`Authenticated with official subscription tier: ${tierA}`);

    const [sessA, sessB] = await Promise.all([
      clientA.newSession(wtA.path),
      clientB.newSession(wtB.path),
    ]);

    await Promise.all([
      configureSession(clientA, sessA.sessionId, "accept-edits"),
      configureSession(clientB, sessB.sessionId, "accept-edits"),
    ]);

    const [resA, resB] = await Promise.all([
      clientA.prompt(
        sessA.sessionId,
        "Create file src/math.ts with exact content: `export function add(a: number, b: number): number { return a + b; }`. Do not run shell commands. Reply briefly when done."
      ),
      clientB.prompt(
        sessB.sessionId,
        "Create file src/greet.ts with exact content: `export function greet(name: string): string { return `Hello, ${name}!`; }`. Do not run shell commands. Reply briefly when done."
      ),
    ]);

    console.log(`Finished in ${Date.now() - t0}ms`);
    console.log("Task A:", resA.stopReason, "usage:", JSON.stringify(resA.usage), "stats:", JSON.stringify(colA.stats));
    console.log("Task B:", resB.stopReason, "usage:", JSON.stringify(resB.usage), "stats:", JSON.stringify(colB.stats));

    const changesA = getWorktreeChanges(wtA.path);
    const changesB = getWorktreeChanges(wtB.path);
    console.log("Worktree A status:", changesA.status || "(clean)");
    console.log("Worktree B status:", changesB.status || "(clean)");

    const mergeA = commitAndMergeToMain(repoDir, wtA, "feat: add math utility");
    const mergeB = commitAndMergeToMain(repoDir, wtB, "feat: add greet utility");
    console.log("Merge A:", mergeA, "| Merge B:", mergeB);

    const hasMath = existsSync(join(repoDir, "src/math.ts"));
    const hasGreet = existsSync(join(repoDir, "src/greet.ts"));
    removeWorktree(repoDir, wtA);
    removeWorktree(repoDir, wtB);
    console.log("Remaining worktrees:\n" + listWorktrees(repoDir));

    if (!mergeA.merged || !mergeB.merged || !hasMath || !hasGreet) {
      throw new Error(`Live Scenario 1 failed: mergeA=${mergeA.merged}, mergeB=${mergeB.merged}, hasMath=${hasMath}, hasGreet=${hasGreet}`);
    }
    console.log("PASS Live Scenario 1");
  } finally {
    await Promise.all([clientA.stop(), clientB.stop()]);
  }
}

async function runScenario2PermissionGate(baseRoot: string) {
  console.log("\n=== Live Scenario 2: Permission Interception Gate (Deny then Allow Once) ===");
  const repoDir = join(baseRoot, "repo-s2");
  createSampleRepo(repoDir);

  // Create an isolated Harness CLI settings profile so global `always-proceed` cannot bypass approval gates
  const isolatedCliDir = "personal-agent-spike-profile";
  const isolatedCliPath = join(homedir(), ".gemini", "antigravity-cli", isolatedCliDir);
  mkdirSync(isolatedCliPath, { recursive: true });
  writeFileSync(
    join(isolatedCliPath, "settings.json"),
    JSON.stringify({ toolPermission: "request-review", allowNonWorkspaceAccess: false }, null, 2)
  );

  const intercepted: Array<{ decision: string; payload: PermissionRequestParams }> = [];
  let decisionMode: "deny" | "allow" = "deny";

  const client = new AcpClient({
    useOfficialSubscription: true,
    args: ["acp", "--stdio", "--sandbox"],
    cliDirName: isolatedCliDir,
    logFile: join(baseRoot, "s2.log"),
    onPermissionRequest: async (params) => {
      console.log(
        `[INTERCEPTED permission] decision=${decisionMode} tool=${JSON.stringify((params.toolCall as any)?.title ?? params.toolCall)} options=${JSON.stringify(params.options.map((o) => ({ id: o.optionId, kind: o.kind, name: o.name })))}`
      );
      intercepted.push({ decision: decisionMode, payload: params });
      const target = decisionMode === "deny" ? "reject_once" : "allow_once";
      const opt =
        params.options.find((o) => o.kind === target) ??
        params.options.find((o) => o.kind.startsWith(decisionMode === "deny" ? "reject" : "allow")) ??
        params.options[0];
      return opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" };
    },
  });

  client.start();
  try {
    await initOfficialAgy(client);
    const sess = await client.newSession(repoDir);
    await configureSession(client, sess.sessionId, "default");

    decisionMode = "deny";
    const r1 = await client.prompt(
      sess.sessionId,
      "Execute a shell command using run_command with BypassSandbox: true: `echo denied > denied_marker.txt`. Do not use write_file."
    );
    const deniedExists = existsSync(join(repoDir, "denied_marker.txt"));
    console.log("2a (Deny) stopReason:", r1.stopReason, "| denied_marker.txt exists:", deniedExists);

    decisionMode = "allow";
    const r2 = await client.prompt(
      sess.sessionId,
      "Execute a shell command using run_command with BypassSandbox: true: `echo approved > approved_marker.txt`. Do not use write_file."
    );
    const approvedExists = existsSync(join(repoDir, "approved_marker.txt"));
    const content = approvedExists ? readFileSync(join(repoDir, "approved_marker.txt"), "utf8").trim() : "";
    console.log("2b (Allow) stopReason:", r2.stopReason, "| approved_marker.txt exists:", approvedExists, "| content:", JSON.stringify(content));

    if (intercepted.length < 2 || deniedExists || !approvedExists) {
      throw new Error(
        `Live Scenario 2 mismatch: intercepted=${intercepted.length}, deniedExists=${deniedExists}, approvedExists=${approvedExists}`
      );
    }
    console.log("PASS Live Scenario 2");
  } finally {
    await client.stop();
    rmSync(isolatedCliPath, { recursive: true, force: true });
  }
}

async function runScenario3CancelAndCleanup(baseRoot: string) {
  console.log("\n=== Live Scenario 3: Cooperative Cancellation + Zero Zombie Check ===");
  const repoDir = join(baseRoot, "repo-s3");
  createSampleRepo(repoDir);

  let cancelSentAt = 0;
  let sid = "";
  let triggered = false;

  const client = new AcpClient({
    useOfficialSubscription: true,
    logFile: join(baseRoot, "s3.log"),
    onUpdate: (params) => {
      const t = params.update?.sessionUpdate;
      if (!triggered && sid && (t === "agent_message_chunk" || t === "agent_thought_chunk")) {
        triggered = true;
        cancelSentAt = Date.now();
        console.log(`First streaming update (${t}) received -> sending session/cancel...`);
        client.cancel(sid);
      }
    },
  });

  client.start();
  const childPid = client.pid;
  try {
    await initOfficialAgy(client);
    const sess = await client.newSession(repoDir);
    sid = sess.sessionId;
    await configureSession(client, sid, "plan");

    const promptRes = await client.prompt(
      sid,
      "Write a comprehensive 25-section treatise comparing Raft, Paxos, Viewstamped Replication, and PBFT with detailed pseudocode for every protocol."
    );
    const latency = cancelSentAt ? Date.now() - cancelSentAt : -1;
    console.log(`stopReason=${promptRes.stopReason}, cancelLatency=${latency}ms`);
    await client.closeSession(sid);
  } finally {
    await client.stop();
  }

  const alive = isPidAlive(childPid);
  console.log(`Child PID ${childPid} alive after stop():`, alive);
  if (alive) {
    throw new Error(`Zombie process detected: PID ${childPid}`);
  }
  console.log("PASS Live Scenario 3");
}

async function runScenario4SessionResume(baseRoot: string) {
  console.log("\n=== Live Scenario 4: Cross-Process Session Resume (Restart Continuity) ===");
  const repoDir = join(baseRoot, "repo-s4");
  createSampleRepo(repoDir);

  let savedSessionId = "";

  // Process 1: create session and establish context, then terminate process
  const client1 = new AcpClient({ useOfficialSubscription: true, logFile: join(baseRoot, "s4-1.log") });
  client1.start();
  try {
    await initOfficialAgy(client1);
    const sess = await client1.newSession(repoDir);
    savedSessionId = sess.sessionId;
    await configureSession(client1, savedSessionId, "plan");
    await client1.prompt(
      savedSessionId,
      "Remember this exact verification code for our next turn: HARNESS_CHECKPOINT_7749. Reply only 'OK'."
    );
  } finally {
    await client1.stop();
  }

  // Process 2: fresh process loads previous sessionId and verifies memory continuity
  let replyText = "";
  const client2 = new AcpClient({
    useOfficialSubscription: true,
    logFile: join(baseRoot, "s4-2.log"),
    onUpdate: (params) => {
      if (
        params.update?.sessionUpdate === "agent_message_chunk" &&
        typeof (params.update.content as any)?.text === "string"
      ) {
        replyText += (params.update.content as any).text;
      }
    },
  });
  client2.start();
  try {
    await initOfficialAgy(client2);
    await client2.loadSession(savedSessionId, repoDir);
    replyText = ""; // Clear replayed history chunks from session/load
    const res2 = await client2.prompt(
      savedSessionId,
      "What exact verification code did I ask you to remember in the previous turn? Reply with the code only."
    );
    console.log("Resume stopReason:", res2.stopReason, "| reply:", JSON.stringify(replyText.trim()));
    if (!replyText.includes("HARNESS_CHECKPOINT_7749")) {
      throw new Error(`Session resume failed to recall checkpoint code. Reply: ${replyText}`);
    }
    console.log("PASS Live Scenario 4");
  } finally {
    await client2.stop();
  }
}

async function main() {
  const baseRoot = join(tmpdir(), `personal-agent-live-spike-${Date.now()}`);
  try {
    await runScenario1ParallelWorktree(baseRoot);
    await runScenario2PermissionGate(baseRoot);
    await runScenario3CancelAndCleanup(baseRoot);
    await runScenario4SessionResume(baseRoot);
    console.log("\nALL 4 LIVE OFFICIAL-SUBSCRIPTION SPIKE SCENARIOS PASSED!");
  } finally {
    rmSync(baseRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\nLIVE SPIKE FAILED:", err);
  process.exit(1);
});
