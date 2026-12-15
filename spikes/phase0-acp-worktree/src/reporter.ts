export type CheckMode = "REAL" | "MOCK" | "FIXTURE";
export type CheckStatus = "PASS" | "FAIL" | "SKIPPED" | "BLOCKED";

export interface CheckRecord {
  id: string;
  name: string;
  mode: CheckMode;
  status: CheckStatus;
  executor?: string;
  durationMs: number;
  detail: string;
}

/**
 * F05 Fix: Structured, honest test reporter.
 * Explicitly separates REAL vs MOCK vs FIXTURE and PASS vs FAIL vs SKIPPED vs BLOCKED.
 * Never reports overall "ALL PASSED" when any check was skipped or blocked.
 */
export class SpikeReporter {
  private records: CheckRecord[] = [];

  record(entry: CheckRecord): void {
    this.records.push(entry);
    const execTag = entry.executor ? ` (${entry.executor})` : "";
    console.log(
      `  [${entry.status}][${entry.mode}] ${entry.id} ${entry.name}${execTag} (${entry.durationMs}ms) — ${entry.detail}`
    );
  }

  getRecords(): CheckRecord[] {
    return [...this.records];
  }

  summarize(): { pass: number; fail: number; skipped: number; blocked: number; allStrictlyPassed: boolean } {
    const counts = { pass: 0, fail: 0, skipped: 0, blocked: 0 };
    for (const r of this.records) {
      if (r.status === "PASS") counts.pass++;
      else if (r.status === "FAIL") counts.fail++;
      else if (r.status === "SKIPPED") counts.skipped++;
      else if (r.status === "BLOCKED") counts.blocked++;
    }
    const allStrictlyPassed = counts.fail === 0 && counts.skipped === 0 && counts.blocked === 0;

    console.log("\n=== Verification Summary ===");
    console.log(
      `PASS: ${counts.pass} | FAIL: ${counts.fail} | SKIPPED: ${counts.skipped} | BLOCKED: ${counts.blocked}`
    );
    if (allStrictlyPassed) {
      console.log("RESULT: ALL CHECKS STRICTLY PASSED (0 fail, 0 skipped, 0 blocked).");
    } else if (counts.fail > 0) {
      console.log("RESULT: FAILED (one or more checks failed).");
    } else {
      console.log("RESULT: INCOMPLETE (no failures, but some checks were SKIPPED or BLOCKED — not fully verified).");
    }

    return { ...counts, allStrictlyPassed };
  }
}
