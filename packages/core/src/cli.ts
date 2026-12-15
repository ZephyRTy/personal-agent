import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHarnessCore } from "./index.ts";

const dataDir =
  process.env.HARNESS_DATA_DIR ??
  join(homedir(), "Library", "Application Support", "personal-agent-harness");
const port = Number(process.env.HARNESS_PORT ?? "4789");

mkdirSync(dataDir, { recursive: true });

const core = createHarnessCore({ dataDir, port });
const recovered = core.runtime.recoverOnBoot();
await core.server.start();

const runtimeInfoFile = join(dataDir, "daemon.json");
writeFileSync(
  runtimeInfoFile,
  JSON.stringify(
    {
      pid: process.pid,
      baseUrl: core.server.baseUrl,
      wsUrl: core.server.wsUrl,
      authToken: core.server.authToken,
      startedAt: new Date().toISOString(),
    },
    null,
    2
  ),
  { mode: 0o600 }
);

console.log(`Personal Agent Core Daemon listening on ${core.server.baseUrl}`);
if (recovered.length > 0) {
  console.log(`Recovered ${recovered.length} interrupted task(s) into paused state.`);
}

async function handleShutdown() {
  await core.runtime.shutdownAll();
  await core.server.stop();
  core.store.close();
  process.exit(0);
}

process.on("SIGINT", handleShutdown);
process.on("SIGTERM", handleShutdown);
