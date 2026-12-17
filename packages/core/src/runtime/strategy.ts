import { counterexamples } from "../router/probes.ts";

export function strategy(goal: string, paths: string[] = []) {
  const text = goal + " " + paths.join(" ");
  const domains = [
    /界面|按钮|显示|样式|卡片|布局|面板|desktop|\.tsx|\.css/i,
    /重启|存储|持久化|迁移|database|sqlite|recovery|indexeddb|\/db\//i,
    /派发|路由|主脑|回执|重试|分段|router|dispatch/i,
    /并发|取消|审批|权限|授权|运行时|runtime|kernel|worktree/i,
    /模型|推理强度|配置项|model|effort/i,
  ].map((r) => r.test(text));
  const [ui, storage, routing, runtime, model] = domains;
  const high =
    runtime ||
    domains.filter(Boolean).length >= 2 ||
    paths.length >= 6 ||
    /跨模块|跨文件|重构|架构|安全|数据库/.test(text);
  const simple =
    !high &&
    !routing &&
    !storage &&
    !model &&
    paths.length <= 2 &&
    goal.length <= 100 &&
    /文案|拼写|颜色|字号|间距|错别字|typo|label/i.test(goal);
  const level = high ? "复杂" : simple ? "简单" : "普通";
  const plan = simple
    ? ["限定目标文件，核对修改前后的展示"]
    : [
        "定位已有实现与调用方，优先复用",
        "列出修改范围和不应改变的行为",
        ...(high ? ["先说明方案、兼容性、副作用和回退方式，再实施", "核对异常恢复和变更范围，未验证项单列"] : []),
      ];
  const commands = ["typecheck", "test"];
  if (ui || model || high) commands.push("test:ui");
  if (storage || /回执|重复派发|幂等/.test(text)) commands.push("test:restart");
  if (routing || model || /交付|强度|插话/.test(text)) commands.push("test:delivery");
  if (runtime || high) commands.push("build");
  const risks = counterexamples(text);
  if (routing) risks.push("串任务、重复派发与追问误建任务");
  if (runtime) risks.push("撤权、停止与在途写入");
  return { level, plan, risks: simple ? risks.slice(0, 2) : risks, commands: commands.map((k) => "npm run " + k) };
}
export function directionWarnings(goal: string, paths: string[], repeat: number, targets: string[] = []) {
  const warnings: string[] = [];
  if (repeat >= 3) warnings.push("多次重复查阅相同版本，请核对是否缺少新的排查依据");
  if (paths.length >= 6 && strategy(goal).level === "简单") warnings.push("简单需求涉及多文件，请核对改动范围");
  if (targets.length && paths.some((p) => !targets.some((t) => p === t || p.startsWith(t + "/"))))
    warnings.push("变更包含预检目标以外的文件，请确认必要性");
  if (
    /文案|样式|显示|排版|颜色/.test(goal) &&
    !/授权|权限|审批/.test(goal) &&
    paths.some((p) => /auth|permission|policy|approval/i.test(p))
  )
    warnings.push("展示需求触及授权逻辑，请检查需求偏移");
  return warnings;
}
export function failureKind(output: string) {
  if (
    /ENOENT|EPERM|EACCES|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|timed out|command not found|No space left|EADDRINUSE|ECONNREFUSED|out of memory|BLOCKED/i.test(
      output,
    )
  )
    return "环境或执行受阻";
  if (/AssertionError|ERR_ASSERTION|^CHECK FAIL [a-z][\w.-]*$/m.test(output)) return "断言失败";
  return "原因未确认";
}
export function selectChecks(goal: string, files: string[], scripts: Record<string, string> = {}) {
  const selected = strategy(goal, files).commands;
  // Automatic verification remains limited to the existing project authorization.
  // Preserve build dependencies and always run the mandatory regression suite.
  return ["typecheck", "build", "test", "test:ui"]
    .filter(
      (k) =>
        scripts?.[k] &&
        (k !== "test:ui" ||
          selected.includes("npm run test:ui") ||
          !files.length ||
          files.some((p) => !p.startsWith("packages/core/"))),
    )
    .map((k) => "npm run " + k);
}

// Incremental meter, partitioning provider-reported totals only. The most recent
// tool is a hint about the phase, not an exact cost attributed to that tool.
export function phaseMeter() {
  let last = 0,
    phase = "启动与探索";
  const counts: Record<string, number> = {};
  const outputs = new Set<string>();
  let repeats = 0;
  return {
    observe(kind: string, cmd: string, digest?: string) {
      if (digest) {
        if (outputs.has(digest)) {
          repeats++;
          phase = "重复输出后";
          return;
        }
        if (outputs.size < 256) outputs.add(digest);
      }
      phase = /\b(test|typecheck|build|vitest|jest|pytest|tsc|acceptance)\b/.test(cmd)
        ? "验证"
        : /edit|write|fileChange/i.test(kind)
          ? "修改"
          : /read|search|list/i.test(kind) || /\b(rg|cat|grep|ls|sed|head|tail)\b/.test(cmd)
            ? "启动与探索"
            : "其他执行";
    },
    repeat() {
      phase = "重复读取后";
    },
    usage(total?: number) {
      if (total == null || !Number.isSafeInteger(total) || total <= last) return;
      counts[phase] = (counts[phase] ?? 0) + total - last;
      last = total;
      return { counts: { ...counts }, repeats };
    },
  };
}
