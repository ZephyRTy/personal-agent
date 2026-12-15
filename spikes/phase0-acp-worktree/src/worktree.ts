import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: env ?? process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export interface WorktreeInfo {
  taskId: string;
  branch: string;
  path: string;
  /** F03 Fix: Record exact target branch & baseline commit at task creation time (never hardcode main). */
  targetBranch: string;
  baseCommit: string;
}

export interface CandidateSnapshot {
  taskId: string;
  targetBranch: string;
  baseCommit: string;
  worktreeHead: string;
  /** Cryptographic Git tree SHA representing the FULL candidate state (task commits + staged + unstaged + untracked). */
  candidateTreeHash: string;
  /** Complete unified diff from `baseCommit` to `candidateTreeHash`. */
  fullDiff: string;
  changedFiles: string[];
  capturedAt: string;
}

export type MergeFailureReason =
  | "target_branch_changed"
  | "target_repo_dirty"
  | "candidate_changed_since_review"
  | "merge_conflict";

export interface MergeResult {
  merged: boolean;
  reason?: MergeFailureReason;
  detail?: string;
  mergedCommit?: string;
}

export function createSampleRepo(repoDir: string, initialBranch = "main"): void {
  rmSync(repoDir, { recursive: true, force: true });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "test"), { recursive: true });

  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name: "spike-sample-repo", version: "1.0.0", type: "module" }, null, 2) + "\n"
  );
  writeFileSync(join(repoDir, "src/index.ts"), `export const APP_NAME = "spike-sample";\n`);
  writeFileSync(
    join(repoDir, "README.md"),
    `# Spike Sample Repo\n\nUsed for Phase 0 Git Worktree + ACP verification.\n`
  );

  git(repoDir, ["init", "-b", initialBranch]);
  git(repoDir, ["config", "user.name", "Spike Bot"]);
  git(repoDir, ["config", "user.email", "spike@local"]);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "chore: initial sample repo"]);
}

export function getCurrentBranch(repoDir: string): string {
  return git(repoDir, ["symbolic-ref", "--short", "HEAD"]);
}

/**
 * F03 Fix: Captures current branch (or explicit targetBranch) and exact baseCommit.
 */
export function createWorktree(
  repoDir: string,
  worktreesRoot: string,
  taskId: string,
  explicitTargetBranch?: string
): WorktreeInfo {
  mkdirSync(worktreesRoot, { recursive: true });
  const targetBranch = explicitTargetBranch ?? getCurrentBranch(repoDir);
  const baseCommit = git(repoDir, ["rev-parse", targetBranch]);
  const branch = `agent/${taskId}`;
  const wtPath = join(worktreesRoot, taskId);
  git(repoDir, ["worktree", "add", "-b", branch, wtPath, baseCommit]);
  return { taskId, branch, path: wtPath, targetBranch, baseCommit };
}

/**
 * F03 Fix: Captures an immutable candidate snapshot covering:
 * - commits already made on `wt.branch`
 * - staged changes
 * - unstaged working-tree edits
 * - newly created untracked files
 * without mutating the worktree's real Git index or creating premature commits.
 */
export function captureCandidateSnapshot(wt: WorktreeInfo): CandidateSnapshot {
  const worktreeHead = git(wt.path, ["rev-parse", "HEAD"]);
  const tempIndexPath = join(tmpdir(), `wt-idx-${wt.taskId}-${Date.now()}-${Math.random().toString(16).slice(2)}`);

  try {
    const realIndexPath = git(wt.path, ["rev-parse", "--git-path", "index"]);
    const resolvedRealIndex = realIndexPath.startsWith("/") ? realIndexPath : join(wt.path, realIndexPath);
    if (existsSync(resolvedRealIndex)) {
      copyFileSync(resolvedRealIndex, tempIndexPath);
    }

    const tempEnv = { ...process.env, GIT_INDEX_FILE: tempIndexPath };
    git(wt.path, ["add", "-A"], tempEnv);
    const candidateTreeHash = git(wt.path, ["write-tree"], tempEnv);

    const fullDiff = git(wt.path, ["diff", wt.baseCommit, candidateTreeHash]);
    const nameOnly = git(wt.path, ["diff", "--name-only", wt.baseCommit, candidateTreeHash]);
    const changedFiles = nameOnly ? nameOnly.split("\n").filter(Boolean) : [];

    return {
      taskId: wt.taskId,
      targetBranch: wt.targetBranch,
      baseCommit: wt.baseCommit,
      worktreeHead,
      candidateTreeHash,
      fullDiff,
      changedFiles,
      capturedAt: new Date().toISOString(),
    };
  } finally {
    rmSync(tempIndexPath, { force: true });
  }
}

/**
 * F03 Fix: Merges ONLY if target branch, cleanliness, and candidateTreeHash all still match
 * the exact reviewed snapshot. Never deletes the worktree on failure.
 */
export function mergeReviewedSnapshot(
  repoDir: string,
  wt: WorktreeInfo,
  reviewedSnapshot: CandidateSnapshot,
  commitMsg: string
): MergeResult {
  // 1. Verify target repo is still on the recorded target branch
  const currentTargetBranch = getCurrentBranch(repoDir);
  if (currentTargetBranch !== wt.targetBranch) {
    return {
      merged: false,
      reason: "target_branch_changed",
      detail: `Expected target branch '${wt.targetBranch}', but repo is currently on '${currentTargetBranch}'.`,
    };
  }

  // 2. Verify target repo working tree is clean (do not stomp user edits)
  const targetStatus = git(repoDir, ["status", "--porcelain"]);
  if (targetStatus) {
    return {
      merged: false,
      reason: "target_repo_dirty",
      detail: `Target repo has uncommitted changes:\n${targetStatus}`,
    };
  }

  // 3. Re-capture live candidate tree hash and verify it matches reviewed snapshot (prevent TOCTOU)
  const liveSnapshot = captureCandidateSnapshot(wt);
  if (liveSnapshot.candidateTreeHash !== reviewedSnapshot.candidateTreeHash) {
    return {
      merged: false,
      reason: "candidate_changed_since_review",
      detail: `Worktree content changed after preview (reviewed=${reviewedSnapshot.candidateTreeHash}, live=${liveSnapshot.candidateTreeHash}). Refresh diff before merging.`,
    };
  }

  // 4. Commit any uncommitted worktree changes onto the task branch
  const wtStatus = git(wt.path, ["status", "--porcelain"]);
  if (wtStatus) {
    git(wt.path, ["add", "-A"]);
    git(wt.path, ["commit", "-m", commitMsg]);
  }

  // 5. Merge into target branch; on conflict, abort cleanly and preserve both sides
  try {
    git(repoDir, ["merge", "--no-ff", wt.branch, "-m", `merge: ${wt.taskId}`]);
    const mergedCommit = git(repoDir, ["rev-parse", "HEAD"]);
    return { merged: true, mergedCommit };
  } catch (err: any) {
    try {
      git(repoDir, ["merge", "--abort"]);
    } catch {
      // ignore abort error
    }
    return {
      merged: false,
      reason: "merge_conflict",
      detail: err?.stderr?.toString() || String(err),
    };
  }
}

/**
 * F03 Fix: Only call after merge success (verified clean) OR explicit user discard (`forceDiscard: true`).
 */
export function removeWorktree(
  repoDir: string,
  wt: WorktreeInfo,
  opts: { forceDiscard?: boolean } = {}
): void {
  if (!opts.forceDiscard && existsSync(wt.path)) {
    const wtStatus = git(wt.path, ["status", "--porcelain"]);
    if (wtStatus) {
      throw new Error(
        `Refusing to remove worktree '${wt.taskId}' with uncommitted changes without forceDiscard=true`
      );
    }
  }
  if (existsSync(wt.path)) {
    git(repoDir, ["worktree", "remove", "--force", wt.path]);
  }
  try {
    git(repoDir, ["branch", "-D", wt.branch]);
  } catch {
    // already deleted
  }
}

export function listWorktrees(repoDir: string): string {
  return git(repoDir, ["worktree", "list"]);
}
