const aliases = new Map([
  ["agy", "agy-acp"],
  ["agy-acp", "agy-acp"],
  ["codex", "codex-exec"],
  ["codex-exec", "codex-exec"],
  ["deepseek", "direct-llm"],
  ["direct-llm", "direct-llm"],
  ["opencode", "opencode-acp"],
  ["opencode-acp", "opencode-acp"],
]);

export function executorForAlias(name: string): string | undefined {
  return aliases.get(name.toLowerCase());
}

// Require a delegation verb at the start of a request or clause. A mention in
// "检查 Codex CLI" or a negative instruction like "不要用 Codex" is not a choice.
const delegation = /^(?:(?:请|麻烦|帮我|帮忙|直接|这次|先|再|只)\s*)*(?:让|用|使用|调用|交给|派给|由|改用|换成|切换到|(?:please\s+)?(?:use|ask)\s+)\s*`?@?([a-z][a-z0-9_-]*)`?/i;

export function detectExecutorDirective(text: string): string | undefined {
  for (const anchor of text.matchAll(/(?:^|\s)@([a-z][a-z0-9_-]*)(?=\s|$)/gi)) {
    const explicit = executorForAlias(anchor[1]);
    if (explicit) return explicit;
  }

  for (const part of text.split(/[，,。；;！!\n]/)) {
    const clause = part.trim();
    const match = delegation.exec(clause);
    if (!match) continue;
    const executor = executorForAlias(match[1]);
    if (!executor) continue;
    const rest = clause.slice(match[0].length).trimStart();
    if (/^(?:的|是否|吗|和|或|还是|与|、|[./])/.test(rest)) continue;
    return executor;
  }
  return undefined;
}
