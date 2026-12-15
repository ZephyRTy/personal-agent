import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Spec-compliant lightweight Mock ACP Server (JSON-RPC 2.0 over stdio)
// Mirrors real `agy acp --stdio` message shapes for deterministic local verification.

interface SessionState {
  id: string;
  cwd: string;
  mode: string;
  model: string;
  memory: string[];
  cancelled: boolean;
}

const sessions = new Map<string, SessionState>();
let nextServerReqId = 1000;
const pendingClientResponses = new Map<number, (result: any) => void>();

function send(msg: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function requestClient(method: string, params: Record<string, unknown>): Promise<any> {
  const id = nextServerReqId++;
  return new Promise((resolve) => {
    pendingClientResponses.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function sendUpdate(sessionId: string, update: Record<string, unknown>) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Client response to server->client request (e.g. session/request_permission)
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    const fn = pendingClientResponses.get(msg.id);
    if (fn) {
      pendingClientResponses.delete(msg.id);
      fn(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Mock ACP Server", version: "0.1.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const id = `mock-sess-${sessions.size + 1}`;
    sessions.set(id, {
      id,
      cwd: msg.params.cwd,
      mode: "default",
      model: "mock-model-v1",
      memory: [],
      cancelled: false,
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: id,
        models: { currentModelId: "mock-model-v1", availableModels: [{ modelId: "mock-model-v1", name: "Mock Model" }] },
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "accept-edits", name: "Accept edits" }] },
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    const { sessionId, cwd } = msg.params;
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, { id: sessionId, cwd, mode: "default", model: "mock-model-v1", memory: [], cancelled: false });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_mode") {
    const s = sessions.get(msg.params.sessionId);
    if (s) s.mode = msg.params.modeId;
    sendUpdate(msg.params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: msg.params.modeId });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_model") {
    const s = sessions.get(msg.params.sessionId);
    if (s) s.model = msg.params.modelId;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    const s = sessions.get(msg.params.sessionId);
    if (s) s.cancelled = true;
    return;
  }

  if (msg.method === "session/close") {
    sessions.delete(msg.params.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const { sessionId, prompt } = msg.params;
    const s = sessions.get(sessionId);
    if (!s) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Unknown session" } });
      return;
    }
    s.cancelled = false;
    const text: string = prompt?.[0]?.text ?? "";
    s.memory.push(text);

    // 1. Streaming thought
    sendUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Analyzing request..." },
    });

    // 2. Long stream for cancellation test
    if (text.includes("LONG_STREAM")) {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 50));
        if (s.cancelled) {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
          return;
        }
        sendUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `chunk-${i} ` },
        });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    // 3. Permission gate test
    if (text.includes("NEED_PERMISSION:")) {
      const filename = text.split("NEED_PERMISSION:")[1].trim();
      sendUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-perm-1",
        title: `Write ${filename}`,
        status: "pending",
      });

      const permRes = await requestClient("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "tc-perm-1", title: `Write ${filename}`, kind: "execute" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });

      const approved = permRes?.outcome?.outcome === "selected" && permRes?.outcome?.optionId === "allow_once";
      if (approved) {
        writeFileSync(join(s.cwd, filename), "approved\n");
        sendUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Created ${filename}` },
        });
      } else {
        sendUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Permission denied for ${filename}` },
        });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    // 4. Write file in worktree
    if (text.includes("WRITE_FILE:")) {
      const [filePart, contentPart] = text.split("WRITE_FILE:")[1].split("||");
      const filename = filePart.trim();
      const content = (contentPart ?? "").trim() + "\n";
      sendUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: `tc-${filename}`,
        title: `Edit ${filename}`,
        status: "in_progress",
      });
      writeFileSync(join(s.cwd, filename), content);
      sendUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Wrote ${filename}` },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    sendUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Echo: ${text}` },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
