import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR =
  process.env.HARNESS_DATA_DIR ??
  join(homedir(), "Library", "Application Support", "personal-agent-harness");
const DAEMON_INFO_FILE = join(DATA_DIR, "daemon.json");

async function readHealthyDaemonInfo() {
  if (!existsSync(DAEMON_INFO_FILE)) return null;
  try {
    const info = JSON.parse(readFileSync(DAEMON_INFO_FILE, "utf8"));
    const res = await fetch(`${info.baseUrl}/health`, { signal: AbortSignal.timeout(1200) });
    if (res.ok) return info;
  } catch {
    return null;
  }
  return null;
}

async function ensureCoreDaemon() {
  const existing = await readHealthyDaemonInfo();
  if (existing) return existing;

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
    if (info) return info;
    await new Promise((r) => setTimeout(r, 150));
  }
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
