import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export interface WorktreeInfo {
  taskId: string;
  branch: string;
  path: string;
}

export function createSampleRepo(repoDir: string): void {
  rmSync(repoDir, { recursive: true, force: true });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "test"), { recursive: true });

  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name: "spike-sample-repo", version: "1.0.0", type: "module" }, null, 2) + "\n"
  );
  writeFileSync(
    join(repoDir, "src/index.ts"),
    `export const APP_NAME = "spike-sample";\n`
  );
  writeFileSync(
    join(repoDir, "README.md"),
    `# Spike Sample Repo\n\nUsed for Phase 0 Git Worktree + ACP verification.\n`
  );

  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Spike Bot"]);
  git(repoDir, ["config", "user.email", "spike@local"]);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "chore: initial sample repo"]);
}

export function createWorktree(repoDir: string, worktreesRoot: string, taskId: string): WorktreeInfo {
  mkdirSync(worktreesRoot, { recursive: true });
  const branch = `agent/${taskId}`;
  const wtPath = join(worktreesRoot, taskId);
  git(repoDir, ["worktree", "add", "-b", branch, wtPath, "main"]);
  return { taskId, branch, path: wtPath };
}

export function getWorktreeChanges(wtPath: string): { status: string; diff: string } {
  const status = git(wtPath, ["status", "--porcelain"]);
  // Stage with intent-to-add so newly created files show up in `git diff`
  git(wtPath, ["add", "-N", "."]);
  const diff = git(wtPath, ["diff"]);
  return { status, diff };
}

export function commitAndMergeToMain(
  repoDir: string,
  wt: WorktreeInfo,
  commitMsg: string
): { merged: boolean; conflict?: string } {
  git(wt.path, ["add", "-A"]);
  const status = git(wt.path, ["status", "--porcelain"]);
  if (status) {
    git(wt.path, ["commit", "-m", commitMsg]);
  }

  // Ensure main is clean before merging
  const mainStatus = git(repoDir, ["status", "--porcelain"]);
  if (mainStatus) {
    return { merged: false, conflict: `Main repo has uncommitted changes:\n${mainStatus}` };
  }

  try {
    git(repoDir, ["merge", "--no-ff", wt.branch, "-m", `merge: ${wt.taskId}`]);
    return { merged: true };
  } catch (err: any) {
    try {
      git(repoDir, ["merge", "--abort"]);
    } catch {
      // ignore abort failure
    }
    return { merged: false, conflict: err?.stderr?.toString() || String(err) };
  }
}

export function removeWorktree(repoDir: string, wt: WorktreeInfo): void {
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
