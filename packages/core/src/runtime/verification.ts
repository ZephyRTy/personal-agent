import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { identity } from "./direct.ts";
import { confirmProcessGroupExit, signalProcessGroup } from "../utils/process.ts";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export function manifest(root: string) {
  root = realpathSync(root);
  const base = identity(root);
  const paths = execFileSync(
    "git",
    ["--no-optional-locks", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "utf8", maxBuffer: 32 << 20 },
  )
    .split("\0")
    .filter(Boolean);
  const files = [...new Set(paths)].sort().map((path) => {
    const file = join(root, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { path, hash: null };
    if (!stat.isFile() || realpathSync(file) !== file) throw Error("无法验证链接或子模块 " + path);
    return { path, mode: stat.mode, hash: digest(readFileSync(file)) };
  });
  return { base, files, hash: digest(JSON.stringify([base, files])) };
}

export function checkout(source: ReturnType<typeof manifest>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-check-")));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  try {
    for (const file of source.files) {
      if (!file.hash) continue;
      const target = join(dir, file.path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(source.base.root, file.path), target);
      if (digest(readFileSync(target)) !== file.hash) throw Error("复制期间文件发生变化");
    }
    const deps = join(source.base.root, "node_modules");
    if (existsSync(deps) && !existsSync(join(dir, "node_modules"))) {
      if (realpathSync(deps) !== deps) throw Error("依赖目录是链接");
      cpSync(deps, join(dir, "node_modules"), { recursive: true, verbatimSymlinks: true });
    }
    return {
      dir,
      dispose,
      changed: () =>
        source.files.some((f) => {
          const path = join(dir, f.path);
          return f.hash ? !existsSync(path) || digest(readFileSync(path)) !== f.hash : existsSync(path);
        }),
    };
  } catch (err) {
    dispose();
    throw err;
  }
}

export function redact(s: string) {
  return s
    .replace(
      /(authorization\s*[:=]\s*(?:bearer\s+)?|(?:token|password|api[_-]?key|secret)\s*[:=]\s*)[^\s]+/gi,
      "$1***",
    )
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}/g, "***");
}

// Keep behavior labels separate from arbitrary log text. Never send assertion values or request IDs.
export function checkObservations(output: string, fromSnapshot: boolean) {
  const lines = output.split("\n");
  const cases = new Set<string>();
  let caseFailure = false;
  for (const line of lines) {
    const match = /^(?:# )?CHECK (PASS|FAIL) ([a-z][a-z0-9_.-]{0,79})$/.exec(line.trim());
    if (match?.[1] === "FAIL") caseFailure = true;
    if (match && cases.size < 80 && redact(match[2]) === match[2]) cases.add(match[1] + " " + match[2]);
  }
  const summary = lines.filter((x) => /^(PASS |FAIL |✔ |✖ |ok |not ok |\{"label":)/.test(x));
  return {
    observations: redact(summary.slice(-12).join("\n")).slice(0, 1200),
    cases: fromSnapshot ? [...cases] : [],
    caseFailure: fromSnapshot && caseFailure,
  };
}

export async function executeCheck(
  cwd: string,
  command: string,
  signal: AbortSignal,
  onStart: (pid: number) => void,
) {
  signal.throwIfAborted();
  const child = spawn("/bin/zsh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "",
    interrupted = false;
  const terminate = () => {
    interrupted = true;
    if (child.pid) signalProcessGroup(child.pid, "SIGKILL");
  };
  const timer = setTimeout(terminate, 120000);
  signal.addEventListener("abort", terminate, { once: true });
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      if (output.length + chunk.length > 8 * 1024 * 1024) terminate();
      else output += chunk;
    });
  const done = new Promise<number>((resolve) => {
    child.once("error", (e) => {
      output += e.message;
      interrupted = true;
      resolve(-1);
    });
    child.once("close", (code) => resolve(code ?? -1));
  });
  try {
    if (child.pid) onStart(child.pid);
    const exitCode = await done;
    const stop = await confirmProcessGroupExit({
      pid: child.pid,
      isExited: () => true,
      cancelSent: interrupted,
      getExitInfo: () => ({ exitCode: child.exitCode, exitSignal: child.signalCode }),
    });
    return {
      exitCode,
      output: redact(output.trim()),
      stop,
      unavailable:
        interrupted ||
        !stop.confirmed ||
        exitCode < 0 ||
        [126, 127].includes(exitCode) ||
        (exitCode !== 0 &&
          !/ERR_ASSERTION|AssertionError|error TS[0-9]+:/i.test(output) &&
          /Cannot find module|command not found|ENOENT|Cannot find package|listen EPERM|listen EACCES|Missing built desktop bundle|Missing script:|ERR_MODULE_NOT_FOUND/i.test(
            output,
          )),
    };
  } catch (err) {
    terminate();
    await done;
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", terminate);
  }
}

// The desktop fixture writes native screenshots next to its report in the disposable checkout.
export function collectScreenshots(root: string, output: string) {
  const line = output.split("\n").find((s) => s.startsWith("Evidence: "));
  if (!line) return [];
  const dir = line.slice("Evidence: ".length).trim();
  if (
    dirname(dir) !== join(root, ".acceptance") ||
    !existsSync(dir) ||
    realpathSync(dir) !== realpathSync(root) + dir.slice(root.length)
  )
    return [];
  const read = (name: string, limit: number) => {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error("无效的 UI 证据");
    return readFileSync(path);
  };
  const report = JSON.parse(read("report.json", 1024 * 1024).toString());
  const names = ["normal", "minimum", "zoom", "large", "long"];
  if (report.mode !== "settings" || report.status !== "PASS") return [];
  return names.map((name) => {
    const data = read(name + ".png", 8 * 1024 * 1024);
    const step = report.steps.find((s: { name: string }) => s.name === name);
    if (step?.sha256 !== digest(data)) throw Error("截图摘要不一致");
    return { name, data };
  });
}
