import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");

const DEFAULT_DATA_DIR = join(homedir(), "Library", "Application Support", "personal-agent-harness");
const DATA_DIR = resolve(process.env.HARNESS_DATA_DIR ?? DEFAULT_DATA_DIR);
const EXPECTED_PORT = Number(process.env.HARNESS_PORT ?? "4789");
const INSTANCE_LABEL = (process.env.HARNESS_INSTANCE_LABEL ?? "").trim();

// S0: Isolate Electron userData (localStorage, preferences, session cache) BEFORE app.whenReady()
// whenever HARNESS_USER_DATA_DIR or a custom HARNESS_DATA_DIR is used.
const EXPLICIT_USER_DATA = process.env.HARNESS_USER_DATA_DIR
  ? resolve(process.env.HARNESS_USER_DATA_DIR)
  : process.env.HARNESS_DATA_DIR
    ? join(DATA_DIR, "electron-user-data")
    : null;

if (EXPLICIT_USER_DATA) {
  mkdirSync(EXPLICIT_USER_DATA, { recursive: true });
  app.setPath("userData", EXPLICIT_USER_DATA);
}

const DAEMON_INFO_FILE = join(DATA_DIR, "daemon.json");
const DAEMON_BOOT_LOG = join(DATA_DIR, "daemon-boot.log");

function detectGitCommitSha() {
  if (process.env.HARNESS_COMMIT_SHA?.trim()) {
    return process.env.HARNESS_COMMIT_SHA.trim();
  }
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

const COMMIT_SHA = detectGitCommitSha();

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

function portMatchesExpected(baseUrl) {
  if (!Number.isFinite(EXPECTED_PORT) || EXPECTED_PORT <= 0) return true;
  try {
    const u = new URL(baseUrl);
    return Number(u.port || (u.protocol === "https:" ? 443 : 80)) === EXPECTED_PORT;
  } catch {
    return false;
  }
}

async function readHealthyDaemonInfo() {
  if (!existsSync(DAEMON_INFO_FILE)) return null;
  try {
    const info = JSON.parse(readFileSync(DAEMON_INFO_FILE, "utf8"));
    // S0: Never reuse a daemon.json pointing to a different port than configured for this instance
    if (!portMatchesExpected(info.baseUrl)) return null;
    const res = await fetch(`${info.baseUrl}/health`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return null;
    const health = await res.json();
    return { ...info, health };
  } catch {
    return null;
  }
}

async function stopStaleDaemon(info) {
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

function formatBootErrorMessage(code, signal) {
  let bootLog = "";
  try {
    if (existsSync(DAEMON_BOOT_LOG)) {
      bootLog = readFileSync(DAEMON_BOOT_LOG, "utf8").trim().slice(-600);
    }
  } catch {
    // ignore read failure
  }
  if (/EADDRINUSE/i.test(bootLog)) {
    return `本地后台启动失败：端口 ${EXPECTED_PORT} 已被其他进程占用（禁止回退连接到其他实例）。请改用空闲的 HARNESS_PORT 后重试。`;
  }
  return `本地后台在端口 ${EXPECTED_PORT} 启动失败（exit=${code ?? "null"}, signal=${signal ?? "null"}）${bootLog ? `：${bootLog}` : ""}`;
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
    await stopStaleDaemon(existing);
  }

  mkdirSync(DATA_DIR, { recursive: true });
  const coreEntry = resolve(__dirname, "../../../packages/core/src/cli.ts");
  const bootFd = openSync(DAEMON_BOOT_LOG, "w");

  let earlyExit = null;
  const child = spawn("node", ["--no-warnings=ExperimentalWarning", coreEntry], {
    env: {
      ...process.env,
      HARNESS_DATA_DIR: DATA_DIR,
      HARNESS_PORT: String(EXPECTED_PORT),
    },
    detached: true,
    stdio: ["ignore", bootFd, bootFd],
  });
  closeSync(bootFd);
  child.once("exit", (code, signal) => {
    earlyExit = { code, signal };
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (earlyExit) {
      // S0: Fail explicitly on port conflict or startup crash — NEVER fall back to another instance!
      throw new Error(formatBootErrorMessage(earlyExit.code, earlyExit.signal));
    }
    const info = await readHealthyDaemonInfo();
    if (info && info.health?.fingerprint === expectedFp) return info;
    await new Promise((r) => setTimeout(r, 150));
  }
  if (earlyExit) {
    throw new Error(formatBootErrorMessage(earlyExit.code, earlyExit.signal));
  }
  const fallback = await readHealthyDaemonInfo();
  if (fallback) return fallback;
  throw new Error(
    `等待本地后台（端口 ${EXPECTED_PORT}，数据目录 ${DATA_DIR}）启动超时，已拒绝回退到其他实例。`
  );
}

function buildWindowTitle() {
  if (INSTANCE_LABEL) {
    return `Personal Agent Harness · ${INSTANCE_LABEL} (:${EXPECTED_PORT} · ${COMMIT_SHA})`;
  }
  return `Personal Agent Harness (${COMMIT_SHA})`;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1020,
    minHeight: 660,
    title: buildWindowTitle(),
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
  let daemonInfo = null;
  let daemonBootError = null;
  try {
    daemonInfo = await ensureCoreDaemon();
  } catch (err) {
    daemonBootError = err instanceof Error ? err.message : String(err);
  }

  ipcMain.handle("harness:getConnection", async () => {
    if (daemonBootError) {
      throw new Error(daemonBootError);
    }
    const live = (await readHealthyDaemonInfo()) ?? daemonInfo;
    if (!live) {
      throw new Error(`未能连接到当前实例的本地后台（端口 ${EXPECTED_PORT}）。`);
    }
    return {
      baseUrl: live.baseUrl,
      wsUrl: live.wsUrl,
      authToken: live.authToken,
      dataDir: DATA_DIR,
      userDataDir: app.getPath("userData"),
      port: EXPECTED_PORT,
      pid: typeof live.pid === "number" ? live.pid : undefined,
      fingerprint: live.health?.fingerprint ?? live.fingerprint ?? undefined,
      instanceLabel: INSTANCE_LABEL || undefined,
      commitSha: COMMIT_SHA,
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
