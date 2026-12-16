import {
  useRef,
  useState,
  useEffect,
  type ClipboardEvent,
  type DragEvent,
} from "react";
import { createPortal } from "react-dom";
import { FileText, Paperclip, X } from "lucide-react";
import {
  MAX_FILES,
  MAX_IMAGE,
  MAX_TEXT,
  MAX_TOTAL,
  type Attachment,
} from "@personal-agent/shared";
import "./attachments.css";

const src = (f: Attachment) => "data:" + f.mime + ";base64," + f.data;
async function load(file: File): Promise<Attachment> {
  const text = /\.(md|txt|json|csv)$/i.test(file.name);
  const mime = text ? "text/plain" : file.type;
  if (
    !file.size ||
    (!text && !["image/png", "image/jpeg", "image/webp"].includes(mime))
  )
    throw Error("支持 PNG、JPEG、WebP、TXT、MD、JSON、CSV，不能添加空文件。");
  if (file.size > (text ? MAX_TEXT : MAX_IMAGE))
    throw Error(text ? "文本最大 64 KB" : "单张图片最大 4 MB");
  if (text)
    new TextDecoder("utf8", { fatal: true }).decode(await file.arrayBuffer());
  const data = await new Promise<string>((ok, fail) => {
    const r = new FileReader();
    r.onerror = () => fail(Error("无法读取附件"));
    r.onload = () => ok(String(r.result).split(",")[1]);
    r.readAsDataURL(file);
  });
  const result = { name: file.name, mime: mime as Attachment["mime"], data };
  if (!text) {
    const img = new Image();
    img.src = src(result);
    await img.decode();
    if (img.naturalWidth * img.naturalHeight > 24000000)
      throw Error("图片分辨率过高，请先缩小图片");
  }
  return result;
}

export function FileStrip({
  files,
  remove,
}: {
  files?: Attachment[];
  remove?: (i: number) => void;
}) {
  const [opened, setOpened] = useState<Attachment>();
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (opened) modal.current?.showModal();
  }, [opened]);
  if (!files?.length) return null;
  return (
    <div className="file-strip" aria-label={remove ? "待发送附件" : "任务附件"}>
      {files.map((f, i) => (
        <div className="file-tile" key={i}>
          <button
            type="button"
            aria-label={"预览 " + f.name}
            title={f.name}
            onClick={() => setOpened(f)}
          >
            {f.mime === "text/plain" ? (
              <FileText size={22} />
            ) : (
              <img src={src(f)} alt="" />
            )}
            <span>{f.name}</span>
          </button>
          {remove && (
            <button
              type="button"
              aria-label={"移除 " + f.name}
              onClick={() => remove(i)}
            >
              <X size={14} />
            </button>
          )}
        </div>
      ))}
      {opened &&
        createPortal(
          <dialog
            className="attachment-dialog"
            ref={modal}
            onClose={() => setOpened(undefined)}
            onClick={(e) => {
              if (e.target === modal.current) modal.current.close();
            }}
          >
            <header>
              <strong>{opened.name}</strong>
              <button
                className="btn"
                type="button"
                aria-label="关闭预览"
                onClick={() => modal.current?.close()}
              >
                <X size={16} />
              </button>
            </header>
            {opened.mime === "text/plain" ? (
              <pre>
                {new TextDecoder().decode(
                  Uint8Array.from(atob(opened.data), (c) => c.charCodeAt(0)),
                )}
              </pre>
            ) : (
              <img src={src(opened)} alt={opened.name} />
            )}
          </dialog>,
          document.body,
        )}
    </div>
  );
}

export function useFiles(scope: string, busy: boolean) {
  const [draft, setDraft] = useState<{ scope: string; files: Attachment[] }>({
    scope,
    files: [],
  });
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const files = draft.scope === scope ? draft.files : [];
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setDraft({ scope, files: [] });
    setError("");
    setLoading(false);
  }, [scope]);
  function reset() {
    setDraft({ scope, files: [] });
    setError("");
  }
  async function add(items: FileList) {
    if (!items.length || busy || loading) return;
    const key = generation.current;
    setLoading(true);
    try {
      const batch = Array.from(items);
      if (
        batch.length + files.length > MAX_FILES ||
        batch.reduce((n, f) => n + f.size, 0) +
          files.reduce((n, f) => n + Math.floor((f.data.length * 3) / 4), 0) >
          MAX_TOTAL
      )
        throw Error("每个任务最多 6 个附件，合计 8 MB");
      const next = await Promise.all(batch.map(load));
      if (generation.current === key) {
        setDraft({ scope, files: files.concat(next) });
        setError("");
      }
    } catch (e) {
      if (generation.current === key)
        setError(e instanceof Error ? e.message : "附件读取失败");
    } finally {
      if (generation.current === key) setLoading(false);
    }
  }
  return {
    files,
    reset,
    loading,
    handlers: {
      onDragOver: (e: DragEvent) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      },
      onDrop: (e: DragEvent) => {
        if (e.dataTransfer.files.length) {
          e.preventDefault();
          void add(e.dataTransfer.files);
        }
      },
      onPaste: (e: ClipboardEvent) => {
        if (e.clipboardData.files.length) {
          e.preventDefault();
          void add(e.clipboardData.files);
        }
      },
    },
    button: (
      <>
        <input
          hidden
          multiple
          type="file"
          ref={input}
          accept="image/png,image/jpeg,image/webp,.txt,.md,.csv,.json"
          onChange={(e) => {
            if (e.target.files) void add(e.target.files);
            e.target.value = "";
          }}
        />
        <button
          type="button"
          className="btn btn-ghost"
          disabled={busy || loading}
          title="选择附件，也可粘贴截图或拖入文件"
          aria-label="添加附件"
          onClick={() => input.current?.click()}
        >
          <Paperclip size={16} />
        </button>
      </>
    ),
    strip: (
      <>
        {loading && <small>读取附件中…</small>}
        {error && (
          <div role="alert" className="file-alert">
            {error}
          </div>
        )}
        <FileStrip
          files={files}
          remove={(i) => {
            if (!busy && !loading) {
              setDraft({ scope, files: files.filter((_, j) => j !== i) });
              setError("");
            }
          }}
        />
        {!!files.length && (
          <small className="file-hint">
            附件会发给执行助理，并随本任务的后续补充和交接传递。
          </small>
        )}
      </>
    ),
  };
}
