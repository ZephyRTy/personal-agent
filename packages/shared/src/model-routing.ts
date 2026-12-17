import type { ExecutorConfig, PermissionLevel } from "./schemas.ts";

export type TaskRoutingCategory =
  | "backend_debug_test_audit"
  | "lightweight_text_doc"
  | "frontend_fullrepo_general";

export interface ModelRoutingCandidate {
  executorId: string;
  enabled: boolean;
  worktreeWrite: boolean;
  acceptsImages?: boolean;
  cooldownUntil?: string | null;
  configured?: boolean;
  verifiedLevel?: "verified" | "experimental" | "unverified";
}

export interface ModelRoutingDecision {
  executorId: string;
  category: TaskRoutingCategory | "brain_suggestion" | "attachment" | "image_attachment";
  reason: string;
  fallbackUsed: boolean;
}

const CODEX_PRIORITY_PATTERN =
  /(后端|服务端|并发|竞态|死锁|内存泄漏|oom|排障|排查|根因|疑难|崩溃|严格测试|回归测试|单元测试|集成测试|边界测试|安全审计|代码审查|独立审查|独立审计|跨模型|复核|数据库迁移|事务|索引优化|性能瓶颈|race condition|deadlock|memory leak|root cause|unit test|regression test|code review|security audit|backend)/i;

const LIGHTWEIGHT_TEXT_PATTERN =
  /(文案|翻译|润色|周报|日报|发布说明|changelog|release notes|对比.*方案|方案取舍|取舍对比|总结一下|起草.*邮件|写一段.*说明|写个.*脚本草稿)/i;

const REPO_INSPECTION_PATTERN =
  /(代码库|全仓|仓库|目录结构|源码|模块依赖|读取文件|看下代码|排查代码|修\s*bug|修复|重构|前端|界面|ui|样式|css|react|electron|组件)/i;

export function classifyTaskForRouting(
  text: string,
  permLevel: PermissionLevel
): { category: TaskRoutingCategory; preferredOrder: string[]; baseReason: string } {
  const t = text.trim();

  if (CODEX_PRIORITY_PATTERN.test(t)) {
    return {
      category: "backend_debug_test_audit",
      preferredOrder: ["codex-exec", "agy-acp"],
      baseReason: "核心后端/排障/测试/审计类任务优先分流至 Codex (GPT)",
    };
  }

  if (permLevel === "read_only" && LIGHTWEIGHT_TEXT_PATTERN.test(t) && !REPO_INSPECTION_PATTERN.test(t)) {
    return {
      category: "lightweight_text_doc",
      preferredOrder: ["direct-llm", "agy-acp", "codex-exec"],
      baseReason: "只读轻量文案/对比类任务优先分流至 DeepSeek",
    };
  }

  return {
    category: "frontend_fullrepo_general",
    preferredOrder: ["agy-acp", "codex-exec"],
    baseReason: "全仓分析/文档/前端与常规研发任务优先分流至 AGY (Gemini)",
  };
}

function unavailableReason(
  c: ModelRoutingCandidate | undefined,
  permLevel: PermissionLevel,
  nowMs: number,
  needsImages: boolean
): string | null {
  if (!c) return "未注册";
  if (!c.enabled) return "已禁用";
  if (c.configured === false) return "未配置";
  if (c.verifiedLevel === "unverified") return "尚未验证";
  if (permLevel === "worktree_write" && !c.worktreeWrite) return "不支持写入";
  if (needsImages && c.acceptsImages === false) return "所选模型不支持图片";
  if (c.cooldownUntil && Date.parse(c.cooldownUntil) > nowMs) return "处于限流冷却期";
  return null;
}

function executorLabel(id: string): string {
  if (id === "agy-acp") return "AGY (Gemini) [agy-acp]";
  if (id === "codex-exec") return "Codex (GPT) [codex-exec]";
  if (id === "direct-llm") return "DeepSeek [direct-llm]";
  return id;
}

/**
 * M2 Multi-model family routing policy (GPT / Gemini / DS).
 * Always honors explicit user override (caller should only invoke when no explicit executor was specified).
 * Respects `worktree_write` capability requirements and skips disabled or rate-limited executors.
 */
export function selectExecutorByPolicy(input: {
  text: string;
  permLevel: PermissionLevel;
  candidates: ModelRoutingCandidate[];
  defaultExecutorId?: string | null;
  suggestedExecutorId?: string | null;
  attachmentKind?: "text" | "image";
  nowMs?: number;
}): ModelRoutingDecision {
  const nowMs = input.nowMs ?? Date.now();
  const byId = new Map(input.candidates.map((c) => [c.executorId, c]));
  const policy = classifyTaskForRouting(input.text, input.permLevel);
  const needsImages = input.attachmentKind === "image";
  // Attachments have always preferred AGY, then Codex. Keep this order independent of keywords.
  const preferredOrder = input.attachmentKind ? ["agy-acp", "codex-exec"] : policy.preferredOrder;
  const suggestion = !input.attachmentKind && input.suggestedExecutorId && byId.has(input.suggestedExecutorId)
    ? input.suggestedExecutorId : null;
  const category: ModelRoutingDecision["category"] = input.attachmentKind
    ? needsImages ? "image_attachment" : "attachment"
    : suggestion ? "brain_suggestion" : policy.category;
  const baseReason = input.attachmentKind
    ? `${needsImages ? "图片附件" : "文本附件"}自动分流，优先选择 ${executorLabel(preferredOrder[0])}`
    : suggestion ? `主脑建议派发给 ${executorLabel(suggestion)}` : policy.baseReason;

  // Build ordered preference list:
  // 1) policy preferred order (with optional brain suggestion promoted if valid)
  // 2) project default executor
  // 3) any remaining ready candidate
  const order: string[] = [];
  const pushUnique = (id?: string | null) => {
    if (id && !order.includes(id)) order.push(id);
  };

  pushUnique(suggestion);
  for (const id of preferredOrder) pushUnique(id);
  if (!input.attachmentKind) {
    pushUnique(input.defaultExecutorId);
    for (const c of input.candidates) pushUnique(c.executorId);
  }

  const skipped: string[] = [];
  for (const id of order) {
    const unavailable = unavailableReason(byId.get(id), input.permLevel, nowMs, needsImages);
    if (unavailable) {
      skipped.push(`${executorLabel(id)} ${unavailable}`);
      continue;
    }
    return {
      executorId: id,
      category,
      reason: skipped.length
        ? `${baseReason}。${skipped.join("，")}，自动降级至 ${executorLabel(id)}`
        : baseReason,
      fallbackUsed: skipped.length > 0,
    };
  }

  if (input.attachmentKind) {
    throw new Error(`没有可用的附件执行器。${skipped.join("，")}。请启用 AGY 或 Codex 后再发送附件`);
  }
  // Preserve the existing last-resort default for non-attachment requests.
  const fallbackId = input.defaultExecutorId || preferredOrder[0] || "agy-acp";
  return {
    executorId: fallbackId,
    category,
    reason: `${baseReason}。${skipped.join("，")}，当前无空闲候选，回退至 ${executorLabel(fallbackId)}`,
    fallbackUsed: true,
  };
}

export function pickHandoffCandidates(input: {
  currentExecutorId?: string | null;
  permLevel: PermissionLevel;
  executors: ExecutorConfig[];
  nowMs?: number;
}): ExecutorConfig[] {
  const nowMs = input.nowMs ?? Date.now();
  return input.executors.filter((ex) => {
    if (!ex.enabled) return false;
    // WP-06 (E2): Do not offer unverified/deferred adapters as automatic handoff candidates
    if (ex.capabilities.verifiedLevel === "unverified") return false;
    if (ex.executorId === input.currentExecutorId) return false;
    if (input.permLevel === "worktree_write" && !ex.capabilities.worktreeWrite) return false;
    if (ex.cooldownUntil && Date.parse(ex.cooldownUntil) > nowMs) return false;
    // Skip unconfigured direct-llm
    if (ex.executorId === "direct-llm") {
      const key = typeof ex.config?.apiKey === "string" ? ex.config.apiKey.trim() : "";
      if (!key) return false;
    }
    return true;
  });
}
