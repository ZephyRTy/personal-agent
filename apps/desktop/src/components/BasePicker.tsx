import { useEffect, useRef, useState } from "react";
import { ChevronDown, GitBranch } from "lucide-react";
import type { BasePreview, HarnessApiClient } from "../lib/client.ts";

type Selection = { projectId: string; ref: string; digest: string };

interface BasePickerProps {
  projectId: string;
  client: HarnessApiClient;
  update?: boolean;
  placement?: "up" | "down";
  selected?: Selection;
  onSelect: (value?: Selection) => void;
}

export function BasePicker({
  projectId,
  client,
  update,
  placement = "up",
  selected,
  onSelect,
}: BasePickerProps) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("workspace");
  const [data, setData] = useState<BasePreview>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const triggerLabel = update
    ? "更新隔离基线"
    : selected?.ref === "workspace"
      ? "基线：工作区快照"
      : selected?.ref
        ? `基线：${selected.ref.slice(0, 12)}`
        : "基线：最新提交";

  const panelClass =
    placement === "down"
      ? "popover-panel popover-panel--down-start"
      : "popover-panel popover-panel--up-start";

  return (
    <div className="popover-anchor" ref={wrapRef}>
      <button
        type="button"
        className={`base-picker-trigger ${selected ? "is-selected" : ""}`}
        aria-expanded={open}
        title="选择隔离工作树的基准代码版本"
        onClick={() => setOpen((v) => !v)}
      >
        <GitBranch size={12} aria-hidden="true" />
        <span>{triggerLabel}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>

      {open && (
        <div className={panelClass} role="dialog" aria-label={update ? "更新隔离基线" : "选择隔离基线"}>
          <div className="popover-section">
            <div className="popover-section-title">
              <span>{update ? "更新隔离工作区基线" : "选择隔离开发基线"}</span>
            </div>
            <p className="popover-desc">
              本地有未提交改动时建议选「当前工作区快照」；选择提交会略过未提交的本地修改。
            </p>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              <select
                className="agent-select"
                style={{ flex: "1 1 150px" }}
                disabled={loading}
                value={["workspace", "HEAD"].includes(choice) ? choice : "custom"}
                onChange={(e) => {
                  setChoice(e.target.value === "custom" ? "" : e.target.value);
                  setData(undefined);
                  onSelect();
                }}
              >
                <option value="workspace">当前工作区快照</option>
                <option value="HEAD">最新提交 (HEAD)</option>
                <option value="custom">指定提交或分支</option>
              </select>
              <button
                type="button"
                className="btn"
                disabled={loading || !choice}
                onClick={async () => {
                  setLoading(true);
                  setError("");
                  setData(undefined);
                  try {
                    setData(await client.baseline(projectId, choice));
                  } catch (e) {
                    setError(String(e));
                  } finally {
                    setLoading(false);
                  }
                }}
              >
                {loading ? "读取中…" : "预览基线"}
              </button>
            </div>

            {!["workspace", "HEAD"].includes(choice) && (
              <input
                type="text"
                className="field-input mono"
                disabled={loading}
                value={choice}
                onChange={(e) => {
                  setChoice(e.target.value);
                  setData(undefined);
                  onSelect();
                }}
                placeholder="输入提交号或分支名，如 main / abc1234"
              />
            )}

            {error && (
              <div className="delivery-bar rose" style={{ padding: "7px 10px", fontSize: "12px" }} role="alert">
                {error}
              </div>
            )}
          </div>

          {data && (
            <div className="popover-section">
              <div className="popover-section-title">
                <span>基线预览</span>
                <span className="mono" style={{ color: "var(--ink-primary)" }}>
                  {data.branch} · {data.base.slice(0, 10)}
                </span>
              </div>
              <pre className="terminal-mini" style={{ maxBlockSize: 110 }}>
                {data.status
                  .map((s) =>
                    s.startsWith("??")
                      ? "未跟踪 " + s.slice(3)
                      : [s[0] !== " " ? "暂存 " + s[0] : "", s[1] !== " " ? "未暂存 " + s[1] : "", s.slice(3)]
                          .filter(Boolean)
                          .join(" ")
                  )
                  .join("\n") || "无本地改动"}
              </pre>
              {!!data.excluded.length && (
                <p className="popover-desc" style={{ color: "var(--amber)" }}>
                  已自动排除敏感文件：{data.excluded.join("、")}
                </p>
              )}
              <pre className="terminal-mini" style={{ maxBlockSize: 100 }}>
                相对 HEAD 的变化{"\n"}
                {data.files.join("\n") || "无"}
              </pre>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                {selected && !update && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      onSelect(undefined);
                      setData(undefined);
                      setOpen(false);
                    }}
                  >
                    恢复默认
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    onSelect({ projectId, ref: data.ref, digest: data.digest });
                    setData(undefined);
                    setOpen(false);
                  }}
                >
                  {update ? "确认迁移并保留原工作区" : "确认本次基线"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
