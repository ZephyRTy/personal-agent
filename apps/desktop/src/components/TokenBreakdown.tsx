import "./token-breakdown.css";

type Row = { role: string; usage?: { totalTokens?: number } | null };
const tokens = (row: Row) => {
  const value = row.usage?.totalTokens;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
};
const format = (value: number) => value.toLocaleString("zh-CN");

export function TokenBreakdown({ rows }: { rows: Row[] }) {
  if (!rows.length) return null;
  const groups = new Map<string, { sum: number; known: number; missing: number }>();
  let total = 0;
  for (const row of rows) {
    const group = groups.get(row.role) ?? { sum: 0, known: 0, missing: 0 };
    const value = tokens(row);
    if (value === null) group.missing++;
    else {
      group.sum += value;
      group.known++;
      total += value;
    }
    groups.set(row.role, group);
  }
  const executions = rows.filter(row => row.role === "执行");
  const recent = executions.slice(0, 8).reverse().map(tokens);
  const peak = Math.max(1, ...recent.map(value => value ?? -1));
  return (
    <section className="token-breakdown" aria-label="Token 消耗分析">
      <h4>Token 消耗分析</h4>
      {Array.from(groups, ([role, group]) => {
        const percent = total > 0 && group.known > 0 ? group.sum / total * 100 : null;
        return (
          <div key={role} className="tb-role">
            <div className="tb-line">
              <span>{role}</span>
              {group.missing > 0 && <small>{group.missing} 轮缺报</small>}
              <strong>{group.known ? format(group.sum) : "—"}</strong>
              {percent !== null && <small>{Number(percent.toFixed(1))}%</small>}
            </div>
            {group.known > 0 && <div className="tb-track" aria-hidden="true">
              <i style={{ width: `${percent ?? 0}%` }} />
            </div>}
          </div>
        );
      })}
      {total > 0 && <small>占比按已知用量计算</small>}
      {recent.length > 0 && <div className="tb-trend">
        <h4>执行趋势 <small>最近 {recent.length} 轮 · 旧 → 新</small></h4>
        <div className="tb-chart">
          {recent.map((value, index) => {
            const round = executions.length - recent.length + index + 1;
            const label = `第 ${round} 轮：${value === null ? "缺报" : `${format(value)} Token`}`;
            return (
              <div key={round} className="tb-column" role="img" aria-label={label} title={label}>
                <div className="tb-bar">
                  {value === null ? <span>缺</span> : value === 0 ? <span>0</span> :
                    <i style={{ height: `${value / peak * 100}%` }} />}
                </div>
                <small>{round}</small>
              </div>
            );
          })}
        </div>
      </div>}
    </section>
  );
}
