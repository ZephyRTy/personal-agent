import type { RunOptions, SubmitCommandInput } from "@personal-agent/shared";

export type AssistantCommand = Omit<SubmitCommandInput, "idempotencyKey" | "source" | "scopeLabel">;

export type AssistantSubmission = AssistantCommand & {
  scopeLabel: string;
  resolvedEntryId?: string;
  previewKey?: string;
  remainingDraft?: string;
  // Present only for unsplit composer sends. An empty object follows global defaults.
  composerOverrides?: Partial<RunOptions>;
};

type Pending = {
  scope: string;
  digest: string;
  key: string;
  createdAt: number;
  shadow: boolean;
  kernel: boolean;
};

const ttl = 24 * 60 * 60 * 1000;
const hashPattern = /^[a-f0-9]{64}$/;
const keyPattern = /^assistant_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function valid(value: unknown, now: number): value is Pending {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 6) return false;
  const p = value as Pending;
  return (
    typeof p.scope === "string" &&
    hashPattern.test(p.scope) &&
    typeof p.digest === "string" &&
    hashPattern.test(p.digest) &&
    typeof p.key === "string" &&
    keyPattern.test(p.key) &&
    Number.isSafeInteger(p.createdAt) &&
    p.createdAt <= now &&
    now - p.createdAt < ttl &&
    typeof p.shadow === "boolean" &&
    typeof p.kernel === "boolean"
  );
}

async function hash(value: unknown) {
  const data = new TextEncoder().encode(JSON.stringify(value));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Every accepted field must be accounted for by the fingerprint, option comparison or composer.
const plainFields = new Set([
  "text",
  "scopeLabel",
  "remainingDraft",
  "composerOverrides",
  "runOptions",
  "projectId",
  "executorId",
  "modelId",
  "reasoningEffort",
  "deliveryMode",
  "expectedBranch",
  "approvalPolicy",
  "permLevel",
  "constraints",
  "targetPaths",
  "baseline",
]);
function plainDraft(input: AssistantSubmission) {
  return (
    !!input.text.trim() &&
    !/(?:^|\s)@tsk_/i.test(input.text) &&
    Object.entries(input).every(([field, value]) => value === undefined || plainFields.has(field)) &&
    (!input.baseline || Object.keys(input.baseline).every((k) => k === "ref" || k === "digest")) &&
    (!input.runOptions || Object.keys(input.runOptions).every((k) => k === "shadow" || k === "kernel"))
  );
}

type Update = (change: (stored: unknown) => Pending[]) => Promise<void>;

// Resolve only after the write commits. A renderer can disappear before fetch
// settles, so saving in the error handler or on unload is too late.
const updateDatabase: Update = (change) =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open("harness.assistant.pending", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("requests");
    let blocked = false;
    open.onerror = () => reject(open.error);
    open.onblocked = () => {
      blocked = true;
      reject(new Error("Pending storage unavailable"));
    };
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) return db.close();
      try {
        const tx = db.transaction("requests", "readwrite", { durability: "strict" });
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve();
        const store = tx.objectStore("requests");
        const read = store.get("pending");
        read.onsuccess = () => {
          try {
            const next = change(read.result);
            if (next.length) store.put(next, "pending");
            else store.delete("pending");
          } catch {
            tx.abort();
          }
        };
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });

export function createAssistantRecovery(update: Update = updateDatabase) {
  let memory: Pending[] = [];
  let offline = false;

  async function edit(change: (rows: Pending[]) => Pending[]) {
    const apply = (stored: unknown) => {
      const now = Date.now();
      const rows = Array.isArray(stored) ? stored.filter((row) => valid(row, now)) : [];
      memory = change(rows);
      return memory;
    };
    if (!offline) {
      try {
        await update(apply);
        return;
      } catch {
        // Keep same-session retries working even when storage is denied or full.
        offline = true;
      }
    }
    apply(memory);
  }

  const scopeOf = (projectId?: string | null) => hash(["assistant", projectId ?? null]);
  return {
    prune: () => edit((rows) => rows),
    async clear(projectId: string | null) {
      const scope = await scopeOf(projectId);
      await edit((rows) => rows.filter((row) => row.scope !== scope));
    },
    acknowledge: (key: string) => edit((rows) => rows.filter((row) => row.key !== key)),
    async prepare(input: AssistantSubmission, defaults: RunOptions, failed?: { key: string; signature: string }) {
      const {
        remainingDraft,
        composerOverrides: overrides,
        previewKey,
        resolvedEntryId,
        scopeLabel,
        text,
        attachments,
        ...meta
      } = input;
      const options = input.runOptions ?? defaults;
      // A failed last segment can be resent without a separator. Match the
      // session request first, ignoring any changes to the unsent tail.
      const signature =
        remainingDraft === undefined
          ? undefined
          : JSON.stringify({ text, attachments, ...meta, runOptions: options });
      const retry = previewKey ?? (signature && failed?.signature === signature ? failed.key : undefined);
      if (retry || remainingDraft === undefined || !overrides || resolvedEntryId || !plainDraft(input)) {
        return {
          key: retry ?? "assistant_" + crypto.randomUUID(),
          runOptions: options,
          signature,
          meta,
          acknowledgeOnSuccess: !!previewKey,
        };
      }
      const scope = await scopeOf(input.projectId);
      // Match the router's non-option fields without persisting their values.
      const digest = await hash([
        scope,
        input.text.trim(),
        input.executorId,
        input.modelId,
        input.reasoningEffort,
        input.deliveryMode,
        input.expectedBranch,
        input.approvalPolicy,
        input.permLevel,
        input.constraints,
        input.targetPaths,
        input.baseline?.ref,
        input.baseline?.digest,
      ]);
      let selected: Pending;
      await edit((rows) => {
        const prior = rows.find((row) => row.scope === scope && row.digest === digest);
        if (
          prior &&
          (overrides.shadow === undefined || overrides.shadow === prior.shadow) &&
          (overrides.kernel === undefined || overrides.kernel === prior.kernel)
        ) {
          selected = prior;
          return rows;
        }
        selected = {
          scope,
          digest,
          key: "assistant_" + crypto.randomUUID(),
          createdAt: Date.now(),
          shadow: options.shadow,
          kernel: options.kernel,
        };
        return [...rows.filter((row) => row.digest !== digest), selected];
      });
      const { key, shadow, kernel } = selected!;
      return { key, runOptions: { shadow, kernel }, signature: undefined, meta, acknowledgeOnSuccess: true };
    },
  };
}
