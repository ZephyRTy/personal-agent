import "./review-results.css";

type ReviewResultsProps = {
  checklist: { items: { source: string; assertion: string; manual: boolean }[] };
  review: {
    findings: { item: number; result: string; reason: string }[];
    suggestions: string[];
  };
  requirementVersion: number;
};

const categories = ["有依据", "不符合", "缺证据", "人工判断"] as const;

export function ReviewResults({ checklist, review, requirementVersion }: ReviewResultsProps) {
  const findings = new Map(review.findings.map(f => [f.item, f] as const));
  const rows = checklist.items.map((item, index) => {
    const finding = findings.get(index + 1);
    const category = item.manual ? "人工判断" :
      categories.find(value => value === finding?.result) ?? "缺证据";
    return { ...item, category, reason: finding?.reason.trim() ||
      (item.manual ? "此项需人工判断。" : "暂无复核理由。") };
  });

  return (
    <section className="review-results" aria-label="独立复核">
      <header>
        <h2>独立复核</h2>
        <span>需求版本 v{requirementVersion}</span>
      </header>
      <p className="rr-note">仅供参考，不改变验收状态</p>
      <ul className="rr-counts" aria-label="复核统计">
        {categories.map(category => (
          <li key={category} data-category={category}>
            {category} <strong>{rows.filter(row => row.category === category).length}</strong>
          </li>
        ))}
      </ul>
      {rows.length === 0 && <p className="rr-note">暂无验收项</p>}
      {rows.map((row, index) => (
        <details key={index}>
          <summary>
            <span className="rr-tag" data-category={row.category}>{row.category}</span>
            {index + 1}. {row.assertion}
          </summary>
          <dl>
            <dt>来源</dt><dd>{row.source || "未提供"}</dd>
            <dt>理由</dt><dd>{row.reason}</dd>
          </dl>
        </details>
      ))}
      <section className="rr-suggestions">
        <h3>建议</h3>
        {review.suggestions.length ? (
          <ul>{review.suggestions.map((text, index) => <li key={index}>{text}</li>)}</ul>
        ) : <p className="rr-note">暂无建议</p>}
      </section>
    </section>
  );
}
