import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function collectTsFiles(dir: string, root: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(full, root, out);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      const st = statSync(full);
      const rel = full.slice(root.length + 1);
      out.push(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    }
  }
}

/**
 * Deterministic fingerprint of packages/core/src and packages/shared/src so Electron
 * can detect a stale detached Core Daemon and safely restart it when idle.
 */
export function computeCoreFingerprint(repoRoot?: string): string {
  const root =
    repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const entries: string[] = [];
  collectTsFiles(join(root, "packages", "core", "src"), root, entries);
  collectTsFiles(join(root, "packages", "shared", "src"), root, entries);
  entries.sort();
  return createHash("sha256").update(entries.join("\n")).digest("hex").slice(0, 16);
}
