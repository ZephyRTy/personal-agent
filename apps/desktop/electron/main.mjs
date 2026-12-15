import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const DATA_DIR =
  process.env.HARNESS_DATA_DIR ??
  join(homedir(), "Library", "Application Support", "personal-agent-harness");
const DAEMON_INFO_FILE = join(DATA_DIR, "daemon.json");

function collectTsFiles(dir, root, out) {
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

function computeExpectedCoreFingerprint() {
  const entries = [];
  collectTsFiles(join(REPO_ROOT, "packages", "core", "src"), REPO_ROOT, entries);
  collectTsFiles(join(REPO_ROOT, "packages", "shared", "src"), REPO_ROOT, entries);
  entries.sort();
  return createHash("sha256").update(entries.join("\n")).digest("hex").slice(0, 16);
}

async function readHealthyDaemonInfo() {
  if (!existsSync(DAEMON_INFO_FILE)) return null;
  try {
    const info = JSON.parse(readFileSync(DAEMON_INFO_FILE, "utf8"));
    const res = await fetch(`${info.baseUrl}/health`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return null;
    const health = await res.json();
    return { ...info, health };
  } catch {
    return null;
  }
}

async function stopStaleDaemon(info) {
  // 1. Try graceful HTTP shutdown first (works for daemons with /api/system/shutdown)
  try {
    await fetch(`${info.baseUrl}/api/system/shutdown`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${info.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // older daemon without /api/system/shutdown -> fall back to SIGTERM on recorded pid
  }

  // Wait briefly for graceful exit; if still alive and pid is known, send SIGTERM
  const graceEnd = Date.now() + 1200;
  while (Date.now() < graceEnd) {
    const alive = await readHealthyDaemonInfo();
    if (!alive) return;
    await new Promise((r) => setTimeout(r, 120));
  }

  if (typeof info.pid === "number" && info.pid > 0) {
    try {
      process.kill(info.pid, "SIGTERM");
    } catch {
      // already exited
    }
    const killEnd = Date.now() + 2000;
    while (Date.now() < killEnd) {
      const alive = await readHealthyDaemonInfo();
      if (!alive) return;
      await new Promise((r) => setTimeout(r, 120));
    }
  }
}

async function ensureCoreDaemon() {
  const expectedFp = computeExpectedCoreFingerprint();
  const existing = await readHealthyDaemonInfo();

  if (existing) {
    const runningFp = existing.health?.fingerprint ?? existing.fingerprint ?? null;
    const activeRuns = Number(existing.health?.activeRunCount ?? 0);
    // Reuse daemon if code matches OR if tasks are actively running (never interrupt active work!)
    if (runningFp === expectedFp || activeRuns > 0) {
      return existing;
    }
    // Stale idle daemon (e.g. from older commit) -> cleanly restart so new core code takes effect immediately
    await stopStaleDaemon(existing);
  }

  mkdirSync(DATA_DIR, { recursive: true });
  const coreEntry = resolve(__dirname, "../../../packages/core/src/cli.ts");
  const child = spawn("node", ["--no-warnings=ExperimentalWarning", coreEntry], {
    env: { ...process.env, HARNESS_DATA_DIR: DATA_DIR },
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const info = await readHealthyDaemonInfo();
    if (info && info.health?.fingerprint === expectedFp) return info;
    await new Promise((r) => setTimeout(r, 150));
  }
  const fallback = await readHealthyDaemonInfo();
  if (fallback) return fallback;
  throw new Error("Timed out waiting for Local Core Daemon to start");
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1020,
    minHeight: 660,
    title: "Personal Agent Harness",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    win.loadURL(devUrl);
  } else {
    win.loadFile(join(__dirname, "../dist/index.html"));
  }
}

app.whenReady().then(async () => {
  const daemonInfo = await ensureCoreDaemon();

  ipcMain.handle("harness:getConnection", async () => {
    const live = (await readHealthyDaemonInfo()) ?? daemonInfo;
    return {
      baseUrl: live.baseUrl,
      wsUrl: live.wsUrl,
      authToken: live.authToken,
      dataDir: DATA_DIR,
    };
  });

  ipcMain.handle("harness:pickDirectory", async () => {
    const res = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
      title: "选择本地项目目录",
    });
    return res.canceled ? null : res.filePaths[0] ?? null;
  });

  ipcMain.handle("harness:openDataDir", async () => {
    await shell.openPath(DATA_DIR);
    return true;
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  // Closing UI never kills the detached Local Core Daemon (T04)
  if (process.platform !== "darwin") {
    app.quit();
  }
});
