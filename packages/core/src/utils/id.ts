import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function createId(prefix: string): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  const rand = randomBytes(6).toString("hex");
  return `${prefix}_${ts}_${rand}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export interface AtomicWriteResult {
  filePath: string;
  sha256: string;
  sizeBytes: number;
}

/**
 * Atomic data-plane write protocol:
 * write to *.tmp -> compute sha256 -> atomic rename to final path.
 */
export function writeArtifactAtomic(filePath: string, content: string | Buffer): AtomicWriteResult {
  mkdirSync(dirname(filePath), { recursive: true });
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, buf);
  renameSync(tmpPath, filePath);
  return {
    filePath,
    sha256,
    sizeBytes: buf.length,
  };
}
