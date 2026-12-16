import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHarnessCore } from "./index.ts";

const dataDir =
  process.env.HARNESS_DATA_DIR ??
  join(homedir(), "Library", "Application Support", "personal-agent-harness");
const port = Number(process.env.HARNESS_PORT ?? "4789");

mkdirSync(dataDir, { recursive: true });

let shuttingDown = false;
async function handleShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await core.brain?.close().catch(() => undefined);
  await core.runtime.shutdownAll();
  await core.server.stop();
  core.store.close();
  process.exit(0);
}

const core = createHarnessCore({
  dataDir,
  port,
  onShutdownRequested: handleShutdown,
});
const recovered = core.runtime.recoverOnBoot();
try {
  await core.server.start();
} catch (err: any) {
  console.error(
    `Failed to start Core Daemon on port ${port} (dataDir=${dataDir}): ${err?.code ?? ""} ${err?.message ?? String(err)}`
  );
  core.store.close();
  process.exit(1);
}

const runtimeInfoFile = join(dataDir, "daemon.json");
writeFileSync(
  runtimeInfoFile,
  JSON.stringify(
    {
      pid: process.pid,
      baseUrl: core.server.baseUrl,
      wsUrl: core.server.wsUrl,
      authToken: core.server.authToken,
      fingerprint: core.server.fingerprint,
      startedAt: new Date().toISOString(),
    },
    null,
    2
  ),
  { mode: 0o600 }
);

console.log(`Personal Agent Core Daemon listening on ${core.server.baseUrl} (fp=${core.server.fingerprint})`);
if (recovered.length > 0) {
  console.log(`Recovered ${recovered.length} interrupted task(s) into paused state.`);
}

process.on("SIGINT", () => void handleShutdown());
process.on("SIGTERM", () => void handleShutdown());
