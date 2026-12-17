// Closed vocabulary for the desktop replay. Unknown behavior needs a matching
// assertion in the original plan, never a reviewer-supplied explanation.
const concepts: [RegExp, RegExp][] = [
  [/丢.*回执|回执.*丢|lost receipt/i, /^lost\./],
  [/在途|突然退出|inflight/i, /^inflight\./],
  [/未受理|未收到|离线|offline/i, /^offline\./],
  [/全局默认|defaults/i, /^defaults\./],
  [/主动修改.*选项|显式.*选项|override/i, /^override\./],
  [/改.*正文|edit text/i, /^edit\./],
  [/清空|clear history/i, /^clear\./],
  [/跨项目|项目隔离|不同项目|scope isolation/i, /^scope\./],
  [/禁用存储|存储不可用|disabled storage/i, /^storage\./],
];
const outcomes: [RegExp, RegExp][] = [
  [/不自动|禁止自动|no auto/i, /no-auto-submit$/],
  [/仅.*一个任务|只.*一个任务|不重复派发|one task/i, /one-task$/],
  [/复用.*(?:请求|标识|键)|reuse.*key/i, /reused-request-key$|request-key-reused$/],
  [/新(?:的)?请求标识|新建.*键|new request key/i, /new-request-key$/],
  [/原.*选项|保留.*选项|frozen options/i, /frozen-options$/],
  [/明文|隐私|plaintext/i, /private$|metadata-only$/],
  [/白屏|崩溃|crash/i, /no-renderer-crash$/],
  [/diff 面板|diff panel/i, /diff-usable$/],
  [/作用域隔离|范围隔离|项目隔离|不同项目.*(?:隔离|独立|分别|不共用)/i, /separate$/],
];
export function supports(assertion: string, label: string) {
  const expected = assertion.trim().toLowerCase();
  if (!expected || !label) return false;
  const compact = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
      .trim();
  if (compact(expected) && compact(expected) === compact(label)) return true;
  if (
    /^[a-z]{4,}$/.test(expected) &&
    !/^(test|pass|fail|done|true|false|success|check|result|verified)$/.test(expected)
  )
    return label.split(".").at(-1) === expected;
  if (/不复用|禁止复用|不应复用|不能复用|不生成|禁止新建|不应生成|不得生成/.test(expected)) return false;
  const hours = [...expected.matchAll(/(\d+)\s*(?:小时|h\b)/g)];
  if (hours.length && (hours.length !== 1 || !label.startsWith("expiry." + hours[0][1] + "h."))) return false;
  const conditions = concepts.filter(([re]) => re.test(expected));
  const checks = outcomes.filter(([re]) => re.test(expected));
  if (!checks.length || (!hours.length && !conditions.length)) return false;
  return [...conditions, ...checks].every(([, re]) => re.test(label));
}

export function counterexamples(text: string) {
  const cases = [
    "正向：完成主路径并核对可见结果",
    "反向：无效输入应拒绝且不产生副作用",
    "回归：复跑修改前已有的关键路径",
  ];
  if (/重试|重启|派发|恢复|存储|回执/.test(text))
    cases.push(
      "故障：受理后丢回执并重启，检查幂等键、任务数及已保存选项",
      "并发：两窗口同发与存储禁用，检查重复执行和界面可用性",
    );
  if (/过期|时间|小时|限制|上限/.test(text)) cases.push("边界：临界值之前、恰好命中、刚超过分别验证");
  if (/审批|权限|授权|取消/.test(text)) cases.push("副作用：执行中撤权或取消，核对是否继续写入");
  if (/界面|展示|面板|按钮/.test(text)) cases.push("界面：空数据、加载失败、重载和已有操作");
  return cases;
}
