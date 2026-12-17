import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Metadata-only git helper (trims surrounding whitespace). Never use for raw diffs or file blobs. */
function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: env ?? process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Raw byte-exact git helper (M1-03: preserves trailing spaces, blank lines, missing EOF newline, binary). */
function gitRaw(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Buffer {
  return execFileSync("git", args, {
    cwd,
    env: env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  });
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
  indexTreeHash: string;
  fullDiff: string;
  fullDiffBytes: Buffer;
  changedFiles: string[];
}

export interface UndeliveredWorkCheck {
  hasUncommitted: boolean;
  unmergedCommitCount: number;
  hasCandidateDiff: boolean;
  changedFiles: string[];
  hasAny: boolean;
}

export type MergeFailureReason =
  | "target_branch_changed"
  | "worktree_branch_changed"
  | "target_repo_dirty"
  | "candidate_changed_since_review"
  | "staged_content_conflict"
  | "merge_conflict"
  | "apply_conflict"
  | "apply_verification_mismatch"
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

/** Parses NUL-delimited `git status --porcelain -z` paths without octal-escaping UTF-8 filenames. */
function parsePorcelainZPaths(rawBuf: Buffer): Set<string> {
  const out = new Set<string>();
  const tokens = rawBuf.toString("utf8").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path1 = entry.slice(3);
    if (path1) out.add(path1);
    // In `-z` format, renames/copies (`R` or `C`) emit a second NUL-delimited original path token
    if ((status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") && i + 1 < tokens.length) {
      const path2 = tokens[++i];
      if (path2) out.add(path2);
    }
  }
  return out;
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

  getCurrentBranchOrNull(repoDir: string): string | null {
    try {
      return git(repoDir, ["symbolic-ref", "--short", "HEAD"]);
    } catch {
      return null;
    }
  }

  /**
   * F03: Locks the exact current target branch & baseline commit at task creation time.
   */
  createWorktree(repoDir: string, projectId: string, taskId: string, explicitTargetBranch?: string, initialCommit?:string): WorktreeRef {
    const targetBranch = explicitTargetBranch ?? this.getCurrentBranch(repoDir);
    const baseCommit = initialCommit ?? git(repoDir, ["rev-parse", targetBranch]);
    const worktreeBranch = `agent/${taskId}`;
    const projectWtDir = join(this.worktreesRoot, projectId);
    mkdirSync(projectWtDir, { recursive: true });
    const worktreePath = join(projectWtDir, taskId);

    git(repoDir, ["worktree", "add", "-b", worktreeBranch, worktreePath, baseCommit]);
    return { taskId, targetBranch, baseCommit, worktreeBranch, worktreePath };
  }

  /**
   * F03 + M1-03: Captures complete candidate state (branch commits + staged + unstaged + untracked)
   * using a temporary GIT_INDEX_FILE and raw untrimmed binary diff bytes.
   */
  captureCandidateSnapshot(wt: WorktreeRef, indexEnv?: NodeJS.ProcessEnv): CapturedSnapshot {
    const worktreeHead = git(wt.worktreePath, ["rev-parse", "HEAD"]);
    const indexTreeHash = git(wt.worktreePath, ["write-tree"], indexEnv);
    const tempIndexPath = join(
      tmpdir(),
      `harness-idx-${wt.taskId}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    );

    try {
      const tempEnv = { ...process.env, GIT_INDEX_FILE: tempIndexPath };
      // Seed from staged objects (including forced additions), never cached file stats.
      // read-tree forces add to hash even same-second, equal-length disk edits.
      git(wt.worktreePath, ["read-tree", indexTreeHash], tempEnv);
      git(wt.worktreePath, ["add", "-A"], tempEnv);
      const candidateTreeHash = git(wt.worktreePath, ["write-tree"], tempEnv);

      // M1-03 + UTF-8 filenames: Use gitRaw + `-z` so trailing spaces & non-ASCII paths are never mangled
      const fullDiffBytes = gitRaw(wt.worktreePath, ["diff", "--binary", wt.baseCommit, candidateTreeHash]);
      const fullDiff = fullDiffBytes.toString("utf8");
      const nameOnlyRaw = gitRaw(wt.worktreePath, ["diff", "--name-only", "-z", wt.baseCommit, candidateTreeHash]);
      const changedFiles = nameOnlyRaw
        .toString("utf8")
        .split("\0")
        .filter(Boolean);

      return {
        targetBranch: wt.targetBranch,
        baseCommit: wt.baseCommit,
        worktreeHead,
        indexTreeHash,
        candidateTreeHash,
        fullDiff,
        fullDiffBytes,
        changedFiles,
      };
    } finally {
      rmSync(tempIndexPath, { force: true });
    }
  }

  /**
   * M1-01: Inspects whether a task worktree still holds ANY undelivered work
   * (uncommitted files, unmerged commits on the task branch, or tree diff vs base).
   */
  inspectUndeliveredWork(repoDir: string, wt: WorktreeRef): UndeliveredWorkCheck {
    let hasUncommitted = false;
    let hasCandidateDiff = false;
    let unmergedCommitCount = 0;
    let changedFiles: string[] = [];

    if (existsSync(wt.worktreePath)) {
      const status = git(wt.worktreePath, ["status", "--porcelain"]);
      hasUncommitted = Boolean(status);
      try {
        const snap = this.captureCandidateSnapshot(wt);
        changedFiles = snap.changedFiles;
        hasCandidateDiff = snap.changedFiles.length > 0;
      } catch {
        // Conservative fail-closed: if we cannot inspect, assume undelivered work exists
        hasCandidateDiff = true;
      }
    }

    try {
      const countStr = git(repoDir, ["rev-list", "--count", `${wt.targetBranch}..${wt.worktreeBranch}`]);
      unmergedCommitCount = Number(countStr) || 0;
    } catch {
      try {
        const countStr = git(repoDir, ["rev-list", "--count", `${wt.baseCommit}..${wt.worktreeBranch}`]);
        unmergedCommitCount = Number(countStr) || 0;
      } catch {
        unmergedCommitCount = 0;
      }
    }

    return {
      hasUncommitted,
      unmergedCommitCount,
      hasCandidateDiff,
      changedFiles,
      hasAny: hasUncommitted || unmergedCommitCount > 0 || hasCandidateDiff,
    };
  }

  /**
   * M1-02 Shared Pre-Delivery Guard used by BOTH `applyReviewedSnapshot` and `mergeReviewedSnapshot`:
   * Locks target branch, task worktree branch (non-detached), reviewed worktreeHead, and candidateTreeHash.
   */
  private verifyDeliveryPreconditions(
    repoDir: string,
    wt: WorktreeRef,
    expectedCandidateTreeHash: string,
    expectedWorktreeHead: string | undefined,
    opts: { requireCleanTargetRepo: boolean; expectedIndexTreeHash: string | null }
  ): { ok: true; live: CapturedSnapshot } | { ok: false; reason: MergeFailureReason; detail: string } {
    const currentBranch = this.getCurrentBranchOrNull(repoDir);
    if (currentBranch !== wt.targetBranch) {
      return {
        ok: false,
        reason: "target_branch_changed",
        detail: `Target repo branch changed from '${wt.targetBranch}' to '${currentBranch ?? "DETACHED"}'.`,
      };
    }

    const wtCurrentBranch = this.getCurrentBranchOrNull(wt.worktreePath);
    if (wtCurrentBranch !== wt.worktreeBranch) {
      return {
        ok: false,
        reason: "worktree_branch_changed",
        detail: `Task worktree branch changed from '${wt.worktreeBranch}' to '${wtCurrentBranch ?? "DETACHED"}'.`,
      };
    }

    if (opts.requireCleanTargetRepo) {
      const repoStatus = git(repoDir, ["status", "--porcelain"]);
      if (repoStatus) {
        return {
          ok: false,
          reason: "target_repo_dirty",
          detail: `Target repo has uncommitted changes:\n${repoStatus}`,
        };
      }
    }

    const live = this.captureCandidateSnapshot(wt);
    if (expectedWorktreeHead && live.worktreeHead !== expectedWorktreeHead) {
      return {
        ok: false,
        reason: "candidate_changed_since_review",
        detail: `Worktree HEAD changed since preview (reviewed=${expectedWorktreeHead}, live=${live.worktreeHead}).`,
      };
    }
    if (live.indexTreeHash !== opts.expectedIndexTreeHash) {
      return {
        ok: false,
        reason: "candidate_changed_since_review",
        detail: "The reviewed Git index is missing or outdated. Review the current snapshot.",
      };
    }
    if (live.candidateTreeHash !== expectedCandidateTreeHash) {
      return {
        ok: false,
        reason: "candidate_changed_since_review",
        detail: `Worktree candidate changed since preview (reviewed=${expectedCandidateTreeHash}, live=${live.candidateTreeHash}).`,
      };
    }

    // A fresh preview alone cannot protect a partially staged file: its disk
    // version would replace the staged version even if neither has since changed.
    if (live.indexTreeHash !== live.candidateTreeHash) {
      const paths = (from: string, to: string) =>
        gitRaw(wt.worktreePath, ["diff", "--name-only", "--no-renames", "-z", from, to])
          .toString("utf8").split("\0").filter(Boolean);
      const staged = new Set(paths(live.worktreeHead, live.indexTreeHash));
      if (paths(live.indexTreeHash, live.candidateTreeHash).some(path => staged.has(path))) {
        return {
          ok: false,
          reason: "staged_content_conflict",
          detail: "Staged and disk versions differ on the same path. Preserve both versions before delivery.",
        };
      }
    }
    return { ok: true, live };
  }

  // Reserve Git's index.lock exclusively. Only use the copy for staged objects,
  // never for disk stat comparisons. A competing Git writer must keep its lock.
  private withLockedIndex<T>(
    wt: WorktreeRef,
    action: (env: NodeJS.ProcessEnv, publish: () => void) => T
  ): T {
    const index = git(wt.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    const lock = index + ".lock";
    writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
    let owned = true;
    try {
      copyFileSync(index, lock);
      return action({ ...process.env, GIT_INDEX_FILE: lock }, () => {
        renameSync(lock, index);
        owned = false;
      });
    } finally {
      if (owned) rmSync(lock, { force: true });
    }
  }

  removeAppliedWorktree(repoDir: string, wt: WorktreeRef, reviewed: {
    candidateTreeHash: string; indexTreeHash: string | null; worktreeHead: string;
  }): boolean {
    return this.withLockedIndex(wt, env => {
      const live = this.captureCandidateSnapshot(wt, env);
      if (live.indexTreeHash !== reviewed.indexTreeHash ||
          live.candidateTreeHash !== reviewed.candidateTreeHash ||
          live.worktreeHead !== reviewed.worktreeHead ||
          this.getCurrentBranchOrNull(wt.worktreePath) !== wt.worktreeBranch) return false;
      this.removeWorktree(repoDir, wt, { forceDiscard: true });
      return true;
    });
  }

  /**
   * Codex-style Apply (M1-02 + M1-03 hardened):
   * Shares the same pre-delivery branch/HEAD/tree guard as merge, writes raw untrimmed binary patch bytes,
   * checks with `git apply --check`, applies without auto-committing, and verifies byte-for-byte fidelity.
   */
  applyReviewedSnapshot(
    repoDir: string,
    wt: WorktreeRef,
    expectedCandidateTreeHash: string,
    expectedWorktreeHead: string,
    expectedIndexTreeHash: string | null
  ): SafeApplyResult {
    const check = this.verifyDeliveryPreconditions(repoDir, wt, expectedCandidateTreeHash, expectedWorktreeHead, {
      requireCleanTargetRepo: false,
      expectedIndexTreeHash,
    });
    if (!check.ok) {
      return { applied: false, reason: check.reason, detail: check.detail };
    }
    const { live } = check;

    if (live.changedFiles.length === 0 || live.fullDiffBytes.length === 0) {
      return {
        applied: false,
        reason: "empty_diff",
        detail: "No file changes to apply.",
      };
    }

    // Track any pre-existing unrelated dirty files in target repo using `-z` (UTF-8 safe)
    const preDirtyBuf = gitRaw(repoDir, ["status", "--porcelain", "-z"]);
    const preDirtyPaths = parsePorcelainZPaths(preDirtyBuf);

    const patchFile = join(
      tmpdir(),
      `harness-apply-${wt.taskId}-${Date.now()}-${Math.random().toString(16).slice(2)}.patch`
    );
    try {
      // M1-03: Write raw untrimmed bytes directly (zero trailing-space loss or extra newline corruption)
      writeFileSync(patchFile, live.fullDiffBytes);
      try {
        git(repoDir, ["apply", "--check", "--whitespace=nowarn", patchFile]);
      } catch (err: any) {
        return {
          applied: false,
          reason: "apply_conflict",
          detail: err?.stderr?.toString() || String(err),
        };
      }

      const applied = this.withLockedIndex(wt, env => {
        if (git(wt.worktreePath, ["write-tree"], env) !== expectedIndexTreeHash) return false;
        git(repoDir, ["apply", "--whitespace=nowarn", patchFile]);
        return true;
      });
      if (!applied) return { applied: false, reason: "candidate_changed_since_review" };

      // M1-03 Byte-fidelity check on every changed file (including UTF-8 filenames) without pre-existing local edits
      for (const relPath of live.changedFiles) {
        if (preDirtyPaths.has(relPath)) continue;
        const targetAbs = join(repoDir, relPath);
        let expectedBlob: Buffer | null = null;
        try {
          expectedBlob = gitRaw(wt.worktreePath, ["cat-file", "blob", `${live.candidateTreeHash}:${relPath}`]);
        } catch {
          expectedBlob = null; // File was deleted in candidateTreeHash
        }

        if (expectedBlob === null) {
          if (existsSync(targetAbs)) {
            return {
              applied: false,
              reason: "apply_verification_mismatch",
              detail: `Applied file '${relPath}' still exists on disk after expected deletion.`,
            };
          }
        } else {
          if (!existsSync(targetAbs)) {
            return {
              applied: false,
              reason: "apply_verification_mismatch",
              detail: `Expected file '${relPath}' missing after patch apply.`,
            };
          }
          const actualBytes = readFileSync(targetAbs);
          if (!actualBytes.equals(expectedBlob)) {
            return {
              applied: false,
              reason: "apply_verification_mismatch",
              detail: `Byte content mismatch after applying '${relPath}' (expected ${expectedBlob.length} bytes, got ${actualBytes.length} bytes).`,
            };
          }
        }
      }

      // removeAppliedWorktree rechecks both trees under the index lock before cleanup.
      return {
        applied: true,
        changedFiles: live.changedFiles,
      };
    } finally {
      rmSync(patchFile, { force: true });
    }
  }

  /**
   * F03 + M1-02: Verifies target branch, worktree branch identity (non-detached, unswitched),
   * target cleanliness, reviewed worktreeHead, and candidateTreeHash before committing and merging.
   */
  mergeReviewedSnapshot(
    repoDir: string,
    wt: WorktreeRef,
    expectedCandidateTreeHash: string,
    commitMessage: string,
    expectedWorktreeHead: string,
    expectedIndexTreeHash: string | null
  ): SafeMergeResult {
    const check = this.verifyDeliveryPreconditions(repoDir, wt, expectedCandidateTreeHash, expectedWorktreeHead, {
      requireCleanTargetRepo: true,
      expectedIndexTreeHash,
    });
    if (!check.ok) {
      return { merged: false, reason: check.reason, detail: check.detail };
    }

    if (git(wt.worktreePath, ["rev-parse", "HEAD^{tree}"]) !== expectedCandidateTreeHash) {
      // Commit exactly the reviewed tree, without staging newer disk edits.
      const committed = this.withLockedIndex(wt, (env, publish) => {
        if (git(wt.worktreePath, ["write-tree"], env) !== expectedIndexTreeHash) return false;
        git(wt.worktreePath, ["read-tree", expectedCandidateTreeHash], env);
        git(wt.worktreePath, ["commit", "-m", commitMessage], env);
        if (git(wt.worktreePath, ["write-tree"], env) !== expectedCandidateTreeHash) return false;
        publish();
        return true;
      });
      if (!committed) return { merged: false, reason: "candidate_changed_since_review" };
    }

    // M1-02: Merge the exact verified commit SHA whose tree matches expectedCandidateTreeHash
    const commitToMerge = git(wt.worktreePath, ["rev-parse", "HEAD"]);
    const commitTreeHash = git(wt.worktreePath, ["rev-parse", `${commitToMerge}^{tree}`]);
    if (commitTreeHash !== expectedCandidateTreeHash) {
      return {
        merged: false,
        reason: "candidate_changed_since_review",
        detail: `Committed tree ${commitTreeHash} does not match reviewed tree ${expectedCandidateTreeHash}.`,
      };
    }

    try {
      git(repoDir, ["merge", "--no-ff", commitToMerge, "-m", `merge: ${wt.taskId}`]);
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
   * F03 + M1-01: Refuses deleting a worktree/branch with uncommitted edits OR unmerged commits
   * unless explicitly discarded (`forceDiscard: true`).
   */
  removeWorktree(
    repoDir: string,
    wt: Pick<WorktreeRef, "taskId" | "worktreePath" | "worktreeBranch"> &
      Partial<Pick<WorktreeRef, "targetBranch" | "baseCommit">>,
    opts: { forceDiscard?: boolean } = {}
  ): void {
    if (!opts.forceDiscard) {
      if (existsSync(wt.worktreePath)) {
        const status = git(wt.worktreePath, ["status", "--porcelain"]);
        if (status) {
          throw new Error(
            `Refusing to remove worktree '${wt.taskId}' with uncommitted changes without forceDiscard=true`
          );
        }
      }
      const refBase = wt.targetBranch ?? wt.baseCommit;
      if (refBase) {
        let unmergedCount = 0;
        try {
          unmergedCount = Number(git(repoDir, ["rev-list", "--count", `${refBase}..${wt.worktreeBranch}`])) || 0;
        } catch {
          unmergedCount = 0;
        }
        if (unmergedCount > 0) {
          throw new Error(
            `Refusing to remove worktree branch '${wt.worktreeBranch}' with ${unmergedCount} unmerged commit(s) without forceDiscard=true`
          );
        }
      }
    }
    if (existsSync(wt.worktreePath)) {
      git(repoDir, ["worktree", "remove", ...(opts.forceDiscard ? ["--force"] : []), wt.worktreePath]);
    }
    try {
      git(repoDir, ["branch", "-D", wt.worktreeBranch]);
    } catch {
      // already removed
    }
  }
}
