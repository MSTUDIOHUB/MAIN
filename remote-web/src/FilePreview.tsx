import { lazy, memo, Suspense, useMemo, useState } from "react";
import {
  getFileCategory, getFileExtension, getJsonPreview, getLanguageFromPath, getTablePreview,
  looksBinary, MAX_TABLE_PREVIEW_ROWS,
} from "../../src/lib/filePreviewContent";
import { IconArrowRight, IconChevronDown } from "../../src/components/Icons";
import type { RemoteWorkbenchAction, RemoteWorkbenchResult } from "./protocol";
import { CopyButton, MarkdownView } from "./MarkdownView";
import { ToolButton } from "./ToolButton";

const FileSyntax = lazy(() => import("./FileSyntax").catch(() => ({
  default: ({ text }: { text: string }) => text,
})));

type FileRead = Extract<RemoteWorkbenchResult, { kind: "read" }>;
type Props = {
  data: FileRead;
  startChar?: number;
  zh: boolean;
  locked: boolean;
  read: (action: Extract<RemoteWorkbenchAction, { kind: "read" }>) => void;
};

const Code = memo(function Code({ text, language }: { text: string; language: string }) {
  return <pre className="rw-source"><code>{language === "text" || text.length > 60_000
    ? text : <Suspense fallback={text}><FileSyntax text={text} language={language} /></Suspense>}
  </code></pre>;
});

function ImagePreview({ src, path, zh }: { src: string; path: string; zh: boolean }) {
  const [failed, setFailed] = useState<string>();
  if (failed === src || !src.startsWith("data:image/")) return <p role="alert">{zh ? "无法解码图片" : "Cannot decode image"}</p>;
  return <img className="rw-image" src={src} alt={path} onError={() => setFailed(src)} />;
}

function Table({ data, zh }: Pick<Props, "data" | "zh">) {
  const table = useMemo(() => getTablePreview(data.text, data.path), [data]);
  if (!table.headers.length) return <pre>{data.text}</pre>;
  return <div className="md-root">
    <div className="md-table"><table>
      <thead><tr>{table.headers.map((cell, i) => <th key={i}>{cell}</th>)}</tr></thead>
      <tbody>{table.rows.map((row, i) => <tr key={i}>
        {row.map((cell, j) => <td key={j}>{cell}</td>)}
      </tr>)}</tbody>
    </table></div>
    {(table.truncated || table.hiddenColumns > 0) && <p>{zh
      ? `表格最多显示 ${MAX_TABLE_PREVIEW_ROWS} 行、${table.headers.length} 列，可切换到原文查看本段其余内容。`
      : `Showing up to ${MAX_TABLE_PREVIEW_ROWS} rows and ${table.headers.length} columns. Switch to source for the rest of this section.`}</p>}
  </div>;
}

export function FilePreview({ data, startChar, zh, locked, read }: Props) {
  const { path, text } = data;
  const category = getFileCategory(path);
  const [raw, setRaw] = useState(false);
  const more = data.nextLine != null || data.nextChar != null;
  // A single long line can span several windows, all with line === 1.
  const fromStart = data.line === 1 && !startChar;
  const svg = getFileExtension(path) === "svg";
  const canPreview = fromStart && (category === "markdown" || category === "table" ||
    (!more && (category === "json" || svg)));
  const preview = canPreview && !raw;
  const json = useMemo(() => preview && category === "json" ? getJsonPreview(text, path) : null,
    [category, preview, text, path]);

  if (data.image) return <ImagePreview src={data.image} path={path} zh={zh} />;
  if (category === "image" || category === "binary" || looksBinary(text)) {
    return <p>{zh ? "此文件无法在网页内预览，请在桌面端打开。" : "Preview unavailable. Open this file on the desktop."}</p>;
  }
  if (!text && !data.total) return <p>{zh ? "空文件" : "Empty file"}</p>;
  const language = getLanguageFromPath(path);
  return <>
    <form className="rw-bar" onSubmit={e => {
      e.preventDefault();
      read({ kind: "read", path, line: Number(new FormData(e.currentTarget).get("line")) });
    }}>
      <input type="number" name="line" aria-label={zh ? "行号" : "Line"} min={1} max={data.total || 1}
        required defaultValue={data.line || 1} />
      <span>/ {data.total}</span>
      <ToolButton type="submit" icon={<IconArrowRight className="icon" />} label={zh ? "跳转" : "Go"} disabled={locked} />
    </form>
    <div className="md-panel rw-file">
      <div className="md-bar">
        <span>{getFileExtension(path).toUpperCase() || language}</span>
        {canPreview && <>
          <button type="button" aria-pressed={preview} onClick={() => setRaw(false)}>{zh ? "预览" : "Preview"}</button>
          <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>{zh ? "原文" : "Source"}</button>
        </>}
        <CopyButton text={text} zh={zh} label={zh ? "复制本段" : "Copy section"} />
      </div>
      {json?.error && <p role="alert">{zh ? "无法格式化，显示原文" : "Cannot format, showing source"}</p>}
      {preview && category === "markdown" ? <MarkdownView text={text} zh={zh} />
        : preview && category === "table" ? <Table data={data} zh={zh} />
        : preview && svg ? <ImagePreview src={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(text)} path={path} zh={zh} />
        : <Code text={json?.text ?? text} language={language} />}
    </div>
    {more && <ToolButton icon={<IconChevronDown className="icon" />} label={zh ? "下一段" : "Next"} disabled={locked} onClick={() => read({
      kind: "read", path, line: data.nextLine || data.line, char: data.nextChar ?? undefined, version: data.version,
    })} />}
  </>;
}
