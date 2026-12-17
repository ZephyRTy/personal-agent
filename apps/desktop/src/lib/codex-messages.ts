import type { CodexMessage } from "@personal-agent/shared";

// HTTP refreshes can race the live stream. An item snapshot replaces its
// earlier revision even when completion corrects or shortens the text.
export function mergeCodexMessages(saved: CodexMessage[] = [], live: CodexMessage[] = []) {
  const items = new Map(saved.map(message => [message.index, message]));
  for (const message of live) {
    if ((items.get(message.index)?.revision ?? 0) < message.revision) {
      items.set(message.index, message);
    }
  }
  return [...items.values()].sort((a, b) => a.index - b.index);
}
