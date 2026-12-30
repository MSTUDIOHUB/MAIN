import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-async";
import oneLight from "react-syntax-highlighter/dist/esm/styles/prism/one-light";
import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus";
import {
  createIcon,
  IconArrowLeft,
  IconCheck,
  IconClose,
  IconCopy,
  IconEllipsis,
  IconExpand,
  IconExternalLink,
  IconFileArchive,
  IconFileCode,
  IconFileConfig,
  IconFileJson,
  IconFileMarkdown,
  IconFileTable,
  IconFileText,
  IconFolder,
  IconImageIcon,
  IconInfo,
  IconRefresh,
  IconTrash,
  IconWrapText,
} from "./Icons";
import DocumentPreview from "./DocumentPreview";
import MarkdownRenderer from "./MarkdownRenderer";
import WorkspaceTreePanel from "./WorkspaceTreePanel";
import { useAppStore } from "../store/useAppStore";
import { useActiveThemePalette, useEffectiveThemeMode } from "./useThemePalette";
import { getFilePreviewStrategy } from "../lib/filePreviewStrategy";
import {
  getFileCategory, getFileExtension, getFileName, getJsonPreview, getLanguageFromPath,
  getTablePreview, looksBinary, MAX_TABLE_PREVIEW_ROWS, type FileCategory,
} from "../lib/filePreviewContent";
import { getFileMetadata, readWorkspaceImage } from "../lib/ipc";
import { useExternalFileOpen } from "../lib/useExternalFileOpen";
import "./DocumentReader.css";

const CODE_FONT_FAMILY = "'JetBrains Mono', 'Fira Code', Menlo, Monaco, 'Courier New', monospace";
const IconOutline = createIcon(<path d="M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11" />);
type FileViewMode = "preview" | "raw";
type OutlineSection = { label: string; level: number; target: HTMLElement };

function formatFileSize(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const precision = value >= 10 || unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(precision)} ${units[unitIndex]}`;
}

function getFileViewerPalette(isLight: boolean, codeBg: string) {
  return {
    surfaceBg: isLight ? "var(--surface-2)" : "var(--surface-1)",
    surfaceBorder: "var(--surface-border-soft)",
    text: "var(--surface-text-strong)",
    muted: "var(--surface-text-muted)",
    subtle: "var(--surface-text-subtle)",
    buttonActiveBg: "var(--surface-text-strong)",
    buttonActiveText: "var(--surface-0)",
    codeBg,
    lineNumber: "var(--surface-text-subtle)",
    tableHeaderBg: isLight ? "color-mix(in srgb, var(--surface-3) 82%, var(--surface-2))" : "var(--surface-2)",
    tableRowAlt: isLight ? "color-mix(in srgb, var(--surface-3) 34%, var(--surface-2))" : "color-mix(in srgb, var(--surface-2) 45%, transparent)",
  };
}

function getFileDisplayMeta(category: FileCategory, fileLang: string, filePath: string) {
  const ext = getFileExtension(filePath);
  if (category === "markdown") return { label: "Markdown", Icon: IconFileMarkdown };
  if (category === "image") return { label: ext ? ext.toUpperCase() : "Image", Icon: IconImageIcon };
  if (category === "binary") return { label: ext ? ext.toUpperCase() : "Binary", Icon: IconFileArchive };
  if (category === "json") return { label: ext === "jsonc" ? "JSONC" : "JSON", Icon: IconFileJson };
  if (category === "table") return { label: ext === "tsv" ? "TSV" : "CSV", Icon: IconFileTable };
  if (category === "config") return { label: ext ? ext.toUpperCase() : "Config", Icon: IconFileConfig };
  if (category === "unity") return { label: "Unity YAML", Icon: IconFileConfig };
  if (fileLang === "text" || fileLang === "plaintext") return { label: "Text", Icon: IconFileText };
  return { label: fileLang, Icon: IconFileCode };
}

function outlineLabel(label: string): string {
  return label.replace(/(^|[\s(])(?:[\w.\-]+[\\/])+([^\s/\\]+\.[\w-]+)/gu, "$1$2");
}

function WorkspaceImage({
  path,
  workspace,
  zh,
  expanded = false,
  onExpand,
}: {
  path: string;
  workspace: string;
  zh: boolean;
  expanded?: boolean;
  onExpand?: () => void;
}) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    setUrl("");
    setError("");
    readWorkspaceImage(path, workspace).then(
      image => {
        if (cancelled) return;
        if (image?.startsWith("data:image/")) setUrl(image);
        else setError(zh ? "未收到图片预览" : "No image preview received");
      },
      cause => { if (!cancelled) setError(String(cause)); },
    );
    return () => { cancelled = true; };
  }, [path, workspace, zh]);

  if (error) return <div role="alert" className="px-4 py-8 text-center text-xs text-[var(--surface-text-muted)]">{error}</div>;
  if (!url) return <div role="status" className="px-4 py-8 text-center text-xs text-[var(--surface-text-muted)]">{zh ? "加载中..." : "Loading..."}</div>;

  const image = (
    <img
      src={url}
      alt={getFileName(path)}
      className={expanded ? undefined : "max-h-[70vh] max-w-full rounded-lg border object-contain"}
      style={expanded ? undefined : { borderColor: "var(--surface-border-soft)", backgroundColor: "var(--surface-1)" }}
      onError={() => setError(zh ? "图片解码失败，请使用默认应用打开。" : "Cannot decode image. Try the default app.")}
    />
  );

  if (!expanded && onExpand) {
    return (
      <button
        type="button"
        onClick={onExpand}
        title={zh ? "点击大窗口查看图片" : "Click to inspect image"}
        aria-label={zh ? "点击大窗口查看图片" : "Click to inspect image"}
        className="group cursor-zoom-in rounded-lg transition-transform focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--accent-light)]"
      >
        {image}
      </button>
    );
  }
  return image;
}

function FileViewerPanel({
  filePath,
  workspace,
  fileContent,
  fileWindow,
  fileError,
  fileLoading,
  fileCategory,
  fileLang,
  fileName,
  themeMode,
  uiLanguage,
  onLoadNextWindow,
  onBack,
  onClose,
}: {
  filePath: string;
  workspace: string;
  fileContent: string;
  fileWindow: {
    startLine: number;
    endLine: number;
    totalLines: number;
    totalChars: number;
    truncated: boolean;
    nextStartLine?: number | null;
  } | null;
  fileError: string | null;
  fileLoading: boolean;
  fileCategory: FileCategory;
  fileLang: string;
  fileName: string;
  themeMode: "light" | "dark" | "black";
  uiLanguage: "zh" | "en";
  onLoadNextWindow: () => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const zh = uiLanguage === "zh";
  const [copyFeedback, setCopyFeedback] = useState<"copied" | "error">();
  const [wrapLines, setWrapLines] = useState(false);
  const [viewMode, setViewMode] = useState<FileViewMode>("preview");
  const [fileSizeBytes, setFileSizeBytes] = useState<number | undefined>(undefined);
  const [expanded, setExpanded] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [sections, setSections] = useState<OutlineSection[]>([]);
  const [currentSection, setCurrentSection] = useState(0);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const panelScrollRef = useRef<HTMLDivElement>(null);
  const modalScrollRef = useRef<HTMLDivElement>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const outlineTriggerRef = useRef<HTMLButtonElement>(null);
  const scrollRatioRef = useRef<number | null>(null);

  useEffect(() => {
    setCopyFeedback(undefined);
    setViewMode("preview");
    setWrapLines(false);
    setExpanded(false);
    setOutlineOpen(false);
    scrollRatioRef.current = null;
  }, [fileCategory, filePath]);

  useEffect(() => {
    if (!copyFeedback) return;
    const timer = window.setTimeout(() => setCopyFeedback(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [copyFeedback]);

  useEffect(() => {
    let cancelled = false;
    setFileSizeBytes(undefined);
    if (!filePath || fileCategory === "image") return;
    getFileMetadata(filePath, workspace)
      .then((metadata) => {
        if (!cancelled) setFileSizeBytes(metadata.sizeBytes);
      })
      .catch(() => {
        if (!cancelled) setFileSizeBytes(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [fileCategory, filePath, workspace]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(fileContent);
      setCopyFeedback("copied");
    } catch {
      setCopyFeedback("error");
    }
  };

  const toggleExpanded = useCallback((open: boolean) => {
    const activeBox = open ? panelScrollRef.current : modalScrollRef.current;
    if (activeBox) {
      const range = activeBox.scrollHeight - activeBox.clientHeight;
      if (open || range > 0) scrollRatioRef.current = activeBox.scrollTop / Math.max(1, range);
    }
    setOutlineOpen(false);
    setExpanded(open);
  }, []);

  useLayoutEffect(() => {
    const modal = dialogRef.current;
    if (expanded) {
      if (modal && !modal.open) modal.showModal();
    }
    const targetBox = expanded ? modalScrollRef.current : panelScrollRef.current;
    if (targetBox && scrollRatioRef.current !== null) {
      targetBox.scrollTop = scrollRatioRef.current * Math.max(0, targetBox.scrollHeight - targetBox.clientHeight);
    }
    if (!expanded && scrollRatioRef.current !== null) {
      expandButtonRef.current?.focus({ preventScroll: true });
    }
    return () => {
      modal?.close();
    };
  }, [expanded]);

  const isLight = themeMode === "light";
  const themePalette = useActiveThemePalette();
  const palette = useMemo(
    () => getFileViewerPalette(isLight, themePalette.codeSurface.background),
    [isLight, themePalette.codeSurface.background],
  );
  const displayMeta = useMemo(() => getFileDisplayMeta(fileCategory, fileLang, filePath), [fileCategory, fileLang, filePath]);
  const HeaderIcon = displayMeta.Icon;
  const jsonPreview = useMemo(() => fileCategory === "json" ? getJsonPreview(fileContent, filePath) : null, [fileCategory, fileContent, filePath]);
  const tablePreview = useMemo(() => fileCategory === "table" ? getTablePreview(fileContent, filePath) : null, [fileCategory, fileContent, filePath]);
  const syntaxTheme = isLight ? oneLight : vscDarkPlus;
  const firstSourceLine = fileWindow?.startLine || 1;
  const hasPreviewToggle = firstSourceLine === 1 && (fileCategory === "json" || fileCategory === "table" || fileCategory === "markdown");
  const showPreview = hasPreviewToggle && viewMode === "preview";
  const isMarkdownPreview = fileCategory === "markdown" && showPreview;
  const isTablePreview = fileCategory === "table" && showPreview;
  const canShowActions = !fileLoading && !fileError;
  const canCopy = canShowActions && fileCategory !== "image" && fileCategory !== "binary";
  const canExpand = canShowActions && fileCategory !== "binary";
  const canToggleWrap = canCopy && !isMarkdownPreview && !isTablePreview;

  const relativePath = useMemo(() => {
    if (workspace && filePath.startsWith(workspace)) {
      return filePath.slice(workspace.length).replace(/^[/\\]+/, "") || fileName;
    }
    return filePath;
  }, [fileName, filePath, workspace]);
  const formattedSize = formatFileSize(fileSizeBytes);
  const hasMoreFileContent = !!fileWindow?.truncated && !!fileWindow.nextStartLine;
  const previewSizeBytes = fileSizeBytes ?? fileWindow?.totalChars ?? (fileContent ? fileContent.length : undefined);
  const previewStrategy = useMemo(() => getFilePreviewStrategy({
    path: filePath,
    sizeBytes: previewSizeBytes,
    isBinary: fileCategory === "binary",
  }), [fileCategory, filePath, previewSizeBytes]);
  const externalOpen = useExternalFileOpen({ path: filePath, workspace, language: uiLanguage });

  // Derive Markdown outline from rendered headings inside the modal reader.
  useLayoutEffect(() => {
    if (!expanded || !isMarkdownPreview || !modalScrollRef.current) {
      setSections([]);
      return;
    }
    const headings = modalScrollRef.current.querySelectorAll<HTMLElement>("[data-markdown-heading-level]");
    setSections(Array.from(headings, target => ({
      label: (target.dataset.markdownHeadingText ?? target.textContent ?? "").trim(),
      level: Number(target.dataset.markdownHeadingLevel),
      target,
    })).filter(item => item.label));
  }, [expanded, fileContent, filePath, isMarkdownPreview]);

  useLayoutEffect(() => {
    if (!expanded || sections.length < 2 || !modalScrollRef.current) return;
    const box = modalScrollRef.current;
    const update = () => {
      const range = box.scrollHeight - box.clientHeight;
      const edge = box.getBoundingClientRect().top + 50;
      let index = 0;
      while (index + 1 < sections.length && sections[index + 1].target.getBoundingClientRect().top <= edge) index++;
      setCurrentSection(range > 1 && range - box.scrollTop < 2 ? sections.length - 1 : index);
    };
    const observer = new ResizeObserver(update);
    observer.observe(box);
    box.addEventListener("scroll", update);
    update();
    return () => {
      observer.disconnect();
      box.removeEventListener("scroll", update);
    };
  }, [expanded, sections]);

  useEffect(() => {
    if (!outlineOpen) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOutlineOpen(false);
      outlineTriggerRef.current?.focus();
    };
    document.addEventListener("keydown", dismiss, true);
    return () => document.removeEventListener("keydown", dismiss, true);
  }, [outlineOpen]);

  const jumpToSection = (target: HTMLElement) => {
    const box = modalScrollRef.current;
    if (!box) return;
    box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 20;
    if (outlineOpen) box.focus({ preventScroll: true });
    setOutlineOpen(false);
  };

  const openButtonLabel = externalOpen.opening
    ? (zh ? "打开中..." : "Opening...")
    : (zh ? "默认应用打开" : "Open in Default App");
  const externalAriaLabel = zh ? "使用系统默认应用打开文件" : "Open with the system default app";
  const copyTitle = copyFeedback === "copied"
    ? (zh ? "已复制" : "Copied")
    : copyFeedback === "error"
    ? (zh ? "复制失败" : "Copy failed")
    : (zh ? "复制内容" : "Copy contents");
  const CopyGlyph = copyFeedback === "copied" ? IconCheck : copyFeedback === "error" ? IconInfo : IconCopy;
  const wrapLabel = zh ? "自动换行" : "Wrap lines";
  const expandLabel = zh ? "展开查看" : "Expand file";
  const expandTitle = zh ? "大窗口查看" : "Open in large viewer";
  const backLabel = zh ? "返回" : "Back";
  const closePanelLabel = zh ? "关闭文件面板" : "Close file panel";
  const closeReaderLabel = zh ? "退出预览" : "Close preview";
  const tocLabel = zh ? "文档目录" : "Document outline";

  const externalOnlyText = previewStrategy.reason === "office"
    ? (zh
      ? "Office 文件更适合使用系统默认应用查看和编辑。"
      : "Office files are best viewed and edited in the system default app.")
    : (zh
      ? "此文件类型暂不支持内联预览，建议使用系统默认应用打开。"
      : "Inline preview is not available for this file type. Use the system default app instead.");

  const largeFileRecommendation = fileCategory !== "image" && previewStrategy.reason === "largeFile"
    ? (zh
      ? `文件较大（${formatFileSize(previewStrategy.sizeBytes)}），建议使用系统默认应用打开；仍可继续分段预览。`
      : `This file is large (${formatFileSize(previewStrategy.sizeBytes)}). Opening it in the system default app is recommended; segmented preview remains available.`)
    : "";

  const windowSummary = fileWindow && !fileError && fileCategory !== "image" && fileCategory !== "binary"
    ? (zh
      ? `第 ${fileWindow.startLine}-${fileWindow.endLine} 行 / 共 ${fileWindow.totalLines} 行`
      : `Lines ${fileWindow.startLine}-${fileWindow.endLine} of ${fileWindow.totalLines}`)
    : "";

  const renderSyntaxBlock = (content: string, language: string, modal = false) => (
    <div
      className={wrapLines ? "min-h-full overflow-hidden" : "min-h-full overflow-x-auto"}
      style={{ backgroundColor: palette.codeBg }}
    >
      <SyntaxHighlighter
        style={syntaxTheme}
        language={language}
        PreTag="div"
        showLineNumbers
        startingLineNumber={firstSourceLine}
        wrapLongLines={wrapLines}
        lineNumberStyle={{ color: palette.lineNumber, minWidth: "3.2em", paddingRight: "1em", userSelect: "none" }}
        customStyle={{
          margin: 0,
          padding: modal ? "20px 24px 36px" : "14px 16px 28px",
          background: "transparent",
          color: palette.text,
          fontFamily: CODE_FONT_FAMILY,
          fontSize: modal ? "13px" : "12px",
          lineHeight: modal ? 1.72 : 1.68,
          overflowX: wrapLines ? "hidden" : "auto",
          whiteSpace: wrapLines ? "pre-wrap" : "pre",
        }}
        codeTagProps={{
          style: {
            fontFamily: CODE_FONT_FAMILY,
            fontSize: "inherit",
            whiteSpace: wrapLines ? "pre-wrap" : "pre",
            wordBreak: wrapLines ? "break-word" : "normal",
          },
        }}
      >
        {content || " "}
      </SyntaxHighlighter>
    </div>
  );

  const renderJsonViewer = (modal = false) => {
    const preview = jsonPreview || { text: fileContent, error: null };
    const content = showPreview ? preview.text : fileContent;
    return (
      <>
        {showPreview && preview.error && (
          <div className="workbench-panel-banner" data-tone="danger">
            {zh ? "JSON 解析失败，已显示原文：" : "JSON parse failed, showing raw text: "}
            {preview.error}
          </div>
        )}
        {renderSyntaxBlock(content, "json", modal)}
      </>
    );
  };

  const renderTableViewer = (modal = false) => {
    if (!showPreview) return renderSyntaxBlock(fileContent, fileLang === "text" ? "csv" : fileLang, modal);
    if (!tablePreview || tablePreview.headers.length === 0) {
      return (
        <div className="px-4 py-12 text-center text-[13px] text-[var(--surface-text-muted)]">
          {zh ? "表格为空，暂无可预览内容。" : "The table is empty."}
        </div>
      );
    }

    return (
      <div className="min-h-full overflow-auto" style={{ backgroundColor: modal ? "transparent" : palette.surfaceBg }}>
        <table className="w-full min-w-max border-separate border-spacing-0 text-left text-[12px]">
          <thead>
            <tr>
              {tablePreview.headers.map((header, index) => (
                <th
                  key={`${header}-${index}`}
                  className="sticky top-0 z-10 border-b border-r px-3.5 py-2.5 font-semibold last:border-r-0"
                  style={{ borderColor: palette.surfaceBorder, backgroundColor: palette.tableHeaderBg, color: palette.text }}
                >
                  {header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tablePreview.rows.map((row, rowIndex) => (
              <tr key={rowIndex} style={{ backgroundColor: rowIndex % 2 === 0 ? "transparent" : palette.tableRowAlt }}>
                {row.map((cell, columnIndex) => (
                  <td
                    key={`${rowIndex}-${columnIndex}`}
                    className="max-w-[360px] border-b border-r px-3.5 py-2 font-mono last:border-r-0"
                    style={{ borderColor: palette.surfaceBorder, color: "var(--surface-text)" }}
                    title={cell}
                  >
                    <span className="block truncate">{cell || " "}</span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {(tablePreview.truncated || tablePreview.hiddenColumns > 0) && (
          <div className="workbench-panel-banner" data-tone="info">
            {zh
              ? `仅显示前 ${MAX_TABLE_PREVIEW_ROWS} 行${tablePreview.hiddenColumns > 0 ? `，另有 ${tablePreview.hiddenColumns} 列未显示` : ""}。`
              : `Showing the first ${MAX_TABLE_PREVIEW_ROWS} rows${tablePreview.hiddenColumns > 0 ? ` with ${tablePreview.hiddenColumns} hidden columns` : ""}.`}
          </div>
        )}
      </div>
    );
  };

  const renderPreviewModeControl = () => hasPreviewToggle && (
    <div className="workbench-panel-segmented" role="group" aria-label={zh ? "预览模式" : "View mode"}>
      <button type="button" aria-pressed={viewMode === "preview"} onClick={() => setViewMode("preview")}>
        {zh ? "预览" : "Preview"}
      </button>
      <button type="button" aria-pressed={viewMode === "raw"} onClick={() => setViewMode("raw")}>
        {zh ? "原文" : "Raw"}
      </button>
    </div>
  );

  const renderContent = (modal: boolean) => {
    if (fileCategory === "json") return renderJsonViewer(modal);
    if (fileCategory === "table") return renderTableViewer(modal);
    if (fileCategory === "markdown") {
      if (showPreview) {
        return (
          <article className="reader-document" aria-label={fileName}>
            <MarkdownRenderer
              content={fileContent}
              baseFontSize={modal ? 15 : 13}
              sourceId={modal ? `file-modal:${filePath}` : `file:${filePath}`}
            />
          </article>
        );
      }
      return renderSyntaxBlock(fileContent, "markdown", modal);
    }
    if (fileCategory === "image") {
      return (
        <div className={modal ? "file-reader-stage is-image" : "flex min-h-full items-center justify-center p-5"}>
          <WorkspaceImage
            key={`${filePath}:${modal ? "modal" : "panel"}`}
            path={filePath}
            workspace={workspace}
            zh={zh}
            expanded={modal}
            onExpand={!modal ? () => toggleExpanded(true) : undefined}
          />
        </div>
      );
    }
    return renderSyntaxBlock(fileContent, fileCategory === "unity" ? "yaml" : fileLang, modal);
  };

  const hasOutline = isMarkdownPreview && sections.length > 1;
  const topHeadingLevel = hasOutline ? Math.min(...sections.map(section => section.level)) : 1;
  const outlineNav = hasOutline && (
    <nav className="reader-contents" aria-label={tocLabel}>
      <h3>{zh ? "目录" : "Contents"}</h3>
      {sections.map(({ label, level, target }, index) => (
        <button
          key={index}
          type="button"
          aria-current={currentSection === index ? "location" : undefined}
          onClick={() => jumpToSection(target)}
          style={{ paddingLeft: 10 + 12 * (level - topHeadingLevel) }}
          title={label}
        >
          {outlineLabel(label)}
        </button>
      ))}
    </nav>
  );

  const metaParts = [displayMeta.label, formattedSize].filter(Boolean).join(" · ");

  return (
    <div className="flex h-full min-h-0 flex-col bg-transparent text-[var(--surface-text)]" style={{ contain: "layout paint style" }}>
      <header data-testid="file-panel-header" className="workbench-panel-header">
        <button
          type="button"
          onClick={onBack}
          aria-label={backLabel}
          title={backLabel}
          className="workbench-panel-icon-button shrink-0"
        >
          <IconArrowLeft aria-hidden="true" className="h-4 w-4" />
        </button>
        <HeaderIcon aria-hidden="true" className="workbench-panel-header-icon" />
        <h2 className="workbench-panel-header-title" title={filePath}>
          {fileName}
        </h2>
        <div className="workbench-panel-header-actions">
          {canToggleWrap && (
            <button
              type="button"
              data-testid="file-viewer-wrap-toggle"
              aria-pressed={wrapLines}
              aria-label={wrapLabel}
              title={wrapLabel}
              onClick={() => setWrapLines((value) => !value)}
              className="workbench-panel-icon-button"
            >
              <IconWrapText aria-hidden="true" className="h-4 w-4" />
            </button>
          )}
          {canCopy && (
            <button
              type="button"
              aria-label={copyTitle}
              title={copyTitle}
              data-state={copyFeedback}
              onClick={() => void handleCopy()}
              className="workbench-panel-icon-button"
            >
              <CopyGlyph aria-hidden="true" className="h-4 w-4" />
            </button>
          )}
          {canExpand && (
            <button
              ref={expandButtonRef}
              type="button"
              data-testid="file-viewer-expand"
              aria-label={expandLabel}
              title={expandTitle}
              onClick={() => toggleExpanded(true)}
              className="workbench-panel-icon-button"
            >
              <IconExpand aria-hidden="true" className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            onClick={() => void externalOpen.openExternalFile()}
            disabled={externalOpen.opening || !filePath}
            aria-label={externalAriaLabel}
            title={externalAriaLabel}
            className="workbench-panel-icon-button"
          >
            <IconExternalLink aria-hidden="true" className="h-4 w-4" />
          </button>
          <span className="workbench-panel-divider" role="separator" aria-orientation="vertical" />
          <button
            type="button"
            onClick={onClose}
            className="workbench-panel-icon-button"
            title={closePanelLabel}
            aria-label={closePanelLabel}
          >
            <IconClose aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div className="workbench-panel-subbar">
        <div className="flex min-w-0 items-center gap-1.5" title={filePath}>
          <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--surface-text-muted)]">{relativePath}</span>
          {metaParts && (
            <span className="shrink-0 whitespace-nowrap text-[11px] text-[var(--surface-text-subtle)]">
              · {metaParts}
            </span>
          )}
        </div>
        {renderPreviewModeControl()}
      </div>

      {externalOpen.error && (
        <div role="alert" className="workbench-panel-banner" data-tone="danger">
          {externalOpen.error}
        </div>
      )}
      {largeFileRecommendation && !fileError && (
        <div className="workbench-panel-banner" data-tone="warning">
          <span>{largeFileRecommendation}</span>
        </div>
      )}
      {windowSummary && (
        <div className="workbench-panel-banner" data-tone="info">
          <span className="tabular-nums">{windowSummary}</span>
          {hasMoreFileContent && (
            <button
              type="button"
              onClick={onLoadNextWindow}
              disabled={fileLoading}
              className="workbench-panel-chip-button"
            >
              {fileLoading ? (zh ? "加载中..." : "Loading...") : (zh ? "加载下一段" : "Load Next")}
            </button>
          )}
        </div>
      )}

      <div ref={panelScrollRef} className="min-h-0 flex-1 overflow-auto overscroll-contain">
        {fileLoading && !fileContent ? (
          <div role="status" className="px-4 py-6 text-[12px] text-[var(--surface-text-muted)]">
            {zh ? "加载中..." : "Loading..."}
          </div>
        ) : fileCategory === "binary" ? (
          <DocumentPreview key={JSON.stringify([workspace, filePath])} path={filePath} workspace={workspace}
            language={uiLanguage} fallback={<>
            <IconFileText className="h-11 w-11 opacity-35" aria-hidden="true" />
            <div className="max-w-[320px] text-center text-[13px] leading-relaxed">{externalOnlyText}</div>
            <div className="font-mono text-[11.5px] opacity-70">{fileName}</div>
            </>}>
            <button
              type="button"
              onClick={() => void externalOpen.openExternalFile()}
              disabled={externalOpen.opening || !filePath}
              className="theme-plan-primary mt-1 inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-[9px] px-4 text-[12.5px] font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              title={externalAriaLabel}
              aria-label={externalAriaLabel}
            >
              <IconExternalLink className="h-4 w-4" aria-hidden="true" />
              <span>{openButtonLabel}</span>
            </button>
          </DocumentPreview>
        ) : fileError ? (
          <div role="alert" className="workbench-panel-banner" data-tone="danger">
            {fileError}
          </div>
        ) : (
          renderContent(false)
        )}
      </div>

      {expanded && (
        <dialog
          ref={dialogRef}
          data-testid="file-reader-dialog"
          className="document-reader is-file-reader"
          aria-label={fileName}
          onCancel={event => { event.preventDefault(); toggleExpanded(false); }}
          onClick={event => { if (event.target === event.currentTarget) toggleExpanded(false); }}
        >
          <header className="reader-header">
            <div className="reader-title">
              <HeaderIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--surface-text-muted)]" />
              <span title={filePath}>{fileName}</span>
              {metaParts && <em className="reader-subtitle not-italic">{metaParts}</em>}
            </div>
            <div className="reader-header-tools">
              {renderPreviewModeControl()}
              <div className="reader-actions">
                {hasOutline && (
                  <button
                    ref={outlineTriggerRef}
                    type="button"
                    data-testid="file-reader-outline"
                    className="reader-outline-button"
                    aria-label={tocLabel}
                    aria-expanded={outlineOpen}
                    title={tocLabel}
                    onClick={() => setOutlineOpen(value => !value)}
                  >
                    <IconOutline className="size-4" />
                  </button>
                )}
                {canToggleWrap && (
                  <button
                    type="button"
                    aria-pressed={wrapLines}
                    aria-label={wrapLabel}
                    title={wrapLabel}
                    onClick={() => setWrapLines(value => !value)}
                  >
                    <IconWrapText className="size-4" />
                  </button>
                )}
                {canCopy && (
                  <button
                    type="button"
                    aria-label={copyTitle}
                    title={copyTitle}
                    data-state={copyFeedback}
                    onClick={() => void handleCopy()}
                  >
                    <CopyGlyph className="size-4" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void externalOpen.openExternalFile()}
                  disabled={externalOpen.opening || !filePath}
                  aria-label={externalAriaLabel}
                  title={externalAriaLabel}
                >
                  <IconExternalLink className="size-4" />
                </button>
                <span className="workbench-panel-divider" role="separator" aria-orientation="vertical" />
                <button
                  type="button"
                  data-testid="file-reader-close"
                  aria-label={closeReaderLabel}
                  title={closeReaderLabel}
                  onClick={() => toggleExpanded(false)}
                >
                  <IconClose className="size-4" />
                </button>
              </div>
            </div>
          </header>

          <div className="reader-body">
            {outlineNav && <aside>{outlineNav}</aside>}
            {outlineOpen && outlineNav && (
              <div className="reader-popover" onClick={() => setOutlineOpen(false)}>
                {outlineNav}
              </div>
            )}
            <div ref={modalScrollRef} className="reader-scroll" tabIndex={0}>
              {renderContent(true)}
            </div>
          </div>

          <footer>
            <span className="reader-footer-path" title={filePath}>{filePath}</span>
            {windowSummary && (
              <div className="reader-footer-meta">
                <span>{windowSummary}</span>
                {hasMoreFileContent && (
                  <button
                    type="button"
                    onClick={onLoadNextWindow}
                    disabled={fileLoading}
                    className="workbench-panel-chip-button"
                  >
                    {fileLoading ? (zh ? "加载中..." : "Loading...") : (zh ? "加载下一段" : "Load Next")}
                  </button>
                )}
              </div>
            )}
          </footer>
        </dialog>
      )}
    </div>
  );
}

const MemoizedFileViewerPanel = React.memo(FileViewerPanel);

interface FilePanelProps {
  onStartResizing: (e: React.MouseEvent) => void;
}

export default function FilePanel({ onStartResizing }: FilePanelProps) {
  const showFilePanel = useAppStore((s) => s.showFilePanel);
  const fileViewerPath = useAppStore((s) => s.fileViewerPath);
  const width = useAppStore((s) => s.fileViewerPath ? s.fileViewerPanelWidth : s.workspaceTreePanelWidth);
  const fileViewerContent = useAppStore((s) => s.fileViewerContent);
  const fileViewerWindow = useAppStore((s) => s.fileViewerWindow);
  const fileViewerError = useAppStore((s) => s.fileViewerError);
  const fileViewerLoading = useAppStore((s) => s.fileViewerLoading);
  const clearFileViewer = useAppStore((s) => s.clearFileViewer);
  const closeFilePanel = useAppStore((s) => s.closeFilePanel);
  const openFileViewer = useAppStore((s) => s.openFileViewer);
  const loadNextFileViewerWindow = useAppStore((s) => s.loadNextFileViewerWindow);
  const deletePersistedPlanFiles = useAppStore((s) => s.deletePersistedPlanFiles);
  const deleteBrowserValidationArtifacts = useAppStore((s) => s.deleteBrowserValidationArtifacts);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const currentSessionId = useAppStore((s) => s.currentSessionId);
  const config = useAppStore((s) => s.config);
  const workspaceContentVersion = useAppStore((s) => s.workspaceContentVersion);

  const language = config.language === "en" ? "en" : "zh";
  const zh = language === "zh";
  const effectiveThemeMode = useEffectiveThemeMode();
  const [treeRefreshToken, setTreeRefreshToken] = useState(0);
  const [treeMenuOpen, setTreeMenuOpen] = useState(false);
  const [planCleanupByWorkspace, setPlanCleanupByWorkspace] = useState<Record<string, "pending" | "failed" | "protected">>({});
  const planCleanup = planCleanupByWorkspace[currentWorkspace];
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);

  const workspaceName = useMemo(() => {
    if (!currentWorkspace) return "";
    return currentWorkspace.split("/").filter(Boolean).pop() || currentWorkspace;
  }, [currentWorkspace]);
  const fileCategory = useMemo(() => getFileCategory(fileViewerPath), [fileViewerPath]);
  const fileLang = useMemo(() => getLanguageFromPath(fileViewerPath), [fileViewerPath]);
  const fileName = useMemo(() => getFileName(fileViewerPath), [fileViewerPath]);
  const contentLooksBinary = useMemo(
    () => fileCategory !== "image" && fileCategory !== "markdown" && looksBinary(fileViewerContent),
    [fileCategory, fileViewerContent],
  );
  const effectiveCategory = contentLooksBinary ? "binary" : fileCategory;
  const filePanelScopeRef = useRef({ workspace: currentWorkspace, sessionId: currentSessionId });
  const previousContentVersionRef = useRef(workspaceContentVersion);

  const handleOpenFile = useCallback((path: string) => openFileViewer(path, currentWorkspace), [currentWorkspace, openFileViewer]);

  const handleClearPlanFiles = useCallback(async () => {
    if (!currentWorkspace || planCleanup === "pending") return;
    setPlanCleanupByWorkspace((previous) => ({ ...previous, [currentWorkspace]: "pending" }));
    try {
      const result = await deletePersistedPlanFiles();
      setTreeRefreshToken((value) => value + 1);
      const hasProtectedPlans = !!result && result.protectedPlanFiles > 0;
      setPlanCleanupByWorkspace((previous) => {
        const next = { ...previous };
        if (hasProtectedPlans) next[currentWorkspace] = "protected";
        else delete next[currentWorkspace];
        return next;
      });
      setTreeMenuOpen(false);
    } catch {
      setPlanCleanupByWorkspace((previous) => ({ ...previous, [currentWorkspace]: "failed" }));
    }
  }, [currentWorkspace, deletePersistedPlanFiles, planCleanup]);

  const handleClearValidationArtifacts = useCallback(async () => {
    await deleteBrowserValidationArtifacts();
    setTreeMenuOpen(false);
  }, [deleteBrowserValidationArtifacts]);

  useEffect(() => {
    const previous = filePanelScopeRef.current;
    const changed = previous.workspace !== currentWorkspace || previous.sessionId !== currentSessionId;
    filePanelScopeRef.current = { workspace: currentWorkspace, sessionId: currentSessionId };
    if (changed && showFilePanel) {
      clearFileViewer();
    }
    if (changed) {
      setTreeMenuOpen(false);
    }
  }, [clearFileViewer, currentSessionId, currentWorkspace, showFilePanel]);

  useEffect(() => {
    if (fileViewerPath) setTreeMenuOpen(false);
  }, [fileViewerPath]);

  useEffect(() => {
    if (!treeMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (planCleanup === "pending") return;
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setTreeMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || planCleanup === "pending") return;
      event.preventDefault();
      setTreeMenuOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [planCleanup, treeMenuOpen]);

  useEffect(() => {
    if (!showFilePanel) {
      previousContentVersionRef.current = workspaceContentVersion;
      return;
    }
    if (previousContentVersionRef.current === workspaceContentVersion || fileViewerLoading) return;
    previousContentVersionRef.current = workspaceContentVersion;
    if (fileViewerPath && currentWorkspace) {
      void openFileViewer(fileViewerPath, currentWorkspace, fileViewerWindow?.startLine);
    }
  }, [currentWorkspace, fileViewerLoading, fileViewerPath, fileViewerWindow?.startLine, openFileViewer, showFilePanel, workspaceContentVersion]);

  if (!showFilePanel) return null;

  return (
    <aside
      data-testid="file-panel"
      data-workbench-panel="files"
      data-file-mode={fileViewerPath ? "viewer" : "tree"}
      data-file-language={fileViewerPath ? fileLang : undefined}
      className="file-panel-shell workbench-panel-shell flex min-w-0 shrink-0 flex-col border-l z-10"
      style={{ "--file-panel-width": width == null ? undefined : `${width}px` } as React.CSSProperties}
    >
      <div
        data-testid="file-panel-resizer"
        className="file-panel-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label={zh ? "调整文件面板宽度" : "Resize file panel"}
        onMouseDown={onStartResizing}
      />

      {fileViewerPath ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <MemoizedFileViewerPanel
            filePath={fileViewerPath}
            workspace={currentWorkspace}
            fileContent={fileViewerContent}
            fileWindow={fileViewerWindow}
            fileError={fileViewerError}
            fileLoading={fileViewerLoading}
            fileCategory={effectiveCategory}
            fileLang={fileLang}
            fileName={fileName}
            themeMode={effectiveThemeMode}
            uiLanguage={language}
            onLoadNextWindow={loadNextFileViewerWindow}
            onBack={clearFileViewer}
            onClose={closeFilePanel}
          />
        </div>
      ) : (
        <>
          <header data-testid="file-panel-header" className="workbench-panel-header">
            <IconFolder aria-hidden="true" className="workbench-panel-header-icon" />
            <h2 className="workbench-panel-header-title" title={currentWorkspace || undefined}>
              {zh ? "文件" : "Files"}
            </h2>
            {workspaceName && (
              <span className="workbench-panel-header-meta" title={currentWorkspace}>
                {workspaceName}
              </span>
            )}
            <div className="workbench-panel-header-actions">
              <button
                type="button"
                onClick={() => setTreeRefreshToken((value) => value + 1)}
                disabled={!currentWorkspace}
                className="workbench-panel-icon-button"
                title={zh ? "刷新" : "Refresh"}
                aria-label={zh ? "刷新" : "Refresh"}
              >
                <IconRefresh aria-hidden="true" className="h-4 w-4" />
              </button>
              <div ref={menuWrapRef} className="workbench-panel-menu-wrap">
                <button
                  ref={moreButtonRef}
                  type="button"
                  data-testid="workspace-tree-more-button"
                  aria-haspopup="menu"
                  aria-expanded={treeMenuOpen}
                  aria-label={zh ? "更多文件操作" : "More file actions"}
                  title={zh ? "更多文件操作" : "More file actions"}
                  onClick={() => setTreeMenuOpen((value) => !value)}
                  className="workbench-panel-icon-button"
                >
                  <IconEllipsis aria-hidden="true" className="h-4 w-4" />
                </button>
                {treeMenuOpen && (
                  <div role="menu" aria-label={zh ? "文件维护操作" : "File maintenance"} className="workbench-panel-menu">
                    <button
                      role="menuitem"
                      data-testid="workspace-clear-plan-files-button"
                      type="button"
                      onClick={() => void handleClearPlanFiles()}
                      disabled={!currentWorkspace || planCleanup === "pending"}
                      className="workbench-panel-menu-item is-danger"
                    >
                      <IconTrash aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {planCleanup === "pending"
                          ? (zh ? "正在清理计划文件…" : "Clearing plan files…")
                          : (zh ? "清理计划文件" : "Clear Plans")}
                      </span>
                    </button>
                    <button
                      role="menuitem"
                      data-testid="workspace-clear-validation-button"
                      type="button"
                      onClick={() => void handleClearValidationArtifacts()}
                      className="workbench-panel-menu-item is-danger"
                    >
                      <IconTrash aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                      <span>{zh ? "清理验证截图" : "Clear Validation Shots"}</span>
                    </button>
                  </div>
                )}
              </div>
              <span className="workbench-panel-divider" role="separator" aria-orientation="vertical" />
              <button
                type="button"
                onClick={closeFilePanel}
                className="workbench-panel-icon-button"
                title={zh ? "关闭文件面板" : "Close file panel"}
                aria-label={zh ? "关闭文件面板" : "Close file panel"}
              >
                <IconClose aria-hidden="true" className="h-4 w-4" />
              </button>
            </div>
          </header>

          {planCleanup === "failed" && (
            <p role="alert" className="workbench-panel-banner" data-tone="danger">
              {zh ? "清理计划文件失败，请重试。" : "Could not clear plan files. Please retry."}
            </p>
          )}
          {planCleanup === "protected" && (
            <p role="status" data-testid="workspace-clear-plan-files-notice" className="workbench-panel-banner" data-tone="warning">
              {zh ? "当前有正在执行的计划任务，对应计划文件已跳过清理。" : "Active executing plan files were skipped."}
            </p>
          )}

          <div className="min-h-0 flex-1 overflow-hidden">
            <WorkspaceTreePanel
              currentWorkspace={currentWorkspace}
              language={language}
              embedded
              refreshToken={treeRefreshToken}
              onOpenFile={handleOpenFile}
            />
          </div>
        </>
      )}
    </aside>
  );
}
