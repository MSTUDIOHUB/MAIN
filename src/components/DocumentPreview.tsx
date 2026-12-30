import { useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { readDocument, type ReadDocumentResult } from "../lib/ipc";
import { getFileExtension } from "../lib/filePreviewContent";
import InteractiveTable from "./InteractiveTable";

const media: Record<string, string> = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg" };

export function ExtractedTable({ rows, language }: { rows: string[][]; language: "zh" | "en" }) {
  const [headings, ...body] = rows;
  if (!headings?.length || headings.length > 64 || body.length * headings.length > 20_000) return null;
  return <InteractiveTable size={12} headings={headings} labels={headings} language={language}
    rows={body.map((values, i) => ({
      values, node: <tr key={i}>{values.map((value, j) =>
        <td key={j} className="border-b border-[var(--surface-border-soft)] px-3 py-2 align-top whitespace-pre-wrap">{value}</td>)}</tr>,
    }))} />;
}

// Opt-in, project-scoped preview. Never embed a file:// document, execute a macro,
// play media automatically or fetch links from a workbook or a PDF.
export default function DocumentPreview({ path, workspace, language, children, fallback }: {
  path: string; workspace: string; language: "zh" | "en"; children: ReactNode; fallback: ReactNode;
}) {
  const zh = language === "zh";
  const ext = getFileExtension(path);
  const mime = Object.prototype.hasOwnProperty.call(media, ext) ? media[ext] : undefined;
  const supported = !!workspace && (!!mime || ["pdf", "docx", "pptx", "xlsx", "epub"].includes(ext));
  const [active, setActive] = useState(false);
  const [doc, setDoc] = useState<ReadDocumentResult>();
  const [index, setIndex] = useState(0);
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!active || !supported) return;
    let cancelled = false;
    let objectUrl = "";
    const load = async () => {
      if (mime) {
        const data = await invoke<ArrayBuffer>("read_workspace_media", { path, workspace });
        if (cancelled) return;
        objectUrl = URL.createObjectURL(new Blob([data], { type: mime }));
        setUrl(objectUrl);
      } else {
        const result = await readDocument(path, 20_000, 100, undefined, undefined, undefined, workspace, false);
        if (!result?.content?.trim() && !result?.blocks?.length) throw Error("No readable content");
        if (!cancelled) setDoc(result);
      }
    };
    void load().catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [active, mime, path, supported, workspace]);
  const block = doc?.blocks?.[index];
  const rows = block?.sheet ? block.text.split("\n").map(line => line.split("\t")) : null;
  return <div className="flex flex-col items-center gap-3 px-4 py-5 text-xs text-[var(--surface-text-muted)]">
    {!supported || failed ? fallback : !active ?
      <button type="button" className="rounded-lg border border-[var(--surface-border)] px-4 py-2 hover:bg-[var(--surface-2)]"
        data-testid="file-preview-content" onClick={() => setActive(true)}>
        {mime ? (zh ? "预览媒体" : "Preview media") : (zh ? "预览文档内容" : "Preview document contents")}
      </button> : url ? (mime?.startsWith("video/") ?
        <video controls playsInline src={url} className="w-full rounded-lg" onError={() => setFailed(true)} />
        : <audio controls src={url} className="w-full" onError={() => setFailed(true)} />) : doc ?
      <div className="w-full min-w-0 space-y-3" data-testid="file-document-preview">
        <div className="flex flex-wrap items-center gap-2">
          <span>{zh ? "内容摘录" : "Extracted contents"}</span>
          {doc.truncated && <span>{zh ? "部分内容" : "Truncated"}</span>}
          {doc.blocks?.length > 1 && <select className="max-w-full rounded border border-[var(--surface-border)] p-1 bg-[var(--surface-2)]"
            value={index} onChange={e => setIndex(Number(e.target.value))} aria-label={zh ? "文档区段" : "Section"}>
            {doc.blocks.map((b, i) => <option key={i} value={i}>{b.sourceLabel || i + 1}</option>)}
          </select>}
        </div>
        {rows && rows.length > 1 && rows[0].length <= 64 && rows.length * rows[0].length <= 20_000
          ? <ExtractedTable key={index} rows={rows} language={language} />
          : <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--surface-text)]">{block?.text || doc.content}</div>}
      </div> : <span role="status">{zh ? "正在读取…" : "Loading…"}</span>}
    {failed && <span role="status">{zh ? "无法预览，文件过大或格式不受支持。" : "Preview unavailable. Check size and format."}</span>}
    {children}
  </div>;
}
