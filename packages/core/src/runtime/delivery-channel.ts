import { createServer, type Socket } from "node:net";
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createDraftStream, deliverWithEvidence, loadJournal } from "./direct.ts";

// The executor may stage and preflight, never apply. The active lease must still
// return a terminal receipt and pass the normal stop, approval and disk guards.
export async function deliveryChannel(file: string, runId: string, authorized: () => boolean, report?: (text: string) => void, inspectTarget?:(path:string)=>void) {
  const dir = mkdtempSync(join(tmpdir(), "sa-"));
  const socketPath = join(dir, "host.sock");
  const tool = join(dir, "check.cjs");
  const connections = new Set<Socket>();
  let receipt = "",
    proposal = "",
    closed = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    connections.add(socket);
    socket.on("error", () => socket.destroy()).on("close", () => connections.delete(socket));
    socket.setTimeout(15000, () => socket.destroy());
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2000000) socket.destroy();
    });
    socket.on("end", () => {
      if (closed || socket.destroyed) {
        socket.destroy();
        return;
      }
      proposal = receipt = "";
      let stream: ReturnType<typeof createDraftStream> | undefined;
      try {
        if (!authorized()) {
          socket.destroy();
          return;
        }
        stream = createDraftStream(file, runId, authorized,inspectTarget);
        stream.push(raw + "\n");
        const result = deliverWithEvidence(file, raw, runId, true);
        if (!result.changed) throw Error("尚无有效修改");
        proposal = raw;
        receipt = randomUUID();
        report?.("子任务预检通过，等待最终交付");
        socket.end(JSON.stringify({ receipt }));
      } catch (err) {
        let ids;
        try {
          ids = loadJournal(file).drafts?.map((d) => ({ id: d.id, path: d.change.path }));
        } catch {
          socket.destroy();
          return;
        }
        report?.("子任务预检失败，保留草稿供局部重交");
        socket.end(JSON.stringify({ error: err instanceof Error ? err.message : "预检失败", drafts: ids }));
      } finally {
        stream?.close();
      }
    });
  });
  server.maxConnections = 2;
  function close() {
    if (closed) return;
    closed = true;
    for (const c of connections) c.destroy();
    server.close();
    try {
      unlinkSync(tool);
    } catch {}
    try {
      rmdirSync(dir);
    } catch {}
  }
  try {
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(socketPath, ok);
    });
    server.unref();
    writeFileSync(
      tool,
      'const s=require("node:net").connect(' +
        JSON.stringify(socketPath) +
        ");process.stdin.pipe(s);s.pipe(process.stdout);",
      { mode: 0o400, flag: "wx" },
    );
  } catch (err) {
    close();
    throw err;
  }
  return {
    close,
    // Only identify a denied invocation of this run's optional helper. Never execute it.
    isPreflight(name: string, summary: string) {
      if (name !== "run_command") return false;
      const [head, ...lines] = summary.trim().split("\n");
      if (!head.startsWith('node "' + tool + '"')) return false;
      const marker = head.slice(tool.length + 7).match(/^\s*<<\s*'([A-Za-z_]+)'$/)?.[1];
      if (!marker || lines.pop() !== marker || !lines.length) return false;
      return lines.every(line => {
        try { return line.trim().startsWith("{") && !!JSON.parse(line); } catch { return false; }
      });
    },
    prompt:
      '\n可选分批预检：如有命令权限，使用 node "' +
      tool +
      '" 的标准输入传入上述 JSON Lines。每批可暂存，错误时按返回的草稿编号逐行 reuse 并局部修正。最后一次预检必须包含全部要交付的片段。成功后最终答复只返回该次完整的 {"receipt":"返回的编号"}。预检不会写入项目，如受沙箱限制或审批被拒，不要重试或扩大权限，直接返回上述 JSON Lines。',
    resolve(raw: string) {
      if (!raw.trim().startsWith("{")) return raw;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return raw;
      }
      if (!parsed || !Object.hasOwn(parsed, "receipt")) return raw;
      if (!authorized() || !proposal || parsed.receipt !== receipt || Object.keys(parsed).length !== 1)
        throw Error("交付回执无效或已失效，请重新预检");
      const body = proposal;
      proposal = receipt = "";
      return body;
    },
  };
}
