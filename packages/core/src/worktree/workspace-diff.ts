import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ProjectWorkspaceDiff {
  isGitRepo: boolean;
  branch: string | null;
  fullDiff: string;
  truncated: boolean;
  capturedAt: string;
}

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const MAX_UNTRACKED_FILES = 40;

function runGit(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" },
      encoding: "utf8",
      maxBuffer: 16 << 20,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function buildUntrackedDiffChunk(root: string, relPath: string): string | null {
  try {
    const abs = join(root, relPath);
    const st = lstatSync(abs);
    if (!st.isFile()) return null;
    if (st.size > MAX_UNTRACKED_FILE_BYTES) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ`;
    }
    const buf = readFileSync(abs);
    if (buf.includes(0)) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ`;
    }
    const text = buf.toString("utf8");
    const lines = text.length === 0 ? [] : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const body = lines.map((l) => `+${l}`).join("\n");
    return [
      `diff --git a/${relPath} b/${relPath}`,
      `new file mode 100644`,
      `--- /dev/null`,
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...(body ? [body] : []),
    ].join("\n");
  } catch {
    return null;
  }
}

export function readProjectWorkspaceDiff(root: string, isGitRepo: boolean): ProjectWorkspaceDiff {
  const capturedAt = new Date().toISOString();
  if (!isGitRepo) {
    return { isGitRepo: false, branch: null, fullDiff: "", truncated: false, capturedAt };
  }

  const branch =
    runGit(root, ["symbolic-ref", "--short", "HEAD"])?.trim() ||
    runGit(root, ["rev-parse", "--short", "HEAD"])?.trim() ||
    null;

  const hasHead = runGit(root, ["rev-parse", "--verify", "HEAD"]) !== null;
  const trackedDiff =
    (hasHead
      ? runGit(root, ["diff", "HEAD", "--no-ext-diff", "--unified=3"])
      : runGit(root, ["diff", "--no-ext-diff", "--unified=3"])) ?? "";

  const untrackedRaw = runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]) ?? "";
  const untrackedPaths = untrackedRaw.split("\0").filter(Boolean).slice(0, MAX_UNTRACKED_FILES);

  const parts: string[] = [];
  if (trackedDiff.trim()) parts.push(trackedDiff.trimEnd());
  for (const rel of untrackedPaths) {
    const chunk = buildUntrackedDiffChunk(root, rel);
    if (chunk) parts.push(chunk);
  }

  let fullDiff = parts.join("\n");
  let truncated = false;
  if (Buffer.byteLength(fullDiff, "utf8") > MAX_DIFF_BYTES) {
    fullDiff = fullDiff.slice(0, MAX_DIFF_BYTES);
    truncated = true;
  }

  return {
    isGitRepo: true,
    branch,
    fullDiff,
    truncated,
    capturedAt,
  };
}
