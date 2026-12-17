import type { RunOptions } from "@personal-agent/shared";

export const runOptionFields = [
  { key: "shadow", label: "影子监督", note: "由只读主脑分析异常进度，可能产生额外模型用量。" },
  { key: "kernel", label: "TaskKernel 调度", note: "试用功能，仅用于新任务的调度裁决。" },
] as const;

export function writeRunDefault(storage: Pick<Storage, "setItem">, key: keyof RunOptions, enabled: boolean) {
  storage.setItem("harness.run." + key, enabled ? "1" : "0");
}

export function readRunDefaults(storage: Pick<Storage, "getItem">): RunOptions {
  return {
    shadow: storage.getItem("harness.run.shadow") === "1",
    kernel: storage.getItem("harness.run.kernel") === "1",
  };
}

export function snapshotOptions(defaults: RunOptions, overrides: Partial<RunOptions>): RunOptions {
  return {
    shadow: overrides.shadow ?? defaults.shadow,
    kernel: overrides.kernel ?? defaults.kernel,
  };
}

export const partSeparator = "\n---\n";

export function dispatchParts(text: string, split: boolean, options: RunOptions) {
  const parts = split ? text.split(/^---[ \t]*\r?$/m).map(s => s.trim()).filter(Boolean) : [text];
  return parts.map(text => ({ text, runOptions: { ...options } }));
}
