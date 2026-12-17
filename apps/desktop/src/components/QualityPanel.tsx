import { useState } from "react";
import type { TaskDetailPayload, HarnessApiClient, BatchReport } from "../lib/client.ts";
import "./quality.css";
import { DeliveryReport } from "./DeliveryReport.tsx";

export function QualityPanel({
  detail,
  client,
  refresh,
  open,
}: {
  detail: TaskDetailPayload;
  client: HarnessApiClient;
  refresh: () => Promise<void>;
  open: (id: string) => void;
}) {
  const { task, preflight: p, plan, repair, bootTag } = detail;
  const [tag, setTag] = useState(bootTag ?? { batch: "", ticket: "", manual: 0 });
  const [batch, setBatch] = useState<BatchReport>();
  const [extra, setExtra] = useState("");
  const [busy, setBusy] = useState(false);
  const [opt, setOpt] = useState(false);
  const [message, setMessage] = useState("");
  const evidence = detail.independentReview?.report?.evidence;
  const report = detail.deliveryReport;
  const [repairCheck, setRepairCheck] = useState("npm run test");
  const checks = [
    "npm run test",
    ...(report?.commands ?? []).filter((c) =>
      ["npm run test:ui", "npm run test:delivery", "npm run test:restart"].includes(c),
    ),
  ];
  const selected = checks.includes(repairCheck) ? repairCheck : checks[0];
  async function run(kind: string, params: object = {}) {
    setBusy(true);
    setMessage("");
    try {
      if (kind === "restart" || kind === "delivery") {
        const check = await client.verifyTask(task.id, "npm run test:" + kind);
        setMessage(
          check.verificationStatus === "verified_pass"
            ? "专项回放通过，可重新发起独立复核"
            : check.verificationStatus === "failed"
              ? "专项回放失败，请查看检查日志"
              : "专项回放未验证，请检查环境",
        );
        await refresh();
        return;
      }
      const result = await client.quality(task.id, { kind, ...params });
      if (kind === "tag" || kind === "batch") setBatch(result.items ? (result as BatchReport) : undefined);
      if (kind === "manual" || kind === "plan") setExtra("");
      setMessage(result.state ?? "已更新");
      await refresh();
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(false);
      setOpt(false);
    }
  }
  const rate = (x: number, y: number) => (y ? x + "/" + y + " (" + Math.round((100 * x) / y) + "%)" : "暂无数据");
  const download = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(batch, null, 2)], { type: "application/json" }));
    a.download = "boot-report.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <details className="quality-panel">
      <summary>
        交付检查 · {p ? (p.ok ? "预检通过" : "预检受阻") : "未预检"}
        {plan ? " · " + plan.items.length + " 项断言" : ""}
        {repair ? " · " + repair.state : ""}
      </summary>
      {report && <DeliveryReport client={client} key={task.id} report={report} detail={detail} />}
      <fieldset disabled={busy}>
        <strong>工作区预检</strong>
        {p && (
          <>
            <small>
              {p.phase} · {new Date(p.at).toLocaleString()}
            </small>
            {p.checks.map((c, i) => (
              <div key={i} className={c.ok ? "" : "qa-warning"}>
                {c.name} · {c.reason}
              </div>
            ))}
            {!p.targets.length && <small>尚无结构化目标，仅检查工作区。</small>}
          </>
        )}
        <button className="btn" onClick={() => run("preflight")}>
          重新检查
        </button>
        {(task.directRoot || task.worktreePath) && (
          <>
            <strong>独立验收计划</strong>
            {plan && (
              <>
                <small>
                  需求 v{plan.version}
                  {plan.version !== detail.requirementVersion ? " · 已过期，请重新生成" : ""}
                </small>
                <ol>
                  {plan.items.map((i, n) => (
                    <li key={n}>
                      {i.risk ? "风险推演 · " : ""}
                      {i.manual ? "人工 · " : ""}
                      {i.assertion}
                      <small>{[i.source, i.setup, i.action, i.evidence].filter(Boolean).join(" · ")}</small>
                    </li>
                  ))}
                </ol>
              </>
            )}
            <input
              placeholder="可补充一条人工检查项"
              aria-label="人工检查项"
              maxLength={500}
              value={extra}
              onChange={(e) => setExtra(e.target.value)}
            />
            <button className="btn" disabled={!extra.trim()} onClick={() => run("manual", { extra })}>
              添加人工检查（离线）
            </button>
            <button className="btn" onClick={() => run("plan", { extra })}>
              生成验收计划（调用主脑）
            </button>
            {task.worktreePath &&
              task.status === "ready_for_review" &&
              report?.commands.includes("npm run test:delivery") && (
                <>
                  <button className="btn" onClick={() => run("delivery")}>
                    运行交付回放
                  </button>
                  <small>在临时副本运行 npm run test:delivery，使用本机权限，仅对可信项目执行。</small>
                </>
              )}
            {detail.hasRestartCheck && (
              <>
                <button className="btn" onClick={() => run("restart")}>
                  运行重启回放
                </button>
                <small>在临时副本运行项目的 npm run test:restart，使用本机权限，仅对可信项目执行。</small>
              </>
            )}
            {evidence && (
              <details>
                <summary>复核证据 · {evidence.checks}</summary>
                {evidence.runs.map((r) => (
                  <div key={r.seq}>
                    #{r.seq} {r.command} · {report?.coverage.stale ? "证据已失效" : r.status}
                    {r.cases?.length ? <pre>{r.cases.join("\n")}</pre> : null}
                    {r.observations && <pre>{r.observations}</pre>}
                  </div>
                ))}
                {evidence.changes.map((c) => (
                  <details key={c.path}>
                    <summary>
                      {c.path}
                      {c.omitted ? " · 内容不完整" : ""}
                    </summary>
                    <pre>{c.excerpt}</pre>
                  </details>
                ))}
                {!!evidence.omitted && <small>另有 {evidence.omitted} 个文件未提供</small>}
              </details>
            )}
          </>
        )}
        {repair ? (
          <>
            <strong>{repair.state}</strong>
            <small>
              首次失败 · {repair.command} · {repair.first}
            </small>
            <pre>{repair.diagnostic}</pre>
            {repair.files?.length ? <small>修复改动 · {repair.files.join("、")}</small> : null}
          </>
        ) : (
          task.worktreePath &&
          !task.directRoot &&
          task.status === "ready_for_review" && (
            <>
              <strong>受控修复</strong>
              {checks.length > 1 && (
                <label>
                  先运行
                  <select
                    aria-label="返工前检查"
                    value={selected}
                    onChange={(e) => {
                      setRepairCheck(e.target.value);
                      setOpt(false);
                    }}
                  >
                    {checks.map((command) => (
                      <option key={command}>{command}</option>
                    ))}
                  </select>
                </label>
              )}
              {selected !== "npm run test" && (
                <small>仅对可信项目执行。专项修复后将复跑原命令及 npm run test。</small>
              )}
              <label>
                <input type="checkbox" checked={opt} onChange={(e) => setOpt(e.target.checked)} />{" "}
                本任务允许修复一次并复验
              </label>
              <small>
                需已授权项目自动检查。测试断言失败时会向执行器发送脱敏摘要并修改隔离副本。不会自动采纳。
              </small>
              <button
                className="btn"
                disabled={!opt}
                onClick={() => run("repair", { confirm: true, command: selected })}
              >
                运行 {selected} 并按需修复
              </button>
            </>
          )
        )}
        <strong>自举批次</strong>
        <div className="qa-fields">
          <input
            aria-label="批次"
            placeholder="批次"
            value={tag.batch}
            onChange={(e) => setTag({ ...tag, batch: e.target.value })}
          />
          <input
            aria-label="工单号"
            placeholder="工单号"
            value={tag.ticket}
            onChange={(e) => setTag({ ...tag, ticket: e.target.value })}
          />
          <label>
            人工介入{" "}
            <input
              type="number"
              min={0}
              value={tag.manual}
              onChange={(e) => setTag({ ...tag, manual: Number(e.target.value) })}
            />
          </label>
        </div>
        <small>同一批次和工单号下的任务合并统计，重派任务也需标记。</small>
        <div className="qa-fields">
          <button
            className="btn"
            disabled={!tag.batch.trim() || !tag.ticket.trim()}
            onClick={() => run("tag", { tag })}
          >
            保存并统计
          </button>
          {bootTag && (
            <>
              <button className="btn" onClick={() => run("batch")}>
                刷新统计
              </button>
              <button className="btn" onClick={() => run("tag", { tag: null })}>
                移除标记
              </button>
            </>
          )}
        </div>
        {batch && (
          <>
            <strong>
              {batch.batch} · {batch.items.length} 单 · 待定 {batch.pending}
            </strong>
            <div>
              首次成功 {rate(batch.first, batch.items.length - batch.pending)} · 最终采纳{" "}
              {rate(batch.accepted, batch.items.length)}
            </div>
            <div>
              用量覆盖 {rate(batch.known, batch.known + batch.unknown)} · 每单已采纳平均{" "}
              {batch.average == null || !batch.known
                ? "暂无数据"
                : Math.round(batch.average).toLocaleString() + " Token（已知）"}
            </div>
            {batch.items.map((x) => (
              <details key={x.ticket}>
                <summary>
                  {x.ticket} · {x.accepted ? "已采纳" : x.pending ? "待定" : "未采纳"} ·{" "}
                  {x.known ? x.tokens.toLocaleString() + " Token" : "用量未知"}
                </summary>
                <div>
                  重派 {x.ids.length - 1} · 恢复次数 {x.resumes} · 人工介入 {x.manual} · 缺报 {x.unknown}
                </div>
                <div>
                  {Object.entries(x.roles)
                    .map(([k, v]) => k + " " + v)
                    .join(" · ")}
                </div>
                {x.ids.map((id) => (
                  <button className="btn" key={id} onClick={() => open(id)}>
                    {id.slice(-10)}
                  </button>
                ))}
              </details>
            ))}
            <button className="btn" onClick={download}>
              导出 JSON 明细
            </button>
          </>
        )}
        <div role="status">{busy ? "处理中…" : message}</div>
      </fieldset>
    </details>
  );
}
