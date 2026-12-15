import type { VerificationStatus } from "./schemas.ts";

export type VerifyKind = "typecheck" | "test" | "build" | "custom";

/**
 * Flags that query help/version/config or only list/dry-run without actually executing checks.
 * Presence of ANY of these forces classification to `custom` so they can never be reported as "测试已通过".
 */
const NON_EXEC_FLAGS = new Set([
  "-h",
  "--help",
  "-?",
  "help",
  "-v",
  "-V",
  "--version",
  "--usage",
  "--dry-run",
  "-n",
  "--list",
  "-list",
  "--list-tests",
  "--listtests",
  "--list-files-only",
  "--listfilesonly",
  "--collect-only",
  "--co",
  "--show-config",
  "--showconfig",
  "--print-config",
  "--init",
  "--all",
  "--no-run",
  "--check-only",
  "--describe",
  "--explain",
  "-e",
  "--eval",
  "-p",
  "--print",
  "-c",
  "--check",
]);

/** Only these package-manager flags are allowed before `--` on `npm/pnpm/yarn` invocations. */
const ALLOWED_PM_PRE_FLAGS = new Set(["-s", "--silent", "--if-present", "--workspace", "--workspaces", "--filter"]);

function hasNonExecFlag(tokens: string[]): boolean {
  for (const raw of tokens) {
    const base = raw.split("=")[0].toLowerCase();
    if (NON_EXEC_FLAGS.has(base)) return true;
  }
  return false;
}

function classifyPackageManagerArgs(rest: string[]): boolean {
  const sepIdx = rest.indexOf("--");
  const preTokens = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
  const postTokens = sepIdx >= 0 ? rest.slice(sepIdx + 1) : [];

  if (hasNonExecFlag(preTokens) || hasNonExecFlag(postTokens)) return false;

  // Reject any unknown `-...` flag passed directly to npm/pnpm/yarn before `--`
  for (let i = 0; i < preTokens.length; i++) {
    const tok = preTokens[i];
    if (tok.startsWith("-")) {
      const flagName = tok.split("=")[0].toLowerCase();
      if (!ALLOWED_PM_PRE_FLAGS.has(flagName)) return false;
      // Consume value argument for `--workspace <pkg>` / `--filter <pkg>`
      if ((flagName === "--workspace" || flagName === "--filter") && !tok.includes("=") && i + 1 < preTokens.length) {
        i += 1;
      }
    } else {
      // Unexpected bare positional arg before `--` (e.g. `npm test help`) -> treat as custom
      return false;
    }
  }
  return true;
}

/**
 * M1-04 Strict Verification Command Classifier:
 * Only assigns `test` / `typecheck` / `build` to unambiguous direct invocations without shell chaining
 * or query/help/version/list/dry-run flags. Anything ambiguous falls back safely to `custom`.
 */
export function classifyVerifyCommand(command: string): VerifyKind {
  const trimmed = command.trim();
  if (!trimmed) return "custom";

  // Reject shell chaining, pipes, redirection, command substitution, quotes, escapes, or multiline scripts
  if (/[;&|><`\n"'\\]|\$\(/.test(trimmed)) {
    return "custom";
  }

  const tokens = trimmed.split(/\s+/);
  if (tokens.length === 0 || hasNonExecFlag(tokens.slice(1))) {
    return "custom";
  }

  const [t0, t1, t2] = tokens.map((t) => t.toLowerCase());

  // 1. Package managers: npm / pnpm / yarn (also supports leading allowed flags such as `--workspace <pkg>`)
  if (t0 === "npm" || t0 === "pnpm" || t0 === "yarn") {
    let idx = 1;
    while (idx < tokens.length && tokens[idx].startsWith("-")) {
      const flagName = tokens[idx].split("=")[0].toLowerCase();
      if (!ALLOWED_PM_PRE_FLAGS.has(flagName)) return "custom";
      if ((flagName === "--workspace" || flagName === "--filter") && !tokens[idx].includes("=") && idx + 1 < tokens.length) {
        idx += 2;
      } else {
        idx += 1;
      }
    }
    const sub1 = tokens[idx]?.toLowerCase();
    const sub2 = tokens[idx + 1]?.toLowerCase();
    if (sub1 === "test" && classifyPackageManagerArgs(tokens.slice(idx + 1))) return "test";
    if (sub1 === "typecheck" && (t0 === "pnpm" || t0 === "yarn") && classifyPackageManagerArgs(tokens.slice(idx + 1))) {
      return "typecheck";
    }
    if (sub1 === "build" && (t0 === "pnpm" || t0 === "yarn") && classifyPackageManagerArgs(tokens.slice(idx + 1))) {
      return "build";
    }
    if (sub1 === "run" && sub2) {
      if (sub2 === "test" && classifyPackageManagerArgs(tokens.slice(idx + 2))) return "test";
      if (sub2 === "typecheck" && classifyPackageManagerArgs(tokens.slice(idx + 2))) return "typecheck";
      if (sub2 === "build" && classifyPackageManagerArgs(tokens.slice(idx + 2))) return "build";
    }
    return "custom";
  }

  // 2. Direct test runners
  if (t0 === "node" && tokens.slice(1).includes("--test")) {
    return "test";
  }
  if (t0 === "pytest" || t0 === "jest") return "test";
  if (t0 === "npx" && (t1 === "jest" || (t1 === "vitest" && (t2 === "run" || tokens.includes("--run"))))) {
    return "test";
  }
  if (t0 === "vitest" && (t1 === "run" || tokens.includes("--run"))) return "test";
  if ((t0 === "go" || t0 === "cargo") && t1 === "test") return "test";

  // 3. Direct typecheckers
  if (t0 === "tsc" || (t0 === "npx" && t1 === "tsc") || t0 === "mypy" || t0 === "pyright") {
    return "typecheck";
  }
  if (t0 === "cargo" && t1 === "check") return "typecheck";

  // 4. Direct builders
  if ((t0 === "cargo" || t0 === "go" || t0 === "vite") && t1 === "build") return "build";
  if (t0 === "npx" && t1 === "vite" && t2 === "build") return "build";

  return "custom";
}

/**
 * M1-04 Honest Verification Label Formatter (shared between Core tests and Desktop UI):
 * - ONLY displays "测试已通过" when `status === "verified_pass"` AND `source === "harness_exec"` AND `kind === "test"`.
 * - Explicitly separates real harness command execution, custom commands, stale runs, and executor self-reports.
 */
export function formatVerificationLabel(
  status: VerificationStatus,
  evidence?: string | null,
  executorSelfReport?: string | null
): string {
  const sourceMatch = evidence?.match(/^source=(\w+)/m)?.[1];
  const kindMatch = evidence?.match(/^kind=(\w+)/m)?.[1];
  const cmdMatch = evidence?.match(/^command=(.+)$/m)?.[1]?.trim();
  const changedDuring = Boolean(evidence?.includes("校验期间工作区文件发生变化"));

  if (status === "verified_pass") {
    if (sourceMatch !== "harness_exec") {
      return "校验来源未确认（非工作台实测）";
    }
    if (kindMatch === "test") return "测试已通过";
    if (kindMatch === "typecheck") return "类型检查已通过（未运行单测）";
    if (kindMatch === "build") return "构建校验已通过（未运行单测）";
    if (cmdMatch) return `自定义命令已通过（${cmdMatch}）`;
    return "自定义校验已通过";
  }

  if (status === "failed") {
    if (kindMatch === "test") return "测试未通过，请查看详情";
    if (kindMatch === "typecheck") return "类型检查未通过，请查看详情";
    if (kindMatch === "build") return "构建校验未通过，请查看详情";
    return cmdMatch ? `自定义命令未通过（${cmdMatch}）` : "校验未通过，请查看详情";
  }

  if (changedDuring) return "校验期间文件有变化，请重新校验";
  if (executorSelfReport && executorSelfReport.trim()) {
    return "仅助理自述完成（尚未运行校验）";
  }
  return "尚未运行校验";
}
