import type { StopEvidence } from "@personal-agent/shared";

export function isProcessGroupAlive(pgid: number | undefined | null): boolean {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (err: any) {
    if (err?.code !== "ESRCH") {
      try {
        process.kill(pgid, signal);
      } catch {
        // already exited
      }
    }
  }
}

export async function confirmProcessGroupExit(opts: {
  pid: number | undefined;
  isExited: () => boolean;
  getExitInfo: () => { exitCode: number | null; exitSignal: string | null };
  cancelSent: boolean;
  onBeforeTerm?: () => void;
  gracefulMs?: number;
  killWaitMs?: number;
}): Promise<StopEvidence> {
  const { pid } = opts;
  if (!pid) {
    const info = opts.getExitInfo();
    return {
      confirmed: true,
      pid: undefined,
      cancelSent: opts.cancelSent,
      method: "already_exited",
      exitCode: info.exitCode,
      exitSignal: info.exitSignal,
      confirmedAt: new Date().toISOString(),
    };
  }

  let method: StopEvidence["method"] = "already_exited";
  if (!opts.isExited() || isProcessGroupAlive(pid)) {
    method = "sigterm_group";
    try {
      opts.onBeforeTerm?.();
    } catch {
      // ignore
    }
    signalProcessGroup(pid, "SIGTERM");

    const termDeadline = Date.now() + (opts.gracefulMs ?? 2500);
    while (Date.now() < termDeadline && (!opts.isExited() || isProcessGroupAlive(pid))) {
      await new Promise((r) => setTimeout(r, 40));
    }

    if (!opts.isExited() || isProcessGroupAlive(pid)) {
      method = "sigkill_group";
      signalProcessGroup(pid, "SIGKILL");
      const killDeadline = Date.now() + (opts.killWaitMs ?? 2500);
      while (Date.now() < killDeadline && (!opts.isExited() || isProcessGroupAlive(pid))) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  }

  const stillAlive = isProcessGroupAlive(pid);
  const confirmed = opts.isExited() && !stillAlive;
  const info = opts.getExitInfo();
  return {
    confirmed,
    pid,
    cancelSent: opts.cancelSent,
    method: confirmed ? method : "unconfirmed_alive",
    exitCode: info.exitCode,
    exitSignal: info.exitSignal,
    confirmedAt: new Date().toISOString(),
  };
}
