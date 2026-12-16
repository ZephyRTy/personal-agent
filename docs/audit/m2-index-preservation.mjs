// Run separately with node --test docs/audit/m2-index-preservation.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "../../packages/core/src/worktree/manager.ts";
import {
  HarnessStore,
  TaskRuntimeEngine,
  ExecutorRegistry,
} from "../../packages/core/src/index.ts";

for (const action of ["apply", "merge"]) {
  for (const variant of [
    "index-only",
    "ignored-staged",
    "unstaged",
    "untracked",
    "partial-before-review",
    "reviewed-staged",
    "stage-without-disk-change",
    "stage-during-verification",
    "legacy-snapshot",
    ...(action === "apply" ? ["stage-before-cleanup"] : []),
  ]) {
    test(action + " protects " + variant + " content", async (t) => {
      const dataDir = mkdtempSync(join(tmpdir(), "m2-index-"));
      const rootPath = join(dataDir, "repo");
      mkdirSync(rootPath);
      const store = new HarnessStore(join(dataDir, "store.db"));
      t.after(() => {
        store.close();
        rmSync(dataDir, { recursive: true, force: true });
      });
      const git = (cwd, ...args) =>
        execFileSync("git", args, {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      git(rootPath, "init", "-b", "main");
      git(rootPath, "config", "user.name", "Acceptance");
      git(rootPath, "config", "user.email", "test@local");
      writeFileSync(join(rootPath, ".gitignore"), "draft.txt\n");
      writeFileSync(join(rootPath, "source.txt"), "initial");
      git(rootPath, "add", ".");
      git(rootPath, "commit", "-m", "seed");
      const rt = new TaskRuntimeEngine({
        dataDir,
        store,
        registry: new ExecutorRegistry(),
      });
      const project = rt.registerProject({
        name: "sample",
        rootPath,
        defaultExecutorId: "agy-acp",
        scopePartition: "work",
      });
      const { task } = await rt.createAndStartTask({
        projectId: project.id,
        title: "test",
        goal: "test",
        permLevel: "worktree_write",
        approvalPolicy: "strict",
        autoStart: false,
      });
      const dir = task.worktreePath;
      writeFileSync(join(dir, "reviewed.txt"), "reviewed");
      if (variant === "partial-before-review") {
        writeFileSync(join(dir, "source.txt"), "partial");
        git(dir, "add", "source.txt");
        writeFileSync(join(dir, "source.txt"), "changed");
      }
      if (variant === "reviewed-staged") {
        writeFileSync(join(dir, "draft.txt"), "deliberate");
        git(dir, "add", "-f", "draft.txt");
      }
      const snap = rt.captureTaskSnapshot(task.id).snapshot;
      const deliver = (id) =>
        action === "apply"
          ? rt.applyTaskSnapshot(task.id, id)
          : rt.mergeTaskSnapshot(task.id, id);
      assert.equal(snap.indexTreeHash, git(dir, "write-tree").trim());
      if (variant === "legacy-snapshot") {
        store.database.db.exec(
          "ALTER TABLE review_snapshots DROP COLUMN index_tree_hash",
        );
        const reopened = new HarnessStore(join(dataDir, "store.db"));
        try {
          assert.equal(reopened.getReviewSnapshot(snap.id).indexTreeHash, null);
        } finally {
          reopened.close();
        }
        assert.equal(deliver(snap.id).reason, "candidate_changed_since_review");
        assert.equal(existsSync(join(rootPath, "reviewed.txt")), false);
        assert.equal(existsSync(dir), true);
        return;
      }
      if (variant === "stage-before-cleanup") {
        const manager = new WorktreeManager(join(dataDir, "worktrees"));
        const wt = { ...task, taskId: task.id };
        const applied = manager.applyReviewedSnapshot(
          rootPath,
          wt,
          snap.candidateTreeHash,
          snap.worktreeHead,
          snap.indexTreeHash,
        );
        assert.equal(applied.applied, true);
        writeFileSync(join(dir, "source.txt"), "new staged data");
        git(dir, "add", "source.txt");
        writeFileSync(join(dir, "source.txt"), "initial");
        assert.equal(manager.removeAppliedWorktree(rootPath, wt, snap), false);
        assert.equal(git(dir, "show", ":source.txt"), "new staged data");
        return;
      }
      if (variant === "partial-before-review") {
        assert.equal(deliver(snap.id).reason, "staged_content_conflict");
        assert.equal(git(dir, "show", ":source.txt"), "partial");
        assert.equal(readFileSync(join(dir, "source.txt"), "utf8"), "changed");
        assert.equal(existsSync(join(rootPath, "reviewed.txt")), false);
        return;
      }
      if (variant === "reviewed-staged") {
        assert.ok(snap.changedFiles.includes("draft.txt"));
        const result = deliver(snap.id);
        assert.equal(result.applied ?? result.merged, true);
        assert.equal(
          readFileSync(join(rootPath, "draft.txt"), "utf8"),
          "deliberate",
        );
        assert.equal(
          readFileSync(join(rootPath, "reviewed.txt"), "utf8"),
          "reviewed",
        );
        assert.equal(existsSync(dir), false);
        return;
      }
      if (
        variant === "stage-without-disk-change" ||
        variant === "stage-during-verification"
      ) {
        const during = variant === "stage-during-verification";
        const check = await rt.verifyTaskSnapshot(task.id, {
          command: during ? "git add reviewed.txt" : "true",
        });
        assert.equal(check.changedDuringVerify, during);
        assert.equal(
          check.verificationStatus,
          during ? "unverified" : "verified_pass",
        );
        if (!during) {
          git(dir, "add", "reviewed.txt");
          assert.equal(rt.isLatestSnapshotStale(task.id), true);
        }
        assert.equal(deliver(snap.id).reason, "candidate_changed_since_review");
        assert.equal(git(dir, "show", ":reviewed.txt"), "reviewed");
        assert.equal(existsSync(join(rootPath, "reviewed.txt")), false);
        return;
      }
      const name =
        variant === "ignored-staged"
          ? "draft.txt"
          : variant === "untracked"
            ? "new.txt"
            : "source.txt";
      const staged = variant === "index-only" || variant === "ignored-staged";
      writeFileSync(join(dir, name), "changed");
      if (staged) {
        git(dir, "add", "-f", name);
        if (variant === "index-only") writeFileSync(join(dir, name), "initial");
        assert.equal(git(dir, "show", ":" + name), "changed");
      }
      let result;
      try {
        result = deliver(snap.id);
      } catch (error) {
        result = { error: error.message };
      }
      const retained = existsSync(dir);
      const delivered = existsSync(join(rootPath, "reviewed.txt"));
      let preserved = false;
      if (retained) {
        try {
          preserved =
            (staged
              ? git(dir, "show", ":" + name)
              : readFileSync(join(dir, name), "utf8")) === "changed";
        } catch {}
      }
      const destination = join(rootPath, name);
      const targetContent = existsSync(destination)
        ? readFileSync(destination, "utf8")
        : null;
      t.diagnostic(
        JSON.stringify({
          result,
          retained,
          delivered,
          preserved,
          targetContent,
        }),
      );
      assert.ok(
        preserved,
        "post-review data missing in original worktree/index",
      );
      assert.equal(
        delivered,
        false,
        "target changed before resolving new edits",
      );
      assert.equal(targetContent, name === "source.txt" ? "initial" : null);
      assert.equal(
        result.applied ?? result.merged,
        false,
        "expected explicit refusal",
      );
    });
  }
}
