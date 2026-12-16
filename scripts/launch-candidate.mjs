import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const DESKTOP_DIST_INDEX = join(REPO_ROOT, "apps", "desktop", "dist", "index.html");
const STABLE_DEFAULT_DATA_DIR = resolve(join(homedir(), "Library", "Application Support", "personal-agent-harness"));
const STABLE_DEFAULT_PORT = "4789";

function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

if (!existsSync(DESKTOP_DIST_INDEX)) {
  console.error(
    "[candidate] Missing built desktop bundle at apps/desktop/dist/index.html.\n" +
      "Please run `npm run build:desktop` first so the candidate instance loads its own local build."
  );
  process.exit(1);
}

let commitSha = process.env.HARNESS_COMMIT_SHA?.trim() || "";
if (!commitSha) {
  try {
    commitSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    commitSha = "unknown";
  }
}

const dataDir = resolve(process.env.HARNESS_DATA_DIR || join(REPO_ROOT, ".candidate-data"));
const userDataDir = resolve(process.env.HARNESS_USER_DATA_DIR || join(dataDir, "electron-user-data"));
const port = String(process.env.HARNESS_PORT || "4790").trim();
const instanceLabel = process.env.HARNESS_INSTANCE_LABEL || "候选版";

// M2-06: Guard against accidentally inheriting Stable A's dataDir or port via shell environment
if (canonicalPath(dataDir) === canonicalPath(STABLE_DEFAULT_DATA_DIR)) {
  console.error(
    `[candidate] Refusing to start: HARNESS_DATA_DIR resolves to Stable default directory (${STABLE_DEFAULT_DATA_DIR}).\n` +
      `Unset HARNESS_DATA_DIR or point it to an isolated candidate directory.`
  );
  process.exit(1);
}
if (port === STABLE_DEFAULT_PORT) {
  console.error(
    `[candidate] Refusing to start: HARNESS_PORT=${port} conflicts with Stable default port (${STABLE_DEFAULT_PORT}).\n` +
      `Unset HARNESS_PORT or choose a dedicated port such as 4790.`
  );
  process.exit(1);
}

mkdirSync(dataDir, { recursive: true });
mkdirSync(userDataDir, { recursive: true });

// Strictly strip inherited VITE_DEV_SERVER_URL so Candidate B never accidentally attaches to Stable A's dev server
const cleanEnv = { ...process.env };
delete cleanEnv.VITE_DEV_SERVER_URL;
cleanEnv.HARNESS_DATA_DIR = dataDir;
cleanEnv.HARNESS_USER_DATA_DIR = userDataDir;
cleanEnv.HARNESS_PORT = String(port);
cleanEnv.HARNESS_INSTANCE_LABEL = instanceLabel;
cleanEnv.HARNESS_COMMIT_SHA = commitSha;

console.log("[candidate] Launching isolated candidate instance:");
console.log(`  label     : ${instanceLabel}`);
console.log(`  commit    : ${commitSha}`);
console.log(`  port      : ${port}`);
console.log(`  dataDir   : ${dataDir}`);
console.log(`  userData  : ${userDataDir}`);

const child = spawn("npm", ["--workspace", "@personal-agent/desktop", "run", "dev:electron"], {
  cwd: REPO_ROOT,
  env: cleanEnv,
  stdio: "inherit",
});

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
