import { useState } from "react";
import type { HarnessApiClient, TaskDetailPayload } from "../lib/client.ts";

export interface DeliveryReportData {
  level: string;
  plan: string[];
  risks: string[];
  commands: string[];
  elapsedMs: number | null;
  verificationMs: number | null;
  repairs: number;
  changedFiles: string[];
  coverage: {
    total: number;
    supported: number;
    missing: number;
    failed: number;
    manual: number;
    uniqueEvidence: number;
    stale: boolean;
  };
  tokens: {
    total: number | null;
    cached: number | null;
    uncached: number | null;
    known: number;
    unknown: number;
    roles: Record<string, number>;
  };
  diagnostics: string[];
  links: { seq: number; command: string; status: string; artifactId?: string }[];
}

function duration(ms: number | null) {
  if (ms == null) return "未上报";
  if (ms < 1000) return ms + " 毫秒";
  const seconds = ms / 1000;
  if (seconds < 60) return seconds + " 秒";
  const minutes = Math.floor(seconds / 60);
  const hours = minutes >= 60 ? Math.floor(minutes / 60) + " 小时 " : "";
  return `${hours}${minutes % 60} 分 ${Math.floor(seconds % 60)} 秒`;
}

function exportReport(report: DeliveryReportData, taskId: string) {
  const link = document.createElement("a");
  const json = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  link.href = URL.createObjectURL(json);
  link.download = `delivery-report-${taskId}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function ReportList({ title, items, code }: { title: string; items: string[]; code?: boolean }) {
  return (
    <details>
      <summary>
        {title} · {items.length}
      </summary>
      {items.length ? (
        <ul>
          {items.map((item, index) => (
            <li key={index}>{code ? <code>{item}</code> : item}</li>
          ))}
        </ul>
      ) : (
        <small>未提供</small>
      )}
    </details>
  );
}

function checkStatus(status: string, stale: boolean) {
  if (status === "failed") return stale ? "历史失败" : "失败";
  if (stale) return "证据已失效";
  if (status === "verified_pass") return "验证通过";
  if (status === "unverified") return "未验证";
  return status;
}

function CheckLog({ client, id }: { client: HarnessApiClient; id: string }) {
  const [log, setLog] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  async function readLog() {
    setLoading(true);
    setFailed(false);
    try {
      setLog((await client.getArtifactContent(id)).content);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  if (log !== undefined) return <pre>{log || "日志为空"}</pre>;
  return (
    <button type="button" className="btn" disabled={loading} onClick={readLog}>
      {loading ? "读取中…" : failed ? "读取失败，重试" : "查看检查日志"}
    </button>
  );
}

function CheckHistory({
  client,
  links,
  stale,
  detail,
}: {
  client: HarnessApiClient;
  links: DeliveryReportData["links"];
  stale: boolean;
  detail: TaskDetailPayload;
}) {
  const events = new Map(detail.events?.filter((e) => e.eventType === "verification").map((e) => [e.seq, e]));
  const artifacts = new Map(detail.artifacts?.map((a) => [a.id, a]));
  return (
    <details>
      <summary>检查记录 · {links.length}</summary>
      {!links.length && <small>暂无检查记录</small>}
      {links.map(({ seq, command, status, artifactId }) => {
        const event = events.get(seq);
        const artifact = artifactId ? artifacts.get(artifactId) : undefined;
        return (
          <div className="qa-check" key={seq}>
            <b>#{seq}</b> · {checkStatus(status, stale)} · <code>{command}</code>
            {event && <small>{new Date(event.createdAt).toLocaleString()}</small>}
            {!stale && typeof event?.payload.reason === "string" && <small>{event.payload.reason}</small>}
            {artifactId && <small>产物 ID · {artifactId}</small>}
            {!stale && artifact?.taskId === detail.task.id && artifact.artifactType === "verification_log" && (
              <CheckLog key={artifact.id} client={client} id={artifact.id} />
            )}
          </div>
        );
      })}
    </details>
  );
}

export function DeliveryReport({
  report,
  detail,
  client,
}: {
  client: HarnessApiClient;
  report: DeliveryReportData;
  detail: TaskDetailPayload;
}) {
  const { coverage, tokens, changedFiles, risks, diagnostics } = report;
  const { total, supported, stale } = coverage;
  const coverageText = stale ? "证据已失效" : total ? `需求覆盖 ${supported}/${total}` : "暂无需求";
  const usage = (value: number | null) => (tokens.known && value != null ? value.toLocaleString() : "未上报");
  const roles = tokens.known ? Object.entries(tokens.roles).sort((a, b) => b[1] - a[1]) : [];
  const peak = roles[0]?.[1];

  return (
    <details className="qa-report">
      <summary>
        <b>交付报告</b> · 工作量级 {report.level || "未提供"} ·{" "}
        <span className={stale ? "qa-warning" : ""}>{coverageText}</span>
        {risks.length > 0 && <span className="qa-warning"> · {risks.length} 项风险</span>}
      </summary>
      <div className="qa-metrics">
        <span>
          开发耗时<b>{duration(report.elapsedMs)}</b>
        </span>
        <span>
          验证耗时<b>{duration(report.verificationMs)}</b>
        </span>
        <span>
          返工次数<b>{report.repairs}</b>
        </span>
        <span>
          修改文件<b>{changedFiles.length}</b>
        </span>
      </div>
      <section>
        <b>需求覆盖</b> · {total} 项
        {stale ? (
          <div className="qa-warning">证据已失效，请重新验证。以下为历史统计。</div>
        ) : (
          total > 0 && (
            <div className="qa-meter">
              <progress aria-label="有证据支持的需求" value={supported} max={total} />
              <span>
                已支持 {supported}/{total}
              </span>
            </div>
          )
        )}
        <div className="qa-counts">
          <span>缺证据 {coverage.missing}</span>
          <span>人工 {coverage.manual}</span>
          <span className={coverage.failed ? "qa-warning" : ""}>失败 {coverage.failed}</span>
          <span>去重证据 {coverage.uniqueEvidence}</span>
        </div>
      </section>
      <section>
        <b>Token 用量</b> · 已上报 {tokens.known} ·{" "}
        <span className={tokens.unknown ? "qa-warning" : ""}>缺报 {tokens.unknown}</span>
        <div className="qa-counts">
          <span>已知合计 {usage(tokens.total)}</span>
          <span>缓存 {usage(tokens.cached)}</span>
          <span>非缓存 {usage(tokens.uncached)}</span>
        </div>
        {roles.length > 0 && peak > 0 && <small>各角色 Token（按最高用量对比）</small>}
        {roles.length ? (
          roles.map(([role, count]) => (
            <div className="qa-role" key={role}>
              <span>{role}</span>
              {peak > 0 && <progress aria-label={role + " Token（按最高用量对比）"} max={peak} value={count} />}
              <span>{usage(count)}</span>
            </div>
          ))
        ) : (
          <small>角色用量未上报</small>
        )}
      </section>
      <ReportList title="技术自检" items={report.plan} />
      <ReportList title="风险提醒" items={risks} />
      <ReportList title="建议验证命令（仅展示）" items={report.commands} code />
      <ReportList title="修改文件" items={changedFiles} code />
      <ReportList title="诊断建议" items={diagnostics} />
      <CheckHistory client={client} links={report.links} stale={stale} detail={detail} />
      <button type="button" className="btn" onClick={() => exportReport(report, detail.task.id)}>
        导出交付报告 JSON
      </button>
    </details>
  );
}
