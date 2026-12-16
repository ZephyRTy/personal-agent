import type { ApprovalPolicy, PermissionLevel } from "./schemas.ts";

function normalizePosixPath(input: string): string {
  const isAbs = input.startsWith("/");
  const parts = input.replace(/\\/g, "/").split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  return (isAbs ? "/" : "") + stack.join("/");
}

export interface ApprovalEvaluationInput {
  policy: ApprovalPolicy;
  permLevel: PermissionLevel;
  isGitRepo: boolean;
  worktreePath?: string | null;
  toolName: string;
  toolSummary: string;
  toolArgs: Record<string, unknown>;
  taskAllowPatterns?: Set<string>;
  directProposal?: boolean;
  isWorkspacePath?: (path: string) => boolean;
}

export interface ApprovalEvaluationResult {
  decision: "auto_allow" | "require_user" | "auto_deny";
  reason: string;
  matchedRule?: string;
  /** Stable key used when user clicks "allow_for_task" so similar safe calls match within this task only */
  patternKey: string;
}

export const WRITE_TOOL_NAME_PATTERN =
  /(write|edit|patch|apply|create_file|delete_file|remove_file|rename|move|mkdir|file_change|filechange)/i;

const READ_ONLY_TOOL_NAME_PATTERN =
  /^(read|read_file|view_file|list_dir|find|grep|search|glob|ls|cat|head|tail|stat|inspect)/i;

const SHELL_TOOL_NAME_PATTERN =
  /(shell|bash|zsh|exec|command|terminal|run_command|commandexecution)/i;

/**
 * Hard high-risk command blacklist (intercepted even in `auto_workspace`).
 * Never auto-approves destructive, remote-mutating, privilege-escalating, or out-of-workspace operations.
 */
const HIGH_RISK_COMMAND_RULES: Array<{ rule: string; pattern: RegExp }> = [
  { rule: "git_push", pattern: /\bgit\s+(?:-[^\s]+\s+)*push\b/i },
  { rule: "git_force_reset", pattern: /\bgit\s+(?:-[^\s]+\s+)*(?:reset\s+--hard|clean\s+-[^\s]*f[^\s]*d|branch\s+-D\s+(?:main|master)\b)/i },
  { rule: "privilege_escalation", pattern: /(?:^|[;&|]\s*)(?:sudo|su|doas)\b/i },
  { rule: "destructive_rm", pattern: /\brm\s+[^\n]*-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\b[^\n]*(?:\s+\/(?:\s|$|\*)|\s+~(?:\/|\s|$)|\s+\.\.(?:\/|\s|$))/i },
  { rule: "disk_or_system_mutation", pattern: /\b(?:mkfs|dd\s+if=|fdisk|diskutil\s+erase|shutdown|reboot|launchctl|killall)\b/i },
  { rule: "package_publish", pattern: /\b(?:npm|pnpm|yarn)\s+publish\b/i },
  { rule: "global_package_install", pattern: /\b(?:npm|pnpm)\s+(?:i|install|add)\s+(?:[^\n]*\s)?(?:-g|--global)\b|\bbrew\s+(?:install|uninstall|upgrade)\b/i },
  { rule: "remote_network_write", pattern: /\b(?:curl|wget)\b[^\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s*(?:POST|PUT|PATCH|DELETE)|-d\s|--data|--upload-file|\|\s*(?:sh|bash|zsh)\b)/i },
  { rule: "sensitive_system_path", pattern: /(?:~\/\.ssh|~\/\.aws|~\/\.gnupg|\/etc\/|\/System\/|\/Library\/Launch)/i },
];

const READ_ONLY_SHELL_SAFE_PREFIX =
  /^(?:ls|pwd|cat|head|tail|wc|rg|grep|find|which|echo|git\s+(?:status|diff|log|show|branch|rev-parse))\b/i;

// Narrow grammar for common directory inspections. Only literal stderr disposal is allowed.
function directoryInspection(cmd: string) {
  if (/[\r\n]/.test(cmd)) return false;
  if (/^git status(?: -s| --short)?$/.test(cmd)) return true;
  const listing = cmd.replace(/^git status(?: -s| --short)? && /, "");
  return /^ls(?: -[alh]+)?(?: (?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\/?)?(?: 2>\/dev\/null)?(?: \|\| true)?$/.test(listing);
}

const SHELL_WRITE_METACHARS = /(?:>>?|<<|\btee\b|\bsed\s+-i\b|\bmv\b|\bcp\b|\brm\b|\bmkdir\b|\btouch\b|\bchmod\b|\bchown\b|\bgit\s+(?:add|commit|checkout|switch|reset|merge|rebase|push|pull)\b)/i;

/**
 * Enforces safety ceilings on approvalPolicy:
 * - Non-Git directories cannot use `auto_workspace` or `full_auto` (capped at `on_request`).
 * - Read-only tasks never gain write privileges regardless of policy.
 */
export function narrowApprovalPolicy(
  policies: Array<ApprovalPolicy | null | undefined>
): ApprovalPolicy | undefined {
  const rank: Record<ApprovalPolicy, number> = {
    strict: 0,
    on_request: 1,
    auto_workspace: 2,
    full_auto: 3,
  };
  let strictest: ApprovalPolicy | undefined;
  for (const p of policies) {
    if (!p) continue;
    if (!strictest || rank[p] < rank[strictest]) {
      strictest = p;
    }
  }
  return strictest;
}

// Native permission bypass belongs only to isolated development.
export function approvalForDelivery(policy: ApprovalPolicy, direct: boolean): ApprovalPolicy {
  return direct && policy === "full_auto" ? "auto_workspace" : policy;
}

export function resolveEffectiveApprovalPolicy(input: {
  directProposal?: boolean;
  requested?: ApprovalPolicy | null;
  taskPolicy?: ApprovalPolicy | null;
  projectPolicy?: ApprovalPolicy | null;
  globalPolicy?: ApprovalPolicy | null;
  isGitRepo: boolean;
}): ApprovalPolicy {
  const chosen =
    input.requested ?? input.taskPolicy ?? input.projectPolicy ?? input.globalPolicy ?? "on_request";
  if (!input.isGitRepo && (chosen === "auto_workspace" || chosen === "full_auto")) {
    return "on_request";
  }
  return approvalForDelivery(chosen, !!input.directProposal);
}

function extractCommandString(toolSummary: string, toolArgs: Record<string, unknown>): string {
  const direct =
    (typeof toolArgs.command === "string" && toolArgs.command) ||
    (Array.isArray(toolArgs.command) ? toolArgs.command.map(String).join(" ") : "") ||
    (typeof toolArgs.cmd === "string" && toolArgs.cmd) ||
    (Array.isArray(toolArgs.argv) ? toolArgs.argv.map(String).join(" ") : "") ||
    (typeof toolArgs.CommandLine === "string" && toolArgs.CommandLine) ||
    (typeof toolArgs.commandLine === "string" && toolArgs.commandLine) ||
    "";
  return (direct || toolSummary || "").trim();
}

function extractCandidatePaths(toolArgs: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of ["path", "filePath", "file_path", "targetPath", "cwd", "grantRoot", "dir", "directory", "TargetFile", "AbsolutePath", "Cwd", "DirectoryPath", "Path", "source", "destination", "newPath", "oldPath"]) {
    const val = toolArgs[key];
    if (typeof val === "string" && val.trim()) paths.push(val.trim());
  }
  if (Array.isArray(toolArgs.paths)) {
    for (const p of toolArgs.paths) {
      if (typeof p === "string" && p.trim()) paths.push(p.trim());
    }
  }
  return paths;
}

function isPathOutsideWorkspace(candidatePath: string, worktreePath: string): boolean {
  if (/^(?:~|\$|[a-zA-Z]:|file:)/.test(candidatePath)) return true;
  const cleanRoot = normalizePosixPath(worktreePath).replace(/\/+$/, "");
  const cleanCandidate = candidatePath.startsWith("/")
    ? normalizePosixPath(candidatePath)
    : normalizePosixPath(`${cleanRoot}/${candidatePath}`);
  if (cleanCandidate === cleanRoot) return false;
  return !cleanCandidate.startsWith(`${cleanRoot}/`);
}

// Parse a small subset of shell syntax. Keep quoted search expressions intact,
// and require confirmation if any stage or expansion is ambiguous.
function commandStages(raw: string): string[][] | null {
  if (/[\n\r$\x60]/.test(raw)) return null;
  const stages: string[][] = [[]];
  let rest = raw.trim();
  while (rest) {
    const token = /^(?:2>\s*\/dev\/null(?=\s|$)|&&|\|\||\||"(?:[^"\\]|\\[^"\\])*"|'[^']*'|[^\s"';&|<>\\(){}]+)/.exec(rest)?.[0];
    if (!token) return null;
    rest = rest.slice(token.length);
    const stage = stages[stages.length-1];
    if (token === "||") return stage.length && rest.trim() === "true" ? stages : null;
    if (token === "&&" || token === "|") {
      if (!stage.length) return null;
      stages.push([]);
    } else {
      if (rest && !/^[\s|&]/.test(rest)) return null;
      if (!token.startsWith("2>")) stage.push(token.replace(/^(['"])(.*)\1$/, "$2"));
    }
    rest = rest.trimStart();
  }
  return stages;
}

// Only skip a verified pattern operand. Unknown options may consume the
// next argument, so never guess which remaining operand is a search path.
function searchPaths(program: string, args: string[]): string[] | null {
  let pattern = false;
  let positional = false;
  let options = true;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (options && a === "--") { options = false; continue; }
    if (options && a.startsWith("-") && a !== "-") {
      // -r is recursive in grep but consumes a replacement in ripgrep.
      if (program === "rg" && /^-[^-]*[rR]/.test(a)) return null;
      if (program === "grep" && (/^-[^-]*[gTtR]/.test(a) || a === "--files")) return null;
      if (a === "--files") {
        if (pattern) return null;
        pattern = true; // All operands in file listing mode are paths.
      } else if (a === "-e" || a === "--regexp") {
        if (positional) return null;
        if (++i >= args.length) return null;
        pattern = true;
      } else if (/^--regexp=/.test(a)) {
        if (positional) return null;
        pattern = true;
      } else if (/^(?:-[gABCmtT]|--(?:glob|iglob|type|type-not|max-count|context|after-context|before-context|max-depth))$/.test(a)) {
        if (++i >= args.length || args[i].startsWith("-")) return null;
      } else if (!/^-(?:[niFHwvlchsorREaIxNUS]+|[ABCm]\d+)$/.test(a) &&
                 !/^--(?:hidden|no-ignore|line-number|ignore-case|fixed-strings|smart-case|files-with-matches|no-heading|heading|word-regexp|stats|json|count|column|vimgrep|no-filename|with-filename|multiline|pcre2|glob=.+|type=.+|color=(?:never|auto|always))$/.test(a)) {
        return null;
      }
    } else if (!pattern) {
      positional = true;
      pattern = true;
    } else {
      paths.push(a);
    }
  }
  return pattern ? paths : null;
}

function routineCommand(raw: string, root: string, checkPath?: (path: string) => boolean): boolean {
  const stages = commandStages(raw);
  if (!stages) return false;
  return stages.every(words => {
    const text = words.join(" ");
    const args = words.slice(1);
    const search = words[0] === "rg" || words[0] === "grep";
    const paths = search ? searchPaths(words[0], args) : args;
    if (!paths) return false;
    for (const arg of paths) {
      const path = search ? arg : arg.replace(/^--?[\w-]+=/,"");
      if (/^-[a-zA-Z]+(?:\/|\.\.\/)/.test(path)) return false;
      if (/^~|(?:^|\/)\.\.(?:\/|$)/.test(path) || isPathOutsideWorkspace(path,root) || (checkPath && !checkPath(path))) return false;
    }
    if (args.some(a => /^(?:--(?:outDir|outFile|outputFile|output-dir|cache-dir|build-dir|target-dir|rootDir)|--(?:require|import|loader|eval|script-shell|config|exec|pre|ext-diff|textconv))(?:=|$)/i.test(a))) return false;
    if (/(?:^|\s)(?:--(?:output|pre|exec|ext-diff|textconv|open-files-in-pager|upload-pack|config|prefix|cwd|directory|git-dir|work-tree|paginate|format-command|help)|-(?:exec|execdir|delete|ok|okdir|fprint|fprint0|fprintf|fls|files0-from))(?:=|\s|$)/i.test(text)) return false;
    switch (words[0]) {
      case "git":
        if (args[0] === "worktree") return args[1] === "list" && args.slice(2).every(a => /^(--porcelain|--verbose|-v|-z)$/.test(a));
        if (args[0] === "branch") return args.slice(1).every(a => /^(?:-[arvl]+|--(?:all|list|show-current|remotes|verbose))$/.test(a));
        return /^(?:status|diff|log|show|rev-parse|ls-files|ls-tree|grep|blame|describe|shortlog|rev-list)$/.test(args[0] ?? "") &&
          !args.some(a => /^(?:--no-index|--output|--ext-diff|--textconv|--open-files-in-pager|-O)/.test(a));
      case "npm": case "pnpm": case "yarn": case "bun":
        if (args[0] === "--workspace" && args[1]) args.splice(0,2);
        return /^(?:run(?:-script)? )?(?:test|build|typecheck|type-check|lint|check|verify)(?::[\w-]+)*(?: |$)/.test(args.join(" ")) &&
          !args.some(a => /^(?:--(?:script-shell|prefix|cwd|config|dir|global)|-[Cg])/.test(a));
      case "tsc": case "vitest": case "jest": case "pytest": return true;
      case "node": return args[0] === "--test";
      case "go": case "cargo": return /^(test|check|build)$/.test(args[0] ?? "");
      case "sed": return args[0] === "-n" && /^\d+(?:,\d+)?p$/.test(args[1] ?? "");
      case "sort": return !args.some(a => /^-\w*o|^--(?:compress-program|output)/.test(a));
      case "rg": case "grep": case "find": case "ls": case "pwd": case "wc":
      case "cat": case "head": case "tail": case "which": case "stat": case "echo":
        return true;
      default: return false;
    }
  });
}

export function buildApprovalPatternKey(
  toolName: string,
  toolSummary: string,
  toolArgs: Record<string, unknown>
): string {
  const normalizedTool = toolName.trim().toLowerCase() || "tool";
  if (SHELL_TOOL_NAME_PATTERN.test(normalizedTool)) {
    const cmd = extractCommandString(toolSummary, toolArgs);
    const tokens = cmd.split(/\s+/).filter(Boolean);
    const prefix = tokens.slice(0, Math.min(2, tokens.length)).join(" ").toLowerCase();
    return prefix ? `cmd:${prefix}` : `tool:${normalizedTool}`;
  }
  return `tool:${normalizedTool}`;
}

export function matchHighRiskBlacklist(
  toolName: string,
  toolSummary: string,
  toolArgs: Record<string, unknown>,
  worktreePath?: string | null
): { hit: boolean; rule?: string; reason?: string } {
  const cmd = extractCommandString(toolSummary, toolArgs);

  // 1. Check explicit path arguments escaping the task workspace
  if (worktreePath) {
    for (const p of extractCandidatePaths(toolArgs)) {
      if (isPathOutsideWorkspace(p, worktreePath)) {
        return {
          hit: true,
          rule: "outside_workspace_path",
          reason: `目标路径超出任务工作区范围（${p}）`,
        };
      }
    }
  }

  // 2. Check high-risk command patterns
  const haystack = `${toolName} ${cmd}`.trim();
  for (const item of HIGH_RISK_COMMAND_RULES) {
    if (item.pattern.test(haystack)) {
      return {
        hit: true,
        rule: item.rule,
        reason: `命中高危命令拦截规则（${item.rule}）`,
      };
    }
  }

  // 3. Detect explicit out-of-workspace absolute path in shell command
  if (worktreePath && SHELL_TOOL_NAME_PATTERN.test(toolName)) {
    const absPaths = cmd.match(/(?:^|\s)(\/(?:Users|etc|var|opt|System|Library|root|home)\/[^\s'"]+)/g) ?? [];
    for (const rawMatch of absPaths) {
      const candidate = rawMatch.trim();
      if (isPathOutsideWorkspace(candidate, worktreePath)) {
        return {
          hit: true,
          rule: "outside_workspace_command_path",
          reason: `命令涉及任务工作区外路径（${candidate}）`,
        };
      }
    }
  }

  return { hit: false };
}

/**
 * Evaluates an incoming tool permission request against:
 * 1) read_only ceiling (always fail-closed for writes),
 * 2) hard high-risk blacklist (always intercepts),
 * 3) per-task "allow_for_task" pattern ledger,
 * 4) active approvalPolicy (`strict` | `on_request` | `auto_workspace` | `full_auto`).
 */
export function evaluateApprovalByPolicy(input: ApprovalEvaluationInput): ApprovalEvaluationResult {
  const patternKey = buildApprovalPatternKey(input.toolName, input.toolSummary, input.toolArgs);
  const isWriteTool = WRITE_TOOL_NAME_PATTERN.test(input.toolName);
  const isShellTool = SHELL_TOOL_NAME_PATTERN.test(input.toolName);
  const isReadOnlyTool = READ_ONLY_TOOL_NAME_PATTERN.test(input.toolName) && !isWriteTool && !isShellTool;
  const cmd = extractCommandString(input.toolSummary, input.toolArgs);

  const complexShell = isShellTool && !directoryInspection(cmd) && (!READ_ONLY_SHELL_SAFE_PREFIX.test(cmd) ||
        SHELL_WRITE_METACHARS.test(cmd) || /[;&\x60$\n\r<>]|\|\||\|\s*(?!\s*(?:rg|grep|head|tail|wc|sort)\b)|\s-(?:exec|delete|execdir|ok|fprint)\b|--(?:output|pre|exec|ext-diff)(?:=|\s|$)/.test(cmd));

  // Layer 1: B03 read_only ceiling — never allow file edits or mutating shell commands
  if (input.permLevel === "read_only") {
    if (isWriteTool) {
      return {
        decision: "auto_deny",
        reason: "当前任务为只读模式，已自动拒绝文件写入操作",
        matchedRule: "read_only_write_blocked",
        patternKey,
      };
    }
    if (complexShell) {
      return {
        decision: "auto_deny",
        reason: "当前任务为只读模式，已自动拒绝可能产生写入副作用的命令",
        matchedRule: "read_only_shell_blocked",
        patternKey,
      };
    }
  }

  // Layer 2: Hard high-risk blacklist — ALWAYS requires explicit human confirmation
  const blacklist = matchHighRiskBlacklist(input.toolName, input.toolSummary, input.toolArgs, input.worktreePath);
  if (blacklist.hit) {
    return {
      decision: "require_user",
      reason: blacklist.reason ?? "命中高危操作黑名单，需要你人工确认",
      matchedRule: blacklist.rule,
      patternKey,
    };
  }

  // Same workspace contract for both delivery modes. Check before legacy
  // direct defaults and prefix grants so a prior grant cannot expand the scope.
  if (approvalForDelivery(input.policy, !!input.directProposal) === "auto_workspace" && input.permLevel === "worktree_write" && input.isGitRepo) {
    const root = input.worktreePath;
    const paths = extractCandidatePaths(input.toolArgs);
    const outside = !root || paths.some(p => input.isWorkspacePath && !input.isWorkspacePath(p));
    const hasTarget = paths.some(path => path !== input.toolArgs.cwd && path !== input.toolArgs.Cwd);
    const destructive = /delete|remove|unlink|rename|move/i.test(input.toolName) ||
      /^(?:delete|remove|unlink|rename|move)$/i.test(String(input.toolArgs.operation ?? input.toolArgs.action ?? "")) ||
      paths.some(path => /(?:^|\/)\.git(?:\/|$)/i.test(path) && isWriteTool);
    const allowed = !outside && !destructive && (isShellTool
      ? routineCommand(cmd, root, input.isWorkspacePath)
      : isReadOnlyTool || (isWriteTool && hasTarget));
    return allowed
      ? {decision:"auto_allow", reason:"工作区自动审批通过", matchedRule:"policy_auto_workspace", patternKey}
      : {decision:"require_user", reason: outside ? "目标路径超出工作区或无法确认其归属"
          : destructive ? "删除、移动或修改 Git 元数据需要确认"
          : isShellTool ? "无法确认命令及其参数仅在工作区内执行常规操作"
          : "无法确认工具的操作范围或写入目标", matchedRule:"workspace_review", patternKey};
  }

  // Direct development journals edits through the host. A compound command
  // requires a separate decision, even if its prefix was previously approved.
  if (input.directProposal && (complexShell || isWriteTool)) {
    return {decision:"require_user", reason:"直接开发中请确认原目录操作", matchedRule:"direct_confirmation", patternKey};
  }
  if (isShellTool && (input.directProposal || input.permLevel === "read_only")) {
    if (directoryInspection(cmd) && input.policy !== "strict" && input.worktreePath &&
        /^(?:ls(?: -[alh]+)?|git status(?: -s| --short)?)$/.test(cmd)) {
      return {decision:"auto_allow", reason:"当前目录只读检查", matchedRule:"directory_inspection",patternKey};
    }
    // A previously allowed command prefix must not authorize arbitrary paths or shell syntax.
    if (input.policy === "strict" || /(?:^|\s)(?:\/|~|\.\.)|[|&;<>\x60$]|(?:^|\s)--/.test(cmd)) {
      return {decision:"require_user", reason:"请确认本次查询的范围和参数", patternKey};
    }
  }

  // Layer 3: Task-scoped "allow_for_task" previously approved by the user
  if (input.taskAllowPatterns?.has(patternKey)) {
    return {
      decision: "auto_allow",
      reason: `已按本任务同类放行规则自动通过（${patternKey}）`,
      matchedRule: "task_allow_pattern",
      patternKey,
    };
  }

  // Layer 4: Effective approval policy (respect non-Git ceiling)
  const effectivePolicy = resolveEffectiveApprovalPolicy({
    requested: input.policy,
    isGitRepo: input.isGitRepo,
  });

  if (effectivePolicy === "strict") {
    if (isReadOnlyTool) {
      return {
        decision: "auto_allow",
        reason: "只读工具调用自动通过",
        matchedRule: "read_only_tool",
        patternKey,
      };
    }
    return {
      decision: "require_user",
      reason: "每步确认模式：写文件与命令执行均需确认",
      matchedRule: "policy_strict",
      patternKey,
    };
  }

  if (effectivePolicy === "on_request") {
    if (isReadOnlyTool) {
      return {
        decision: "auto_allow",
        reason: "只读工具调用自动通过",
        matchedRule: "read_only_tool",
        patternKey,
      };
    }
    if (isWriteTool && input.isGitRepo && input.worktreePath) {
      return {
        decision: "auto_allow",
        reason: "高风险确认模式：独立 Worktree 内文件编辑自动通过",
        matchedRule: "on_request_worktree_edit",
        patternKey,
      };
    }
    return {
      decision: "require_user",
      reason: "高风险确认模式：命令执行或敏感操作需你确认",
      matchedRule: "policy_on_request",
      patternKey,
    };
  }

  // `auto_workspace` (or `full_auto` if any callback still reaches Harness):
  // Blacklist already passed above -> auto-approve safe workspace operations with full audit record
  return {
    decision: "auto_allow",
    reason:
      effectivePolicy === "full_auto"
        ? "完全自动模式：隔离沙箱内安全操作自动通过"
        : "工作区自动审批通过",
    matchedRule: effectivePolicy === "full_auto" ? "policy_full_auto" : "policy_auto_workspace",
    patternKey,
  };
}
