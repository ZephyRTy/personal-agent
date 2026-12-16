import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface DataDirLockHandle {
  lockPath: string;
  pid: number;
  release: () => void;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/**
 * M2-06: Acquires an exclusive process lock inside `dataDir` BEFORE any SQLite mutation or boot recovery.
 * Refuses to proceed if another live Core Daemon already owns `dataDir`.
 * Automatically cleans up stale lock files left behind by dead processes.
 */
export function acquireDataDirLock(dataDir: string): DataDirLockHandle {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, "daemon.lock");

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }, null, 2),
          "utf8"
        );
      } finally {
        closeSync(fd);
      }

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          if (!existsSync(lockPath)) return;
          const raw = readFileSync(lockPath, "utf8");
          const parsed = JSON.parse(raw) as { pid?: number };
          if (parsed.pid === process.pid) {
            unlinkSync(lockPath);
          }
        } catch {
          // ignore cleanup races
        }
      };

      return { lockPath, pid: process.pid, release };
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;

      let ownerPid: number | null = null;
      let stale = false;
      try {
        const raw = readFileSync(lockPath, "utf8").trim();
        if (raw) {
          const parsed = JSON.parse(raw) as { pid?: number };
          if (typeof parsed.pid === "number") {
            ownerPid = parsed.pid;
            stale = !isPidAlive(ownerPid);
          }
        } else {
          // Empty lock file: only treat as stale if older than 1s to avoid racing a creator
          const ageMs = Date.now() - statSync(lockPath).mtimeMs;
          stale = ageMs > 1000;
        }
      } catch {
        try {
          const ageMs = Date.now() - statSync(lockPath).mtimeMs;
          stale = ageMs > 1000;
        } catch {
          stale = true;
        }
      }

      if (!stale && ownerPid !== null && ownerPid !== process.pid) {
        const lockErr: any = new Error(
          `Data directory '${dataDir}' is already owned by running Core Daemon (pid=${ownerPid}). Refusing to start or recover database.`
        );
        lockErr.code = "DATA_DIR_LOCKED";
        lockErr.ownerPid = ownerPid;
        throw lockErr;
      }

      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch {
          // another process may have removed it
        }
        continue;
      }

      const busyErr: any = new Error(`Data directory '${dataDir}' lock is currently held. Refusing to start.`);
      busyErr.code = "DATA_DIR_LOCKED";
      throw busyErr;
    }
  }

  const failErr: any = new Error(`Unable to acquire exclusive lock on data directory '${dataDir}'.`);
  failErr.code = "DATA_DIR_LOCKED";
  throw failErr;
}
