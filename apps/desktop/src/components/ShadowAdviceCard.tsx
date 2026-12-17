import { ShieldCheck } from "lucide-react";
import "./shadow-advice.css";

type ShadowAdviceCardProps = {
  summary: string;
  triggers: string[];
  sources: number[];
  durationMs?: number;
  impact?: string;
};

export function ShadowAdviceCard({ summary, triggers, sources, durationMs, impact }: ShadowAdviceCardProps) {
  const separator = summary.indexOf("·");
  const advice = separator > 0 ? summary.slice(0, separator).trim() : summary;
  const reason = separator > 0 ? summary.slice(separator + 1).trim() : "";

  return (
    <article className="shadow-advice">
      <header>
        <h3><ShieldCheck size={16} aria-hidden="true" />监督建议</h3>
        <span>仅供参考 · 未发送</span>
      </header>
      <div className="shadow-advice__body">
        <strong>{advice}</strong>
        {reason && <p>{reason}</p>}
        {impact?.trim() && <p><b>影响</b> {impact}</p>}
      </div>
      <details>
        <summary>查看依据与耗时</summary>
        <dl>
          <dt>触发原因</dt>
          <dd>{triggers.length ? triggers.join("；") : "未提供"}</dd>
          <dt>证据</dt>
          <dd>{sources.length ? sources.map(n => `#${n}`).join("、") : "暂无证据"}</dd>
          <dt>耗时</dt>
          <dd>{durationMs != null ? `${durationMs}ms` : "未提供"}</dd>
        </dl>
      </details>
    </article>
  );
}
