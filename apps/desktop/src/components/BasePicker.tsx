import { useState } from "react";
import type { HarnessApiClient, BasePreview } from "../lib/client.ts";
type Selection = { projectId: string; ref: string; digest: string };
export function BasePicker({
  projectId,
  client,
  update,
  selected,
  onSelect,
}: {
  projectId: string;
  client: HarnessApiClient;
  update?: boolean;
  selected?: Selection;
  onSelect: (value?: Selection) => void;
}) {
  const [choice, set] = useState("workspace"),
    [data, show] = useState<BasePreview>(),
    [error, warn] = useState("");
  const [loading, busy] = useState(false);
  return (
    <details className="context-receipt" style={{ maxHeight: "30vh", overflow: "auto" }}>
      <summary>
        {update
          ? "更新隔离基线"
          : "隔离基线 · " +
            (selected?.ref === "workspace" ? "已锁定工作区快照" : (selected?.ref ?? "最新提交"))}
      </summary>
      <p>有未提交改动时建议选择工作区快照。使用提交会略过本地修改。</p>
      <select
        disabled={loading}
        value={["workspace", "HEAD"].includes(choice) ? choice : "custom"}
        onChange={(e) => {
          set(e.target.value === "custom" ? "" : e.target.value);
          show(undefined);
          onSelect();
        }}
      >
        <option value="workspace">当前工作区快照</option>
        <option value="HEAD">最新提交</option>
        <option value="custom">指定提交或分支</option>
      </select>
      {!["workspace", "HEAD"].includes(choice) && (
        <input
          disabled={loading}
          value={choice}
          onChange={(e) => {
            set(e.target.value);
            show(undefined);
            onSelect();
          }}
          placeholder="提交号或分支"
        />
      )}
      <button
        className="btn"
        disabled={loading || !choice}
        onClick={async () => {
          busy(true);
          warn("");
          show(undefined);
          try {
            show(await client.baseline(projectId, choice));
          } catch (e) {
            warn(String(e));
          } finally {
            busy(false);
          }
        }}
      >
        预览基线
      </button>
      {error && <span role="alert">{error}</span>}
      {data && (
        <div>
          <strong>
            {data.branch} · {data.base.slice(0, 10)}
          </strong>
          <pre>
            {data.status
              .map((s) =>
                s.startsWith("??")
                  ? "未跟踪 " + s.slice(3)
                  : [s[0] !== " " ? "暂存 " + s[0] : "", s[1] !== " " ? "未暂存 " + s[1] : "", s.slice(3)]
                      .filter(Boolean)
                      .join(" "),
              )
              .join("\n") || "无本地改动"}
          </pre>
          {!!data.excluded.length && <p>排除敏感文件的本地更改 · {data.excluded.join("、")}</p>}
          <pre>
            相对 HEAD 的变化{"\n"}
            {data.files.join("\n") || "无"}
          </pre>
          <button
            className="btn"
            onClick={() => {
              onSelect({ projectId, ref: data.ref, digest: data.digest });
              show(undefined);
            }}
          >
            {update ? "确认迁移并保留原工作区" : "确认本次基线"}
          </button>
        </div>
      )}
    </details>
  );
}
