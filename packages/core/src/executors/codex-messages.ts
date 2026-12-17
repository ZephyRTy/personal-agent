import type { ExecutorRunRequest } from "./types.ts";

interface Message {
  id?: string;
  index: number;
  revision: number;
  text: string;
  phase?: string;
  complete: boolean;
}

// An item is one Markdown document. Completion is an authoritative snapshot,
// while the text channel still carries incremental bytes for draft consumers.
export function codexMessages(onStream: ExecutorRunRequest["onStream"]) {
  const messages: Message[] = [];
  const byId = new Map<string, Message>();
  let current: Message | undefined;

  function get(id?: string, phase?: string, started = false) {
    let message = id ? byId.get(id) : undefined;
    if (!message && !started && current && (!id || !current.id)) {
      message = current;
    }
    if (!message) {
      message = { index: messages.length, revision: 0, text: "", complete: false };
      messages.push(message);
    }
    if (id) {
      message.id = id;
      byId.set(id, message);
    }
    if (phase) message.phase = phase;
    if (!message.complete) current = message;
    return message;
  }

  function emit(message: Message, delta: string) {
    const progress = message.complete && message.phase === "commentary";
    onStream({
      channel: progress ? "progress" : "text",
      data: { text: progress ? message.text : delta },
      codexMessage: {
        index: message.index, revision: ++message.revision, text: message.text, complete: message.complete,
      },
    });
  }

  return {
    boundary() {
      // Older servers omit itemId. Do not glue anonymous output across actions.
      current = undefined;
    },
    start(id?: string, phase?: string) {
      get(id, phase, true);
    },
    delta(id: string | undefined, text: string) {
      if (!text) return;
      const message = get(id);
      if (message.complete) return;
      message.text += text;
      emit(message, text);
    },
    finish(id: string | undefined, phase: string | undefined, text: string) {
      const message = get(id, phase);
      if (message.complete) return;
      const previous = message.text;
      if (text.trim()) message.text = text;
      message.complete = true;
      if (current === message) current = undefined;
      if (message.text) emit(message, message.text.startsWith(previous) ? message.text.slice(previous.length) : "");
    },
    summary() {
      const answer = messages.findLast(m => m.phase === "final_answer" && m.text.trim())
        ?? messages.findLast(m => m.phase !== "commentary" && m.text.trim());
      return answer?.text.trim() ?? "";
    },
    hasProgress() {
      return messages.some(m => m.phase === "commentary");
    },
  };
}
