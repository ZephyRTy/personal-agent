import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  unlinkSync,
  renameSync,
  mkdirSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["--no-optional-locks", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 << 20,
  });
const digest = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
export function identity(root: string) {
  if (
    realpathSync(root) !== root ||
    realpathSync(git(root, "rev-parse", "--show-toplevel").trim()) !== root
  )
    throw Error("直接开发必须选择真实 Git 工作区根目录");
  return {
    root,
    branch: git(root, "symbolic-ref", "--short", "HEAD").trim(),
    head: git(root, "rev-parse", "HEAD").trim(),
    index: digest(git(root, "ls-files", "--stage", "-z")),
  };
}
type Identity = ReturnType<typeof identity>;
type Edit = { path: string; before: string | null; after: string };
type Journal = {
  history?: { kind: "write" | "undo"; edits: Edit[] }[];
  verification?: string;
  base: Identity;
  files: Record<string, string>;
  edits: Edit[];
  pending?: Edit[];
};
const proposal = z.object({
  summary: z.string(),
  files: z
    .array(
      z.object({
        path: z.string().min(1),
        content: z.string().max(512000),
      }),
    )
    .max(64),
});
export const editProtocol =
  '\n直接开发：本任务可写。可搜索和查看当前仓库。所有文件修改均由宿主写入并记录撤销信息，禁止绕过宿主自行写文件或执行 Git 变更。可以运行常规构建、测试和类型检查，宿主写入后的验证以实际落盘文件为准。最终答复仅返回 JSON {"summary":"说明","files":[{"path":"已有目录下的相对路径","content":"完整 UTF-8 文件内容"}]}。不能删除文件。无需修改则 files 为空。';

function safe(root: string, path: string) {
  const parts = path.split("/");
  if (
    parts.some(
      (p) =>
        !p ||
        p === "." ||
        p === ".." ||
        /^\.git$/i.test(p) ||
        p.includes("\\") ||
        /[\x00-\x1f]/.test(p),
    )
  )
    throw Error("禁止写入该路径 " + path);
  const dest = resolve(root, path);
  if (realpathSync(dirname(dest)) !== dirname(dest))
    throw Error("禁止链接目录");
  const st = lstatSync(dest, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1 || st.size > 2 << 20))
    throw Error("不支持该文件 " + path);
  const ignored = spawnSync("git", ["check-ignore", "-q", "--", path], {
    cwd: root,
  });
  if (ignored.status !== 1) throw Error("不能写入忽略路径 " + path);
  return dest;
}
function read(root: string, path: string) {
  const dest = safe(root, path);
  if (!existsSync(dest)) return null;
  const bytes = readFileSync(dest);
  if (bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes))
    throw Error("不支持二进制文件");
  return bytes.toString();
}
function persist(file: string, state: Journal) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file + ".tmp", JSON.stringify(state), {
    mode: 0o600,
    flush: true,
  });
  renameSync(file + ".tmp", file);
}
export function loadJournal(file: string): Journal {
  return JSON.parse(readFileSync(file, "utf8"));
}
function check(state: Journal) {
  if (state.pending) throw Error("上次写入中断，已保留恢复记录，请人工核对");
  if (JSON.stringify(identity(state.base.root)) !== JSON.stringify(state.base))
    throw Error("工作区分支、HEAD 或暂存内容变化，已暂停");
}
export function baseline(file: string, base: Identity) {
  if (existsSync(file)) {
    const old = loadJournal(file);
    if (old.base.root !== base.root) throw Error("工作区路径发生变化");
    check(old);
    return old;
  }
  const state: Journal = { base, files: Object.create(null), edits: [] };
  check(state);
  const paths = git(
    base.root,
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
  ).split("\0");
  for (const p of paths) {
    if (!p) continue;
    const abs = join(base.root, p);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (st)
      state.files[p] =
        st.isFile() && st.size <= 2 << 20 && realpathSync(abs) === abs
          ? digest(readFileSync(abs))
          : "blocked";
  }
  persist(file, state);
  return state;
}
function write(
  root: string,
  path: string,
  from: string | null,
  to: string | null,
) {
  const dest = safe(root, path);
  if (read(root, path) !== from) throw Error("外部修改冲突 " + path);
  if (to === null) unlinkSync(dest);
  else if (from === null) writeFileSync(dest, to, { flag: "wx", flush: true });
  else {
    const tmp = dest + ".harness-" + crypto.randomUUID();
    writeFileSync(tmp, to, {
      flag: "wx",
      mode: lstatSync(dest).mode,
      flush: true,
    });
    try {
      if (read(root, path) !== from) throw Error("用户后续编辑冲突 " + path);
      renameSync(tmp, dest);
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }
}
export function deliver(file: string, raw: string) {
  return deliverWithEvidence(file, raw).summary;
}
export function deliverWithEvidence(file: string, raw: string) {
  const state = loadJournal(file);
  check(state);
  if (raw.length > 2_000_000) throw Error("变更过大，请拆分任务");
  const result = proposal.parse(
    JSON.parse(raw.trim().replace(/^\x60{3}(json)?\s*|\s*\x60{3}$/gi, "")),
  );
  const root = state.base.root;
  const seen = new Set<string>();
  const edits: Edit[] = [];
  for (const { path, content } of result.files) {
    const key = path.normalize().toLowerCase();
    if (seen.has(key) || content.includes("\0"))
      throw Error("重复路径或非法内容");
    seen.add(key);
    const before = read(root, path);
    const old = state.edits.find((e) => e.path === path);
    if (
      old
        ? old.after !== before
        : before === null
          ? Object.hasOwn(state.files, path)
          : state.files[path] !== digest(before)
    )
      throw Error("检测到外部编辑，停止写入 " + path);
    if (before !== content) edits.push({ path, before, after: content });
  }
  if (!edits.length) return { summary: result.summary, changed: false };
  delete state.verification;
  state.pending = edits;
  (state.history ??= []).push({ kind: "write", edits });
  persist(file, state);
  for (const edit of edits) {
    write(root, edit.path, edit.before, edit.after);
    const old = state.edits.find((e) => e.path === edit.path);
    if (old) old.after = edit.after;
    else state.edits.push({ ...edit });
  }
  delete state.pending;
  persist(file, state);
  return { summary: result.summary, changed: edits.length > 0 };
}
export function undo(file: string) {
  const state = loadJournal(file);
  check(state);
  for (const e of state.edits)
    if (read(state.base.root, e.path) !== e.after)
      throw Error("用户后续编辑冲突，未撤销 " + e.path);
  delete state.verification;
  state.pending = state.edits;
  (state.history ??= []).push({ kind: "undo", edits: state.edits });
  persist(file, state);
  for (const e of state.edits)
    write(state.base.root, e.path, e.after, e.before);
  state.edits = [];
  delete state.pending;
  persist(file, state);
}
export function validate(file: string) {
  const state = loadJournal(file);
  check(state);
  for (const e of state.edits)
    if (read(state.base.root, e.path) !== e.after)
      throw Error("用户后续编辑冲突 " + e.path);
}
export function recordVerification(file: string, verification: string) {
  persist(file, { ...loadJournal(file), verification });
}
