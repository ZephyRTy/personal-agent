import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { acquireDataDirLock, createHarnessCore, type DataDirLockHandle } from "./index.ts";

const dataDir =
  process.env.HARNESS_DATA_DIR ??
  join(homedir(), "Library", "Application Support", "personal-agent-harness");
const port = Number(process.env.HARNESS_PORT ?? "4789");

mkdirSync(dataDir, { recursive: true });

// M2-06 Step 1: Acquire exclusive dataDir ownership BEFORE touching SQLite or running boot recovery.
let dataDirLock: DataDirLockHandle;
try {
  dataDirLock = acquireDataDirLock(dataDir);
} catch (err: any) {
  console.error(
    `Failed to acquire Core Daemon dataDir lock (dataDir=${dataDir}): ${err?.code ?? ""} ${err?.message ?? String(err)}`
  );
  process.exit(1);
}
process.on("exit", () => {
  dataDirLock.release();
});

// M2-06 Step 2: Bind TCP port BEFORE even opening SQLite (`createHarnessCore`),
// guaranteeing byte-exact zero database touch on EADDRINUSE / port conflict.
const preboundServer = createServer((_req, res) => {
  res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "Core Daemon is starting up; retry shortly." }));
});
preboundServer.on("upgrade", (_req, socket) => {
  socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
  socket.destroy();
});

try {
  await new Promise<void>((resolve, reject) => {
    preboundServer.once("error", reject);
    preboundServer.listen(port, "127.0.0.1", () => resolve());
  });
} catch (err: any) {
  console.error(
    `Failed to start Core Daemon on port ${port} (dataDir=${dataDir}): ${err?.code ?? ""} ${err?.message ?? String(err)}`
  );
  dataDirLock.release();
  process.exit(1);
}

let shuttingDown = false;
let core: ReturnType<typeof createHarnessCore>;
async function handleShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await core?.brain?.close().catch(() => undefined);
  await core?.runtime.shutdownAll();
  await core?.server.stop();
  core?.store.close();
  dataDirLock.release();
  process.exit(0);
}

// M2-06 Step 3: Only after owning BOTH `daemon.lock` and the listening TCP port, open SQLite and recover.
core = createHarnessCore({
  dataDir,
  port,
  onShutdownRequested: handleShutdown,
});

let recoveredCount = 0;
try {
  await core.server.start({
    existingHttpServer: preboundServer,
    onListeningBeforeReady: () => {
      const recovered = core.runtime.recoverOnBoot();
      recoveredCount = recovered.length;
    },
  });
} catch (err: any) {
  console.error(
    `Failed to initialize Core Daemon on port ${port} (dataDir=${dataDir}): ${err?.code ?? ""} ${err?.message ?? String(err)}`
  );
  core.store.close();
  dataDirLock.release();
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
if (recoveredCount > 0) {
  console.log(`Recovered ${recoveredCount} interrupted task(s) into paused state.`);
}

process.on("SIGINT", () => void handleShutdown());
process.on("SIGTERM", () => void handleShutdown());
