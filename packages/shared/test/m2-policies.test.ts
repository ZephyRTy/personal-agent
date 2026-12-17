import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateApprovalByPolicy,
  normalizeCodexModelList,
  parseAgyModelsOutput,
  pickHandoffCandidates,
  resolveEffectiveApprovalPolicy,
  resolveWireModelAndEffort,
  resolveModelEffort,
  selectExecutorByPolicy,
} from "../src/index.ts";

test("M2 Model Catalog: parses real AGY models output and Codex model/list cleanly", () => {
  const agyOut = `
Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium           Gemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high           Gemini 4 Carbon (High)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
`;
  const agyModels = parseAgyModelsOutput(agyOut);
  const neon = agyModels.find((m) => m.id === "gemini-4-neon")!;
  assert.ok(neon);
  for (const strength of ["low", "medium", "high", "xhigh"]) {
    const id = neon.id + "-" + strength;
    assert.equal(resolveModelEffort(neon, id, "")?.id, strength);
    assert.equal(resolveWireModelAndEffort({ catalog: agyModels, fallbackModelId: id }).wireModelId, id);
  }
  assert.equal(resolveModelEffort(neon, "gemini-4-neon-low", "Medium")?.id, "medium");
  assert.equal(neon.displayName, "Gemini 4 Neon");
  assert.deepEqual(
    neon.efforts.map((e) => e.id),
    ["low", "medium", "high", "xhigh"]
  );
  const carbon = agyModels.find((m) => m.id === "gemini-4-carbon")!;
  assert.deepEqual(
    carbon.efforts.map((e) => e.id),
    ["low", "medium", "high"]
  );

  // Wire resolution for flat-variant AGY model
  const resolvedAgy = resolveWireModelAndEffort({
    catalog: agyModels,
    modelId: "gemini-4-neon",
    reasoningEffort: "xhigh",
  });
  assert.equal(resolvedAgy.wireModelId, "gemini-4-neon-xhigh");
  assert.equal(resolvedAgy.wireEffort, null);

  // Overriding effort on an already-suffixed saved defaultModel
  const overriddenAgy = resolveWireModelAndEffort({
    catalog: agyModels,
    modelId: "gemini-4-neon-low",
    reasoningEffort: "high",
  });
  assert.equal(overriddenAgy.wireModelId, "gemini-4-neon-high");

  // Codex model/list normalization & split wire params
  const codexModels = normalizeCodexModelList({
    data: [
      {
        id: "gpt-6.3-astra",
        model: "gpt-6.3-astra",
        displayName: "GPT-6.3-Astra",
        hidden: false,
        defaultReasoningEffort: "low",
        isDefault: false,
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Fast" },
          { reasoningEffort: "high", description: "Deep" },
        ],
      },
      {
        id: "gpt-6.2-sol",
        model: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        hidden: false,
        defaultReasoningEffort: "medium",
        isDefault: true,
        supportedReasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "medium" },
          { reasoningEffort: "high" },
        ],
      },
    ],
  });
  assert.equal(codexModels.length, 2);
  const sol = codexModels[1];
  assert.equal(resolveModelEffort(sol, sol.id)?.id, "medium");
  assert.equal(resolveModelEffort(sol, sol.id, "high")?.id, "high");
  assert.equal(resolveWireModelAndEffort({catalog: codexModels, fallbackModelId: sol.id}).wireEffort, "medium");
  const alias = { ...sol, id: "alias" };
  assert.equal(resolveModelEffort(alias, sol.id)?.id, "medium");
  const resolvedCodex = resolveWireModelAndEffort({
    catalog: codexModels,
    modelId: "gpt-6.3-astra",
    reasoningEffort: "high",
  });
  assert.equal(resolvedCodex.wireModelId, "gpt-6.3-astra");
  assert.equal(resolvedCodex.wireEffort, "high");
});

test("M2 Multi-Model Routing: GPT/Gemini/DS classification, write guards, and cooldown failover", () => {
  const now = Date.parse("2026-12-16T11:00:00Z");
  const candidates = [
    { executorId: "agy-acp", enabled: true, worktreeWrite: true },
    { executorId: "codex-exec", enabled: true, worktreeWrite: true },
    { executorId: "direct-llm", enabled: true, worktreeWrite: false, configured: true },
  ];

  const backendBug = selectExecutorByPolicy({
    text: "排查后端订单并发竞态和死锁根因并补齐回归测试",
    permLevel: "worktree_write",
    candidates,
    nowMs: now,
  });
  assert.equal(backendBug.executorId, "codex-exec");
  assert.equal(backendBug.category, "backend_debug_test_audit");

  for (const [text, suggestedExecutorId, expected, rejected] of [
    ["优化前端布局，保留后端接口并补回归测试", "agy-acp", "AGY", "Codex"],
    ["优化前端组件布局", "codex-exec", "Codex", "AGY"],
  ]) {
    const result = selectExecutorByPolicy({ text, suggestedExecutorId, candidates, permLevel: "worktree_write", nowMs: now });
    assert.equal(result.executorId, suggestedExecutorId);
    assert.equal(result.category, "brain_suggestion");
    assert.equal(result.fallbackUsed, false);
    assert.match(result.reason, /主脑建议/);
    assert.ok(result.reason.includes(expected));
    assert.ok(!result.reason.includes(rejected));
  }

  const brainFallback = selectExecutorByPolicy({
    text: "后端回归测试", suggestedExecutorId: "agy-acp", permLevel: "worktree_write", nowMs: now,
    candidates: candidates.map(c => c.executorId === "agy-acp" ? { ...c, cooldownUntil: new Date(now + 60000).toISOString() } : c),
  });
  assert.equal(brainFallback.executorId, "codex-exec");
  assert.equal(brainFallback.fallbackUsed, true);
  assert.match(brainFallback.reason, /主脑建议.*AGY.*限流.*Codex/);

  const attachment = {
    text: "后端回归测试", permLevel: "worktree_write" as const, nowMs: now,
    candidates: candidates.map(c => ({ ...c, acceptsImages: c.executorId === "agy-acp" })),
  };
  const imageRoute = selectExecutorByPolicy({ ...attachment, attachmentKind: "image" });
  assert.equal(imageRoute.executorId, "agy-acp");
  assert.match(imageRoute.reason, /图片附件自动分流/);
  assert.doesNotMatch(imageRoute.reason, /显式指定|Codex/);
  const reverse = attachment.candidates.map(c => ({ ...c, acceptsImages: c.executorId === "codex-exec" }));
  const visualFallback = selectExecutorByPolicy({ ...attachment, candidates: reverse, attachmentKind: "image" });
  assert.equal(visualFallback.executorId, "codex-exec");
  assert.match(visualFallback.reason, /AGY.*不支持图片.*Codex/);
  assert.equal(selectExecutorByPolicy({ ...attachment, candidates: reverse, attachmentKind: "text" }).executorId, "agy-acp");
  assert.throws(() => selectExecutorByPolicy({ ...attachment, attachmentKind: "image",
    candidates: candidates.map(c => ({ ...c, acceptsImages: false })) }), /不支持图片/);

  const frontendUi = selectExecutorByPolicy({
    text: "优化桌面端侧栏和看板的前端样式交互",
    permLevel: "worktree_write",
    candidates,
    nowMs: now,
  });
  assert.equal(frontendUi.executorId, "agy-acp");
  assert.equal(frontendUi.category, "frontend_fullrepo_general");

  const lightDoc = selectExecutorByPolicy({
    text: "帮我润色一段发布说明文案",
    permLevel: "read_only",
    candidates,
    nowMs: now,
  });
  assert.equal(lightDoc.executorId, "direct-llm");
  assert.equal(lightDoc.category, "lightweight_text_doc");

  // Writable task NEVER routes to non-writable direct-llm
  const writableDoc = selectExecutorByPolicy({
    text: "帮我润色一段发布说明文案",
    permLevel: "worktree_write",
    candidates,
    nowMs: now,
  });
  assert.notEqual(writableDoc.executorId, "direct-llm");

  // Cooldown failover: Codex cooling down -> falls back to AGY
  const cooled = selectExecutorByPolicy({
    text: "核心后端安全审计与单元测试",
    permLevel: "worktree_write",
    candidates: [
      { executorId: "agy-acp", enabled: true, worktreeWrite: true },
      { executorId: "codex-exec", enabled: true, worktreeWrite: true, cooldownUntil: "2026-12-16T11:05:00Z" },
    ],
    nowMs: now,
  });
  assert.equal(cooled.executorId, "agy-acp");
  assert.equal(cooled.fallbackUsed, true);
  assert.match(cooled.reason, /Codex.*限流.*AGY/);

  // Handoff candidate filtering skips cooling/current/unwritable executors
  const alts = pickHandoffCandidates({
    currentExecutorId: "agy-acp",
    permLevel: "worktree_write",
    nowMs: now,
    executors: [
      {
        executorId: "agy-acp",
        displayName: "AGY",
        enabled: true,
        maxConcurrency: 2,
        defaultModel: null,
        config: {},
        cooldownUntil: "2026-12-16T11:05:00Z",
        updatedAt: "",
        capabilities: {
          streaming: true,
          approvalGate: true,
          cooperativeCancel: true,
          sessionResume: true,
          worktreeWrite: true,
          structuredOutput: false,
          quotaQuery: true,
          verifiedLevel: "verified",
        },
      },
      {
        executorId: "codex-exec",
        displayName: "Codex",
        enabled: true,
        maxConcurrency: 2,
        defaultModel: null,
        config: {},
        cooldownUntil: null,
        updatedAt: "",
        capabilities: {
          streaming: true,
          approvalGate: true,
          cooperativeCancel: true,
          sessionResume: true,
          worktreeWrite: true,
          structuredOutput: false,
          quotaQuery: false,
          verifiedLevel: "verified",
        },
      },
      {
        executorId: "direct-llm",
        displayName: "DS",
        enabled: true,
        maxConcurrency: 2,
        defaultModel: null,
        config: { apiKey: "sk-test" },
        cooldownUntil: null,
        updatedAt: "",
        capabilities: {
          streaming: true,
          approvalGate: false,
          cooperativeCancel: true,
          sessionResume: false,
          worktreeWrite: false,
          structuredOutput: true,
          quotaQuery: false,
          verifiedLevel: "verified",
        },
      },
    ],
  });
  assert.deepEqual(
    alts.map((e) => e.executorId),
    ["codex-exec"]
  );
});

test("M2 4-Tier Approval Policy & High-Risk Blacklist Guard", () => {
  const wt = "/tmp/harness/wt-task-1";

  // Non-Git directory caps policy at on_request (blocks auto_workspace & full_auto)
  assert.equal(resolveEffectiveApprovalPolicy({ requested: "auto_workspace", isGitRepo: false }), "on_request");
  assert.equal(resolveEffectiveApprovalPolicy({ requested: "full_auto", isGitRepo: false }), "on_request");
  assert.equal(resolveEffectiveApprovalPolicy({ requested: "auto_workspace", isGitRepo: true }), "auto_workspace");

  // read_only blocks writes regardless of policy
  const roWrite = evaluateApprovalByPolicy({
    policy: "auto_workspace",
    permLevel: "read_only",
    isGitRepo: true,
    worktreePath: wt,
    toolName: "fileChange",
    toolSummary: "Edit src/a.ts",
    toolArgs: { path: `${wt}/src/a.ts` },
  });
  assert.equal(roWrite.decision, "auto_deny");

  // auto_workspace: safe workspace command auto-allows, high-risk blacklist intercepts
  const safeTest = evaluateApprovalByPolicy({
    policy: "auto_workspace",
    permLevel: "worktree_write",
    isGitRepo: true,
    worktreePath: wt,
    toolName: "commandExecution",
    toolSummary: "npm test",
    toolArgs: { command: "npm test", cwd: wt },
  });
  assert.equal(safeTest.decision, "auto_allow");

  const gitPush = evaluateApprovalByPolicy({
    policy: "auto_workspace",
    permLevel: "worktree_write",
    isGitRepo: true,
    worktreePath: wt,
    toolName: "commandExecution",
    toolSummary: "git push origin main",
    toolArgs: { command: "git push origin main", cwd: wt },
  });
  assert.equal(gitPush.decision, "require_user");
  assert.equal(gitPush.matchedRule, "git_push");

  const outsidePath = evaluateApprovalByPolicy({
    policy: "auto_workspace",
    permLevel: "worktree_write",
    isGitRepo: true,
    worktreePath: wt,
    toolName: "fileChange",
    toolSummary: "Edit ~/.ssh/config",
    toolArgs: { path: "/Users/test/.ssh/config" },
  });
  assert.equal(outsidePath.decision, "require_user");
  assert.equal(outsidePath.matchedRule, "outside_workspace_path");

  // on_request: worktree edit auto-allows, shell command requires user unless in taskAllowPatterns
  const onReqEdit = evaluateApprovalByPolicy({
    policy: "on_request",
    permLevel: "worktree_write",
    isGitRepo: true,
    worktreePath: wt,
    toolName: "fileChange",
    toolSummary: "Edit src/a.ts",
    toolArgs: { path: `${wt}/src/a.ts` },
  });
  assert.equal(onReqEdit.decision, "auto_allow");

  const onReqCmd = evaluateApprovalByPolicy({
    policy: "on_request",
    permLevel: "worktree_write",
    isGitRepo: true,
    worktreePath: wt,
    toolName: "commandExecution",
    toolSummary: "npm test",
    toolArgs: { command: "npm test", cwd: wt },
  });
  assert.equal(onReqCmd.decision, "require_user");

  const onReqCmdAllowedForTask = evaluateApprovalByPolicy({
    policy: "on_request",
    permLevel: "worktree_write",
    isGitRepo: true,
    worktreePath: wt,
    toolName: "commandExecution",
    toolSummary: "npm test -- --grep foo",
    toolArgs: { command: "npm test -- --grep foo", cwd: wt },
    taskAllowPatterns: new Set([onReqCmd.patternKey]),
  });
  assert.equal(onReqCmdAllowedForTask.decision, "auto_allow");
  assert.equal(onReqCmdAllowedForTask.matchedRule, "task_allow_pattern");

  // strict: even worktree file edit requires user confirmation
  const strictEdit = evaluateApprovalByPolicy({
    policy: "strict",
    permLevel: "worktree_write",
    isGitRepo: true,
    worktreePath: wt,
    toolName: "fileChange",
    toolSummary: "Edit src/a.ts",
    toolArgs: { path: `${wt}/src/a.ts` },
  });
  assert.equal(strictEdit.decision, "require_user");
});

test("只读目录检查允许丢弃 stderr，真实重定向和未知复合命令仍受限", () => {
  const check = (command:string) => evaluateApprovalByPolicy({
    policy:"on_request",permLevel:"read_only",isGitRepo:true,worktreePath:"/repo",
    toolName:"run_command",toolSummary:command,toolArgs:{command}
  }).decision;
  assert.equal(check("ls -la"),"auto_allow");
  assert.equal(check("git status && ls -la apps/desktop/dist 2>/dev/null || true"),"require_user");
  for (const cmd of ["ls > output","git status && ls -la apps 2>file || true","ls && unknown","find . -delete","git show --output=x"]) {
    assert.equal(check(cmd),"auto_deny",cmd);
  }
});

test("工作区自动审批在直接开发和隔离开发中对同一操作作出一致决定", () => {
  for (const directProposal of [true, false]) {
    const base = {
      directProposal, isGitRepo:true, worktreePath:"/tmp/demo", policy:"auto_workspace" as const,
      permLevel:"worktree_write" as const, taskAllowPatterns:new Set(["cmd:git worktree","cmd:git log","tool:delete_file"]),
    };
    const shell = (cmd:string) => evaluateApprovalByPolicy({
      ...base,toolName:"run_command",toolSummary:cmd,toolArgs:{CommandLine:cmd},
    }).decision;
    for (const cmd of [
      "git worktree list", "git worktree list --porcelain", "git log --all -n 15 --oneline --decorate",
      "git branch -a && git worktree list", "git status -s && git log -n 5 --oneline",
      "git diff main..feature/m202 -- apps/desktop/src/components/SettingsSheet.tsx",
      'grep -rn "授权写入原目录" apps/ packages/ 2>/dev/null || true',
      'rg "abc|xyz" src | head -n 5', "find . -maxdepth 4 -not -path '*/node_modules*' -type f",
      "npm run build:desktop", "npm test", "pnpm typecheck", "npm run typecheck && npm test",
    ]) assert.equal(shell(cmd),"auto_allow",cmd);
    for (const cmd of [
      "git push origin main", "git reset --hard", "git worktree remove feature", "git worktree prune",
      "git log --all && git push", "git status; rm -rf src", "git log --output=../bad",
      "git worktree list | sh", "rm important.md", "sudo npm test", "find . -delete",
      "cat ../../secret", "touch /tmp/foreign", "npm publish", "echo secret > /tmp/out",
      "git status && unknown", "rg --pre cat src", "git worktree list && sudo ls",
    ]) assert.equal(shell(cmd),"require_user",cmd);
    for (const [toolName,path,expected] of [
      ["write_to_file","src/new.ts","auto_allow"],["edit_file","/tmp/demo/page.ts","auto_allow"],
      ["delete_file","src/page.ts","require_user"],["edit_file","../outside","require_user"],
      ["write_to_file","/tmp/demo/.git/config","require_user"],
    ]) assert.equal(evaluateApprovalByPolicy({...base,toolName,toolSummary:path,toolArgs:{TargetFile:path}}).decision,expected);
  }
});

test("AGY direct legacy full_auto and workspace approval replay the same logged searches safely", () => {
  for (const policy of ["full_auto", "auto_workspace"] as const) {
    const evaluate = (cmd:string) => evaluateApprovalByPolicy({
      policy, directProposal:true, isGitRepo:true, worktreePath:"/tmp/demo", permLevel:"worktree_write",
      toolName:"run_command", toolSummary:cmd, toolArgs:{CommandLine:cmd}, taskAllowPatterns:new Set(["cmd:rg -n"]),
    });
    for (const cmd of [
      "git branch -a && git worktree list", "git status -s && git log -n 5 --oneline", "git log -n 5 --oneline",
      'rg -n "直接开发：本任务可写|Continue the task" apps packages',
      'rg -n "clean-row|clean-section|reading-column" apps/desktop/src',
      String.raw`rg -n "^\.(btn|agent-select|chip-toggle|pill)" apps/desktop/src/styles/workbench.css`,
      'rg -n "/plan" /tmp/demo/packages/core', 'grep -rn -- "/plan" src',
      'rg -g "*.tsx" -n -e "/plan" -e "/goal" src', 'rg --files apps',
    ]) assert.equal(evaluate(cmd).matchedRule,"policy_auto_workspace",cmd);
    for (const cmd of [
      'rg -n "/plan" /tmp/outside', 'rg -n "abc" ../../outside', 'rg -n "/tmp/out" -e pattern',
      'rg -n "/plan" src && rm -rf src', 'rg -n "a|b" src | sh', 'rg --files /tmp/other',
      'rg -f /tmp/patterns src', 'rg --pre=sh a src', 'rg -n "$(pwd)" src', 'rg -n "a" > file',
      'rm -rf /tmp/verify-settings-ui', 'node -e "console.log(1)"', 'npx --offline unknown search',
    ]) assert.equal(evaluate(cmd).decision,"require_user",cmd);
  }
});
