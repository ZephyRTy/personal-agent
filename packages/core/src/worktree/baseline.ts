import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
export type Selection = { ref: string; digest: string };
const sensitive =
  /(^|\/)(\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|credentials(?:\..*)?|secrets?(?:\..*)?|id_(rsa|ed25519)|.*\.(pem|key|pfx|p12))($|\/)/i;
export function preview(root: string, ref: string) {
  const temp = mkdtempSync(join(tmpdir(), "baseline-"));
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" };
  function git(args: string[], index = false, input?: string) {
    return execFileSync("git", args, {
      cwd: root,
      input,
      env: index ? { ...env, GIT_INDEX_FILE: join(temp, "index") } : env,
      encoding: "utf8",
      maxBuffer: 32 << 20,
    });
  }
  try {
    const branch = git(["symbolic-ref", "--short", "HEAD"]).trim();
    const head = git(["rev-parse", "HEAD"]).trim();
    if (!ref || !/^[\w./-]+$/.test(ref) || ref.startsWith("-")) throw Error("请选择有效的本地提交或分支");
    const base =
      ref === "workspace"
        ? head
        : git(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]).trim();
    const status = git(["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z"])
      .split("\0")
      .filter(Boolean);
    const excluded = status.map((s) => s.slice(3)).filter((p) => sensitive.test(p));
    git(["read-tree", head], true);
    const tracked = new Set(git(["ls-files", "-z"], true).split("\0"));
    const safe = status
      .map((s) => s.slice(3))
      .filter(
        (p) => !sensitive.test(p) && (tracked.has(p) || lstatSync(join(root, p), { throwIfNoEntry: false })),
      );
    if (safe.length)
      git(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], true, safe.join("\0") + "\0");
    const disk = git(["write-tree"], true).trim();
    const tree = ref === "workspace" ? disk : git(["rev-parse", base + "^{tree}"]).trim();
    const files = git(["diff", "--name-status", "--no-renames", head, tree]).split("\n").filter(Boolean);
    const index = git(["ls-files", "--stage", "-z"]);
    const digest = createHash("sha256")
      .update(JSON.stringify([branch, head, ref, base, tree, index, disk, status]))
      .digest("hex");
    return { branch, head, ref, base, tree, files, status, excluded, digest };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
export function confirmBase(root: string, choice: Selection) {
  const p = preview(root, choice.ref);
  if (p.digest !== choice.digest) throw Error("基线已变化，请重新预览并确认");
  const commit =
    p.ref === "workspace" && p.files.length
      ? execFileSync(
          "git",
          [
            "-c",
            "user.name=Super Agent",
            "-c",
            "user.email=snapshot@localhost",
            "commit-tree",
            p.tree,
            "-p",
            p.head,
            "-m",
            "Isolated workspace snapshot",
          ],
          { cwd: root, encoding: "utf8" },
        ).trim()
      : p.base;
  return { ...p, commit };
}
