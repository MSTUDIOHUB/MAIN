import { Fragment, useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { IconSearch } from "./Icons";
import { useAutoHideScrollbar } from "./useAutoHideScrollbar";
import { getWorkspaceFileIcon } from "./workspaceFileIcon";
import "./ComposerFilePicker.css";

// Let long asset names wrap at underscores before splitting a word or extension.
function breakable(text: string) {
  return text.split("_").map((part, index) => index === 0 ? part : <Fragment key={index}>_<wbr />{part}</Fragment>);
}

function highlightMatch(text: string, query: string) {
  const start = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (start < 0) return breakable(text);
  const end = start + query.length;
  return <>{breakable(text.slice(0, start))}<mark>{breakable(text.slice(start, end))}</mark>{breakable(text.slice(end))}</>;
}

export default function ComposerFilePicker({
  popupRef, search, language, query, items, matchCount, highlighted, loading, hasWorkspace, onHighlight, onSelect,
}: {
  popupRef: Ref<HTMLDivElement>;
  search?: ReactNode;
  language: "zh" | "en";
  query: string;
  items: readonly string[];
  matchCount: number;
  highlighted: number;
  loading: boolean;
  hasWorkspace: boolean;
  onHighlight: (index: number) => void;
  onSelect: (path: string) => void;
}) {
  const zh = language === "zh";
  const activeFile = useRef<HTMLButtonElement>(null);
  const handleScroll = useAutoHideScrollbar();
  useLayoutEffect(() => {
    const button = activeFile.current;
    if (!button?.parentElement) return;
    const reveal = () => button.scrollIntoView({ block: "nearest" });
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(button.parentElement);
    return () => resize.disconnect();
  }, [highlighted, items]);

  const status = !hasWorkspace ? (zh ? "请先选择工作区" : "Select a workspace first")
    : loading ? (zh ? "正在加载文件…" : "Loading files…")
    : matchCount ? null
    : query ? (zh ? "无匹配文件" : "No matching files")
    : (zh ? "项目中没有文件" : "No files in this project");
  const countLabel = query
    ? (zh ? `匹配 ${matchCount} 个文件` : `${matchCount} ${matchCount === 1 ? "match" : "matches"}`)
    : (zh ? `共 ${matchCount} 个文件` : `${matchCount} ${matchCount === 1 ? "file" : "files"}`);

  return (
    <div ref={popupRef} data-testid="file-picker-menu" className="composer-file-picker">
      <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--surface-border-soft)] px-4 py-2.5">
        <IconSearch className="size-4 text-[var(--surface-text-muted)]" aria-hidden="true" />
        {search || <span className="min-w-0 truncate">
          {query || (zh ? "输入关键词搜索文件..." : "Type to search files...")}
        </span>}
        {hasWorkspace && !loading && (
          <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--surface-text-muted)]">
            {countLabel}
          </span>
        )}
      </div>
      {status ? <p role="status" className="px-4 py-5 text-center text-[var(--surface-text-muted)]">{status}</p> : (
        <div className="auto-hide-scrollbar min-h-0 scroll-py-1.5 overflow-y-auto overscroll-contain p-1.5"
          role="group" aria-label={zh ? "项目文件" : "Project files"} onScroll={handleScroll}>
          {items.map((path, index) => {
            const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
            const name = path.slice(split + 1);
            const directory = path.slice(0, split + 1);
            const { icon: FileIcon, className } = getWorkspaceFileIcon(name);
            const active = index === highlighted;
            return (
              <button type="button" key={path} ref={active ? activeFile : undefined}
                className="composer-file-option" aria-current={active} aria-label={path} title={path}
                onMouseDown={event => event.preventDefault()}
                onMouseMove={() => { if (!active) onHighlight(index); }}
                onFocus={() => onHighlight(index)} onClick={() => onSelect(path)}>
                <FileIcon aria-hidden="true" className={`size-[18px] ${className}`} />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium whitespace-pre-wrap text-balance [overflow-wrap:anywhere] text-[var(--surface-text-strong)]">
                    {highlightMatch(name, query)}
                  </span>
                  <span dir="rtl" className="composer-file-directory block truncate text-left">
                    <bdi dir="ltr">{directory ? highlightMatch(directory, query) : zh ? "项目根目录" : "Project root"}</bdi>
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
