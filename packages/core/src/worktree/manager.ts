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

export interface GitRepoInspection {
  isGitRepo: boolean;
  defaultBranch: string | null;
}

export function inspectGitRepo(rootPath: string): GitRepoInspection {
  try {
    const inside = git(rootPath, ["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") return { isGitRepo: false, defaultBranch: null };
    let branch: string | null = null;
    try {
      branch = git(rootPath, ["symbolic-ref", "--short", "HEAD"]);
    } catch {
      branch = null;
    }
    return { isGitRepo: true, defaultBranch: branch };
  } catch {
    return { isGitRepo: false, defaultBranch: null };
  }
}

export interface WorktreeRef {
  taskId: string;
  targetBranch: string;
  baseCommit: string;
  worktreeBranch: string;
  worktreePath: string;
}

export interface CapturedSnapshot {
  targetBranch: string;
  baseCommit: string;
  worktreeHead: string;
  candidateTreeHash: string;
  fullDiff: string;
  changedFiles: string[];
}

export type MergeFailureReason =
  | "target_branch_changed"
  | "target_repo_dirty"
  | "candidate_changed_since_review"
  | "merge_conflict"
  | "apply_conflict"
  | "empty_diff";

export interface SafeMergeResult {
  merged: boolean;
  reason?: MergeFailureReason;
  detail?: string;
  mergedCommit?: string;
}

export interface SafeApplyResult {
  applied: boolean;
  reason?: MergeFailureReason;
  detail?: string;
  changedFiles?: string[];
}

export class WorktreeManager {
  private readonly worktreesRoot: string;

  constructor(worktreesRoot: string) {
    this.worktreesRoot = worktreesRoot;
    mkdirSync(this.worktreesRoot, { recursive: true });
  }

  getCurrentBranch(repoDir: string): string {
    return git(repoDir, ["symbolic-ref", "--short", "HEAD"]);
  }

  /**
   * F03: Locks the exact current target branch & baseline commit at task creation time.
   */
  createWorktree(repoDir: string, projectId: string, taskId: string, explicitTargetBranch?: string): WorktreeRef {
    const targetBranch = explicitTargetBranch ?? this.getCurrentBranch(repoDir);
    const baseCommit = git(repoDir, ["rev-parse", targetBranch]);
    const worktreeBranch = `agent/${taskId}`;
    const projectWtDir = join(this.worktreesRoot, projectId);
    mkdirSync(projectWtDir, { recursive: true });
    const worktreePath = join(projectWtDir, taskId);

    git(repoDir, ["worktree", "add", "-b", worktreeBranch, worktreePath, baseCommit]);
    return { taskId, targetBranch, baseCommit, worktreeBranch, worktreePath };
  }

  /**
   * F03: Captures complete candidate state (branch commits + staged + unstaged + untracked)
   * using a temporary GIT_INDEX_FILE so the real worktree index is never mutated prematurely.
   */
  captureCandidateSnapshot(wt: WorktreeRef): CapturedSnapshot {
    const worktreeHead = git(wt.worktreePath, ["rev-parse", "HEAD"]);
    const tempIndexPath = join(
      tmpdir(),
      `harness-idx-${wt.taskId}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );

    try {
      const realIndexPath = git(wt.worktreePath, ["rev-parse", "--git-path", "index"]);
      const resolvedRealIndex = realIndexPath.startsWith("/")
        ? realIndexPath
        : join(wt.worktreePath, realIndexPath);
      if (existsSync(resolvedRealIndex)) {
        copyFileSync(resolvedRealIndex, tempIndexPath);
      }

      const tempEnv = { ...process.env, GIT_INDEX_FILE: tempIndexPath };
      git(wt.worktreePath, ["add", "-A"], tempEnv);
      const candidateTreeHash = git(wt.worktreePath, ["write-tree"], tempEnv);

      const fullDiff = git(wt.worktreePath, ["diff", "--binary", wt.baseCommit, candidateTreeHash]);
      const nameOnly = git(wt.worktreePath, ["diff", "--name-only", wt.baseCommit, candidateTreeHash]);
      const changedFiles = nameOnly ? nameOnly.split("\n").filter(Boolean) : [];

      return {
        targetBranch: wt.targetBranch,
        baseCommit: wt.baseCommit,
        worktreeHead,
        candidateTreeHash,
        fullDiff,
        changedFiles,
      };
    } finally {
      rmSync(tempIndexPath, { force: true });
    }
  }

  /**
   * Codex-style Apply: verifies snapshot invariants and applies the exact reviewed diff
   * directly to the local working tree WITHOUT creating a git commit.
   * Runs `git apply --check` first so conflicting local files are never mutated.
   */
  applyReviewedSnapshot(
    repoDir: string,
    wt: WorktreeRef,
    expectedCandidateTreeHash: string
  ): SafeApplyResult {
    const currentBranch = this.getCurrentBranch(repoDir);
    if (currentBranch !== wt.targetBranch) {
      return {
        applied: false,
        reason: "target_branch_changed",
        detail: `Target repo branch changed from '${wt.targetBranch}' to '${currentBranch}'.`,
      };
    }

    const live = this.captureCandidateSnapshot(wt);
    if (live.candidateTreeHash !== expectedCandidateTreeHash) {
      return {
        applied: false,
        reason: "candidate_changed_since_review",
        detail: `Worktree candidate changed since preview (reviewed=${expectedCandidateTreeHash}, live=${live.candidateTreeHash}).`,
      };
    }

    if (!live.fullDiff.trim()) {
      return {
        applied: false,
        reason: "empty_diff",
        detail: "No file changes to apply.",
      };
    }

    const patchFile = join(
      tmpdir(),
      `harness-apply-${wt.taskId}-${Date.now()}-${Math.random().toString(16).slice(2)}.patch`
    );
    try {
      writeFileSync(patchFile, `${live.fullDiff}\n`, "utf8");
      try {
        git(repoDir, ["apply", "--check", "--whitespace=nowarn", patchFile]);
      } catch (err: any) {
        return {
          applied: false,
          reason: "apply_conflict",
          detail: err?.stderr?.toString() || String(err),
        };
      }

      git(repoDir, ["apply", "--whitespace=nowarn", patchFile]);
      return {
        applied: true,
        changedFiles: live.changedFiles,
      };
    } finally {
      rmSync(patchFile, { force: true });
    }
  }

  /**
   * F03: Verifies all 3 invariants before merging; aborts cleanly on conflict and preserves both sides.
   */
  mergeReviewedSnapshot(
    repoDir: string,
    wt: WorktreeRef,
    expectedCandidateTreeHash: string,
    commitMessage: string
  ): SafeMergeResult {
    const currentBranch = this.getCurrentBranch(repoDir);
    if (currentBranch !== wt.targetBranch) {
      return {
        merged: false,
        reason: "target_branch_changed",
        detail: `Target repo branch changed from '${wt.targetBranch}' to '${currentBranch}'.`,
      };
    }

    const repoStatus = git(repoDir, ["status", "--porcelain"]);
    if (repoStatus) {
      return {
        merged: false,
        reason: "target_repo_dirty",
        detail: `Target repo has uncommitted changes:\n${repoStatus}`,
      };
    }

    const live = this.captureCandidateSnapshot(wt);
    if (live.candidateTreeHash !== expectedCandidateTreeHash) {
      return {
        merged: false,
        reason: "candidate_changed_since_review",
        detail: `Worktree candidate changed since preview (reviewed=${expectedCandidateTreeHash}, live=${live.candidateTreeHash}).`,
      };
    }

    const wtStatus = git(wt.worktreePath, ["status", "--porcelain"]);
    if (wtStatus) {
      git(wt.worktreePath, ["add", "-A"]);
      git(wt.worktreePath, ["commit", "-m", commitMessage]);
    }

    try {
      git(repoDir, ["merge", "--no-ff", wt.worktreeBranch, "-m", `merge: ${wt.taskId}`]);
      const mergedCommit = git(repoDir, ["rev-parse", "HEAD"]);
      return { merged: true, mergedCommit };
    } catch (err: any) {
      try {
        git(repoDir, ["merge", "--abort"]);
      } catch {
        // ignore abort errors
      }
      return {
        merged: false,
        reason: "merge_conflict",
        detail: err?.stderr?.toString() || String(err),
      };
    }
  }

  /**
   * F03: Refuses deleting a dirty worktree unless explicitly discarded (`forceDiscard: true`).
   */
  removeWorktree(repoDir: string, wt: Pick<WorktreeRef, "taskId" | "worktreePath" | "worktreeBranch">, opts: { forceDiscard?: boolean } = {}): void {
    if (!opts.forceDiscard && existsSync(wt.worktreePath)) {
      const status = git(wt.worktreePath, ["status", "--porcelain"]);
      if (status) {
        throw new Error(
          `Refusing to remove worktree '${wt.taskId}' with uncommitted changes without forceDiscard=true`
        );
      }
    }
    if (existsSync(wt.worktreePath)) {
      git(repoDir, ["worktree", "remove", "--force", wt.worktreePath]);
    }
    try {
      git(repoDir, ["branch", "-D", wt.worktreeBranch]);
    } catch {
      // already removed
    }
  }
}
