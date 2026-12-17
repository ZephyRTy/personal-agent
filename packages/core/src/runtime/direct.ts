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
  mkdtempSync,
  rmdirSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  draftLine,
  draftPrompt,
  materialize,
  parseBatch,
  type Draft,
} from "./incremental.ts";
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
  history?: {
    kind: "write" | "undo";
    protocol?: "incremental" | "legacy";
    runId?: string;
    edits: Edit[];
  }[];
  verification?: string;
  base: Identity;
  files: Record<string, string>;
  edits: Edit[];
  accepted?: {runId:string; edits:Edit[]; verification?:string}[];
  pending?: Edit[];
  drafts?: Draft[];
  applied?: { runId: string; digest: string; summary: string }[];
};
const proposal = z
  .object({
    summary: z.string(),
    files: z
      .array(
        z
          .object({
            path: z.string().min(1),
            content: z.string().max(512000),
          })
          .strict(),
      )
      .max(64),
  })
  .strict();

function baseFor(state: Journal, path: string) {
  const old = state.edits.find((e) => e.path === path);
  if (old) return digest(old.after);
  if (!Object.hasOwn(state.files, path)) return null;
  if (state.files[path] === "blocked") throw Error("不支持该文件");
  return state.files[path];
}

export function draftVersion(drafts: Draft[]) {
  return digest(JSON.stringify(drafts.map((d) => d.id)));
}

export function discardDrafts(file: string, expectedVersion: string) {
  const state = loadJournal(file);
  if (state.pending) throw Error("存在未确认的写入，不能清除草稿");
  if (!state.drafts?.length || draftVersion(state.drafts) !== expectedVersion)
    throw Error("草稿已变化，请刷新后确认");
  delete state.drafts;
  persist(file, state);
}

// Never expose the journal (baseline, previous edits and undo history) as a draft document.
function openDraftView(file: string, state: Journal) {
  const drafts = state.drafts ?? [];
  if (!drafts.length)
    return { prompt: draftPrompt([], "", new Map()), close() {} };
  const directory = mkdtempSync(join(dirname(file), "draft-view-"));
  const created: string[] = [];
  const close = () => {
    for (const name of created.splice(0)) {
      try {
        unlinkSync(name);
      } catch {
        /* already gone or unavailable */
      }
    }
    try {
      rmdirSync(directory);
    } catch {
      /* never recursively remove unknown files */
    }
  };
  try {
    const conflicts = new Map<string, string>();
    const originals = new Map<string, string | null>();
    for (const draft of drafts) {
      if (!/^[a-f0-9]{16}$/.test(draft.id)) throw Error("草稿编号无效");
      const name = join(directory, draft.id + ".json");
      writeFileSync(name, JSON.stringify(draft.change, null, 2), {
        flag: "wx",
        mode: 0o400,
      });
      created.push(name);
      try {
        materialize([draft], (path) => {
          if (!originals.has(path))
            originals.set(path, read(state.base.root, path));
          return originals.get(path)!;
        });
      } catch {
        conflicts.set(
          draft.id,
          "预检失败，检查路径、文件版本和原文，勿直接复用",
        );
      }
    }
    return { prompt: draftPrompt(drafts, directory, conflicts), close };
  } catch (error) {
    close();
    throw error;
  }
}

export function createDraftStream(
  file: string,
  runId: string,
  canSave: () => boolean = () => true,
  inspectTarget?: (path:string)=>void,
) {
  const state = loadJournal(file);
  let view: ReturnType<typeof openDraftView> | undefined;
  const checked = new Set<string>();
  let buffer = "";
  let overflow = false;
  return {
    get prompt() {
      view ??= openDraftView(file, state);
      return view.prompt;
    },
    close() {
      view?.close();
      view = undefined;
    },
    resetLine() {
      buffer = "";
      overflow = false;
    },
    push(chunk: string) {
      let saved = 0;
      const lines = chunk.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (!overflow) buffer += lines[i];
        if (buffer.length > 2_000_000) {
          overflow = true;
          buffer = "";
        }
        if (i === lines.length - 1) break;
        const line = buffer.trim();
        buffer = "";
        overflow = false;
        if (!line.startsWith("{")) continue;
        let draft;
        try {
          draft = draftLine(line, runId, (path) => baseFor(state, path));
        } catch {
          continue;
        }
        if (!draft || !canSave()) continue;
        const current = loadJournal(file);
        const drafts = (current.drafts ??= []);
        if (
          current.pending ||
          current.applied?.some((a) => a.runId === runId) ||
          drafts.some((d) => d.id === draft.id)
        )
          continue;
        if (!checked.has(draft.change.path)) {
          inspectTarget?.(draft.change.path);
          safe(current.base.root, draft.change.path);
          checked.add(draft.change.path);
        }
        drafts.push(draft);
        if (drafts.length > 128 || JSON.stringify(drafts).length > 2_100_000)
          throw Error("草稿容量已满");
        persist(file, current);
        saved = drafts.length;
      }
      return saved;
    },
  };
}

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
export function deliverWithEvidence(file: string, raw: string, runId?: string, preview = false, checkPaths?: (paths:string[])=>void) {
  const state = loadJournal(file);
  check(state);
  if (raw.length > 2_000_000) throw Error("变更过大，请拆分任务");
  const root = state.base.root;
  const body = raw
    .trim()
    .replace(/^\x60{3}(jsonl|ndjson|json)?\s*|\s*\x60{3}$/gi, "");
  const replay = runId && state.applied?.find((a) => a.runId === runId);
  if (replay) {
    if (replay.digest !== digest(body))
      throw Error("本轮已写入，不能重复提交不同内容");
    return { summary: replay.summary, changed: false };
  }
  let protocol: "legacy" | "incremental" = "incremental";
  let result: z.infer<typeof proposal>;
  try {
    let legacy;
    try {
      legacy = proposal.safeParse(JSON.parse(body));
    } catch {
      /* multiple JSON lines */
    }
    if (legacy?.success) {
      protocol = "legacy";
      result = legacy.data;
    } else {
      const { summary, batch } = parseBatch(
        body,
        state.drafts ?? [],
        runId ?? "local",
        (path) => baseFor(state, path),
      );
      result = {
        summary,
        files: materialize(batch, (path) => read(root, path)),
      };
    }
  } catch (err) {
    if (!preview && runId && body) {
      // Some executors only provide a final answer, without streaming every line.
      try {
        createDraftStream(file, runId).push(body + "\n");
      } catch {
        /* keep the original conflict */
      }
    }
    if (err instanceof SyntaxError)
      throw Error("交付格式无效或内容被截断，未写入文件。请继续提交完整修改。");
    throw err;
  }
  if (!result.summary.trim() || result.files.length > 64)
    throw Error("交付说明为空或文件过多");
  checkPaths?.(result.files.map(f=>f.path));
  const seen = new Set<string>();
  const edits: Edit[] = [];
  for (const { path, content } of result.files) {
    const key = path.normalize().toLowerCase();
    if (
      Buffer.byteLength(content) > 2 << 20 ||
      Buffer.from(content).toString() !== content
    )
      throw Error("文件过大或编码无效");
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
  if(preview) return {summary:result.summary,changed:true};
  const initial = loadJournal(file);
  delete state.verification;
  state.pending = edits;
  persist(file, state);
  const written: Edit[] = [];
  try {
    for (const edit of edits) {
      write(root, edit.path, edit.before, edit.after);
      written.push(edit);
      const old = state.edits.find((e) => e.path === edit.path);
      if (old) old.after = edit.after;
      else state.edits.push({ ...edit });
    }
    delete state.pending;
    delete state.drafts;
    (state.history ??= []).push({ kind: "write", protocol, runId, edits });
    if (runId)
      (state.applied ??= []).push({
        runId,
        digest: digest(body),
        summary: result.summary,
      });
    persist(file, state);
  } catch (err) {
    try {
      for (const e of written.reverse()) write(root, e.path, e.after, e.before);
      for (const e of edits) if (read(root, e.path) !== e.before) throw Error();
      persist(file, initial);
    } catch {
      throw Error("写入中断，无法确认完全回滚，请人工核对恢复记录");
    }
    throw Error("写入失败，已恢复本批次原文", { cause: err });
  }
  return { summary: result.summary, changed: true };
}
export function checkpoint(file:string, runId:string) {
  const state=loadJournal(file);
  if(state.accepted?.some(a=>a.runId===runId))return;
  validate(file);
  (state.accepted??=[]).push({runId,edits:state.edits,verification:state.verification});
  for(const edit of state.edits) Object.defineProperty(state.files,edit.path,{
    value:digest(edit.after),enumerable:true,writable:true,configurable:true
  });
  state.edits=[];
  delete state.verification;
  persist(file,state);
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
  delete state.drafts;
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
