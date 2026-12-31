import React, { memo, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-async";
import oneLight from "react-syntax-highlighter/dist/esm/styles/prism/one-light";
import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus";
import { IconCanvas, IconClose, IconExpand } from "./Icons";
import type { CanvasAnswerTable } from "../lib/canvasAnswer";
import type { CanvasDocument } from "../lib/canvasAnswerMarkdown";
import ChatFileLink from "./ChatFileLink";
import { renderUserMessageCommand } from "./UserMessageCommand";
import InteractiveTable from "./InteractiveTable";
import MermaidBlock from "./MermaidBlock";
import { linkWorkspaceFilesInMarkdown } from "../lib/chat/rehypeWorkspaceFileLinks";
import { hasQuoteJumpMarker, rehypeQuoteJumpAnchors } from "../lib/chat/rehypeQuoteJump";
import { useAppStore } from "../store/useAppStore";
import { useActiveThemePalette } from "./useThemePalette";
import {
  decodeInlineMathCode,
  extractMarkdownNodeSource,
  isInlineMathCode,
  markdownTableToTsv,
  normalizeMarkdownForDisplay,
  normalizeUserMarkdownForDisplay,
} from "../lib/markdownDisplay";

const LANG_MAP: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  tsx: "tsx",
  jsx: "jsx",
  py: "python",
  rb: "ruby",
  cs: "csharp",
  rs: "rust",
  sh: "bash",
  yml: "yaml",
  md: "markdown",
  html: "html",
};

const CODE_FONT_FAMILY = "'JetBrains Mono', 'Fira Code', Menlo, Monaco, 'Courier New', monospace";

function resolveLanguage(lang?: string): string {
  if (!lang) return "text";
  const lower = lang.toLowerCase();
  return LANG_MAP[lower] || lower;
}

function collectText(children: React.ReactNode): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(collectText).join("");
  if (React.isValidElement(children)) {
    return collectText((children.props as { children?: React.ReactNode }).children);
  }
  return "";
}

function slugify(value: string): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[`~!@#$%^&*()+=[\]{};:'",.<>/?\\|]+/g, "")
    .replace(/\s+/g, "-")
    .slice(0, 80);
}

function MathInline({ value, baseFontSize }: { value: string; baseFontSize: number }) {
  return (
    <span
      className="mx-0.5 inline-flex max-w-full items-center rounded-md border px-1.5 py-[1px] font-mono align-baseline"
      style={{
        borderColor: "rgba(251,191,36,0.28)",
        backgroundColor: "rgba(251,191,36,0.1)",
        color: "var(--inline-chip-text, #fef3c7)",
        fontSize: `${Math.max(11, baseFontSize - 1)}px`,
        lineHeight: `${Math.max(16, baseFontSize + 3)}px`,
      }}
    >
      {value}
    </span>
  );
}

function MathBlock({ value, baseFontSize }: { value: string; baseFontSize: number }) {
  return (
    <div className="my-4 overflow-x-auto rounded-xl border border-[rgba(251,191,36,0.24)] bg-[rgba(251,191,36,0.07)] px-4 py-3">
      <pre
        className="m-0 whitespace-pre-wrap break-words font-mono text-[#fde68a]"
        style={{
          fontSize: `${baseFontSize}px`,
          lineHeight: `${Math.max(22, Math.round(baseFontSize * 1.7))}px`,
        }}
      >
        {value}
      </pre>
    </div>
  );
}

export const SqlDraftContext = React.createContext<((sql: string) => void) | undefined>(undefined);

function CodeBlock({
  inline = true,
  className,
  children,
  baseFontSize = 13,
  enableMath = true,
  allowCompactPlainText = true,
  compact = false,
  ...rest
}: any) {
  const [copied, setCopied] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const appendSql = React.useContext(SqlDraftContext);
  const [isCodeExpanded, setIsCodeExpanded] = useState(false);
  const [isWrapped, setIsWrapped] = useState(false);
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const themePalette = useActiveThemePalette();
  const uiLanguage = useAppStore((s) => s.config.language) === "en" ? "en" : "zh";
  const copy = uiLanguage === "zh"
    ? {
        diagram: "图表",
        expand: "展开",
        collapse: "收起",
        copied: "已复制",
        copy: "复制",
        wrap: "换行",
        unwrap: "不换行",
        preview: "预览",
        htmlPreview: "沙盒预览",
        expandedDiagram: "展开图表视图",
        copySource: "复制源码",
        closeExpanded: "关闭展开视图",
      }
    : {
        diagram: "Diagram",
        expand: "Expand",
        collapse: "Collapse",
        copied: "Copied",
        copy: "Copy",
        wrap: "Wrap",
        unwrap: "No wrap",
        preview: "Preview",
        htmlPreview: "Sandbox Preview",
        expandedDiagram: "Expanded Diagram View",
        copySource: "Copy Source",
        closeExpanded: "Close expanded view",
      };
  const isLightTheme = themePalette.effectiveMode === "light";
  const syntaxTheme = isLightTheme ? oneLight : vscDarkPlus;
  const codeSurfaceTone = themePalette.codeSurface;
  const match = /language-([\w-]+)/.exec(className || "");
  const language = match ? match[1].toLowerCase() : "";
  const codeStr = String(children).replace(/\n$/, "");
  const resolvedLang = resolveLanguage(language);
  const isMermaid = resolvedLang === "mermaid";
  const isMath = resolvedLang === "math";
  const isHtmlPreviewable = resolvedLang === "html" || resolvedLang === "svg";
  const isPlainText = !language || resolvedLang === "text" || resolvedLang === "plaintext";
  const plainTextDisplay = codeStr.trim().replace(/\s+/g, " ");
  const isCompactPlainText = allowCompactPlainText && isPlainText && !codeStr.includes("\n") && plainTextDisplay.length <= 80;
  const lineCount = codeStr.split(/\r?\n/).length;
  const canCollapseCode = lineCount > 18 || codeStr.length > 2400;
  const codeBlockWrapperClass = compact
    ? "group/code my-2.5 first:mt-0 last:mb-0 overflow-hidden rounded-xl border"
    : "group/code my-3 overflow-hidden rounded-xl border";
  const slimHeaderClass = "flex items-center justify-between gap-2 border-b px-3 py-1.5";
  const actionGroupClass = "flex flex-wrap items-center justify-end gap-1 opacity-75 transition-opacity group-hover/code:opacity-100 focus-within:opacity-100";
  const ghostActionButtonClass = "rounded-md px-1.5 py-0.5 text-[11px] leading-4 text-[var(--surface-text-subtle)] transition-colors hover:bg-[var(--surface-2)] hover:text-[var(--surface-text-strong)]";
  const expandedTone = themePalette.expandedModalTone;

  useEffect(() => {
    if (!isExpanded && !isPreviewOpen) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsExpanded(false);
        setIsPreviewOpen(false);
      }
    };

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isExpanded, isPreviewOpen]);

  if (inline) {
    if (enableMath && isInlineMathCode(codeStr)) {
      return <MathInline value={decodeInlineMathCode(codeStr)} baseFontSize={baseFontSize} />;
    }

    return (
      <code
        className="markdown-inline-code rounded-md border px-2 py-[1px] font-mono align-baseline"
        style={{
          fontSize: `var(--chat-inline-code-size, ${Math.max(11, baseFontSize - 1)}px)`,
          lineHeight: `var(--chat-inline-code-leading, ${Math.max(16, baseFontSize + 3)}px)`,
        }}
      >
        {codeStr}
      </code>
    );
  }

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(codeStr);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  };

  if (isMath) {
    return <MathBlock value={codeStr} baseFontSize={baseFontSize} />;
  }

  if (isCompactPlainText) {
    return (
      <span
        className="inline-block max-w-full break-all rounded-md px-2 py-[1px] font-mono align-middle"
        style={{
          backgroundColor: "var(--accent-subtle, rgba(147, 51, 234, 0.15))",
          color: "var(--inline-chip-text, #f5f5f5)",
          fontSize: `${Math.max(11, baseFontSize - 1)}px`,
          lineHeight: `${Math.max(16, baseFontSize + 3)}px`,
        }}
      >
        {plainTextDisplay || codeStr.trim()}
      </span>
    );
  }

  if (isPlainText) {
    return (
      <div
        className={codeBlockWrapperClass}
        style={{ borderColor: codeSurfaceTone.border, backgroundColor: codeSurfaceTone.background }}
      >
        <div
          className={`${slimHeaderClass} justify-end`}
          style={{ borderColor: codeSurfaceTone.border, backgroundColor: codeSurfaceTone.headerBackground }}
        >
          <div className={actionGroupClass}>
            {canCollapseCode && (
              <button type="button" onClick={() => setIsCodeExpanded((value) => !value)} className={ghostActionButtonClass}>
                {isCodeExpanded ? copy.collapse : copy.expand}
              </button>
            )}
            <button type="button" onClick={() => setIsWrapped((value) => !value)} className={ghostActionButtonClass}>
              {isWrapped ? copy.unwrap : copy.wrap}
            </button>
            <button type="button" onClick={handleCopy} className={ghostActionButtonClass}>
              {copied ? copy.copied : copy.copy}
            </button>
          </div>
        </div>
        <pre
          className="m-0 overflow-auto px-3.5 py-3 font-mono"
          style={{
            maxHeight: canCollapseCode && !isCodeExpanded ? 360 : undefined,
            whiteSpace: isWrapped ? "pre-wrap" : "pre",
            overflowWrap: isWrapped ? "anywhere" : "normal",
            fontFamily: CODE_FONT_FAMILY,
            fontSize: `${baseFontSize}px`,
            lineHeight: `${Math.max(22, Math.round(baseFontSize * 1.7))}px`,
            color: codeSurfaceTone.text,
          }}
        >
          {codeStr}
        </pre>
      </div>
    );
  }

  const syntaxCustomStyle: React.CSSProperties = {
    margin: 0,
    padding: "0.75rem 0.9rem",
    maxHeight: canCollapseCode && !isCodeExpanded ? 420 : undefined,
    overflow: "auto",
    background: "transparent",
    color: codeSurfaceTone.text,
    fontFamily: CODE_FONT_FAMILY,
    fontSize: `${baseFontSize}px`,
    lineHeight: 1.7,
    whiteSpace: isWrapped ? "pre-wrap" : "pre",
    overflowWrap: isWrapped ? "anywhere" : "normal",
  };

  return (
    <>
      <div
        className={codeBlockWrapperClass}
        style={{
          borderColor: codeSurfaceTone.border,
          backgroundColor: codeSurfaceTone.background,
        }}
      >
        <div
          className={slimHeaderClass}
          style={{ borderColor: codeSurfaceTone.border, backgroundColor: codeSurfaceTone.headerBackground }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="font-mono text-[11px] leading-4 text-[var(--surface-text-subtle)]">
              {resolvedLang || "text"}
            </span>
            {isMermaid && (
              <span className="text-[11px] leading-4 text-[var(--surface-text-subtle)]">· {copy.diagram}</span>
            )}
          </div>
          <div className={actionGroupClass}>
            {appendSql && ["sql", "postgresql", "mysql", "sqlite"].includes(resolvedLang) && (
              <button type="button" data-testid="sql-to-draft" className={ghostActionButtonClass}
                onClick={() => appendSql(codeStr)}>{uiLanguage === "zh" ? "插入草稿" : "Insert in draft"}</button>
            )}
            {isHtmlPreviewable && (
              <button
                type="button"
                onClick={() => setIsPreviewOpen(true)}
                className={ghostActionButtonClass}
              >
                {copy.preview}
              </button>
            )}
            {canCollapseCode && (
              <button
                type="button"
                onClick={() => setIsCodeExpanded((value) => !value)}
                className={ghostActionButtonClass}
              >
                {isCodeExpanded ? copy.collapse : copy.expand}
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsWrapped((value) => !value)}
              className={ghostActionButtonClass}
            >
              {isWrapped ? copy.unwrap : copy.wrap}
            </button>
            {isMermaid && (
              <button
                type="button"
                onClick={() => setIsExpanded(true)}
                className={ghostActionButtonClass}
              >
                <span className="inline-flex items-center gap-1">
                  <IconExpand className="h-3 w-3" />
                  {copy.expand}
                </span>
              </button>
            )}
            <button type="button" onClick={handleCopy} className={ghostActionButtonClass}>
              {copied ? copy.copied : copy.copy}
            </button>
          </div>
        </div>

        {isMermaid ? (
          <MermaidBlock code={codeStr} />
        ) : (
          <SyntaxHighlighter
            {...rest}
            style={syntaxTheme}
            language={resolvedLang}
            PreTag="div"
            wrapLongLines={isWrapped}
            customStyle={syntaxCustomStyle}
            codeTagProps={{
              style: {
                fontFamily: CODE_FONT_FAMILY,
                fontSize: "inherit",
                whiteSpace: "inherit",
              },
            }}
          >
            {codeStr}
          </SyntaxHighlighter>
        )}
      </div>

      {isMermaid && isExpanded && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-[140] flex items-center justify-center bg-[rgba(0,0,0,0.68)] p-6" style={{ backgroundColor: expandedTone.overlay }} onClick={() => setIsExpanded(false)}>
          <div
            className="flex h-[min(86vh,960px)] w-[min(96vw,1320px)] flex-col overflow-hidden rounded-[28px] border border-[#34343b] bg-[#1d1d20] shadow-[0_28px_80px_rgba(0,0,0,0.45)]"
            style={{
              borderColor: expandedTone.modalBorder,
              backgroundColor: expandedTone.modalBackground,
              boxShadow: expandedTone.modalShadow,
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#2c2c32] px-5 py-3" style={{ borderColor: expandedTone.headerBorder }}>
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-[11px]" style={{ color: expandedTone.buttonText }}>
                  {resolvedLang || "text"}
                </span>
                <span className="text-[12px] text-[#d4d4d8]" style={{ color: expandedTone.titleText }}>{copy.expandedDiagram}</span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={handleCopy}
                  className="rounded-full border border-[#34343b] bg-[#181818] px-3 py-1 text-[10px] text-[#c4c4cc] transition-colors hover:bg-[#232327] hover:text-[#fafafa]"
                  style={{
                    borderColor: expandedTone.buttonBorder,
                    backgroundColor: expandedTone.buttonBackground,
                    color: expandedTone.buttonText,
                  }}
                >
                  {copied ? copy.copied : copy.copySource}
                </button>
                <button
                  onClick={() => setIsExpanded(false)}
                  className="rounded-full border border-[#34343b] bg-[#181818] p-2 text-[#c4c4cc] transition-colors hover:bg-[#232327] hover:text-[#fafafa]"
                  style={{
                    borderColor: expandedTone.buttonBorder,
                    backgroundColor: expandedTone.buttonBackground,
                    color: expandedTone.buttonText,
                  }}
                  aria-label={copy.closeExpanded}
                >
                  <IconClose className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden bg-[#181818]" style={{ backgroundColor: expandedTone.bodyBackground }}>
              <MermaidBlock code={codeStr} expanded />
            </div>
          </div>
        </div>,
        document.body,
      )}

      {isHtmlPreviewable && isPreviewOpen && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-[140] flex items-center justify-center p-6" style={{ backgroundColor: expandedTone.overlay }} onClick={() => setIsPreviewOpen(false)}>
          <div
            className="flex h-[min(86vh,960px)] w-[min(96vw,1320px)] flex-col overflow-hidden rounded-[28px] border"
            style={{
              borderColor: expandedTone.modalBorder,
              backgroundColor: expandedTone.modalBackground,
              boxShadow: expandedTone.modalShadow,
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b px-5 py-3" style={{ borderColor: expandedTone.headerBorder }}>
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-[11px]" style={{ color: expandedTone.buttonText }}>
                  {resolvedLang}
                </span>
                <span className="text-[12px]" style={{ color: expandedTone.titleText }}>{copy.htmlPreview}</span>
              </div>
              <button
                onClick={() => setIsPreviewOpen(false)}
                className="rounded-full border p-2 transition-colors"
                style={{ borderColor: expandedTone.buttonBorder, backgroundColor: expandedTone.buttonBackground, color: expandedTone.buttonText }}
                aria-label={copy.closeExpanded}
              >
                <IconClose className="h-4 w-4" />
              </button>
            </div>
            <iframe
              title={copy.htmlPreview}
              sandbox=""
              srcDoc={codeStr}
              className="min-h-0 flex-1 border-0 bg-white"
            />
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

function PreBlock({ children }: any) {
  return (
    <>
      {React.Children.map(children, (child) =>
        React.isValidElement(child)
          ? React.cloneElement(child as React.ReactElement<any>, { inline: false })
          : child
      )}
    </>
  );
}

function Heading({
  level,
  children,
  baseFontSize = 13,
  sourceId,
  compact = false,
  compactMargins = false,
}: {
  level: number;
  children: React.ReactNode;
  baseFontSize?: number;
  sourceId?: string;
  compact?: boolean;
  compactMargins?: boolean;
}) {
  const sizes: Record<number, number> = compact
    ? {
        1: baseFontSize * 1.28,
        2: baseFontSize * 1.18,
        3: baseFontSize * 1.08,
        4: baseFontSize * 1.04,
        5: baseFontSize,
        6: baseFontSize * 0.96,
      }
    : {
        1: baseFontSize * 1.85,
        2: baseFontSize * 1.45,
        3: baseFontSize * 1.25,
        4: baseFontSize * 1.12,
        5: baseFontSize * 1.02,
        6: baseFontSize * 0.94,
      };
  const text = collectText(children);
  const id = sourceId && text ? `md-${sourceId}-${slugify(text)}` : undefined;

  return (
    <div
      id={id}
      data-markdown-heading-level={level}
      data-markdown-heading-text={id ? text : undefined}
      className={`group first:mt-0 ${
        compactMargins
          ? "mt-2.5 mb-1 font-semibold text-[var(--surface-text-strong)]"
          : compact
            ? "mt-3.5 mb-1.5 font-medium text-[var(--surface-text-strong)]"
            : "mt-5 mb-2.5 font-semibold text-[var(--surface-text-strong)]"
      }`}
      style={{ fontSize: `${Math.round((sizes[level] || sizes[3]) * 10) / 10}px` }}
    >
      {children}
      {id && (
        <a href={`#${id}`} className="ml-2 opacity-0 text-[0.72em] text-[var(--surface-text-subtle)] no-underline transition-opacity group-hover:opacity-100">
          #
        </a>
      )}
    </div>
  );
}

function Blockquote({ children, compact = false }: { children: React.ReactNode; compact?: boolean }) {
  const text = collectText(children).trim();
  const level = (text.match(/^(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\b/i)?.[1] || "").toUpperCase();
  const tone = level === "WARNING" || level === "CAUTION"
    ? "border-[rgba(251,191,36,0.55)] bg-[rgba(251,191,36,0.08)] text-[#fde68a]"
    : level === "IMPORTANT"
    ? "border-[rgba(244,114,182,0.48)] bg-[rgba(244,114,182,0.08)] text-[#fbcfe8]"
    : level === "TIP"
    ? "border-[rgba(52,211,153,0.48)] bg-[rgba(52,211,153,0.08)] text-[#bbf7d0]"
    : "theme-plan-surface theme-plan-text";

  return (
    <blockquote
      className={
        compact
          ? `my-2 first:mt-0 last:mb-0 rounded-r-xl border-l-2 px-3 py-1.5 ${tone}`
          : `my-4 rounded-r-2xl border-l-2 px-4 py-3 ${tone}`
      }
    >
      {children}
    </blockquote>
  );
}

interface TableActions {
  canvasTables?: CanvasDocument["tables"];
  onOpenTable?: (answer: CanvasAnswerTable) => void;
}

function childElements(node: React.ReactNode) {
  return React.Children.toArray(node).filter(React.isValidElement) as React.ReactElement<{ children?: React.ReactNode }>[];
}

function TableBlock({
  children,
  node,
  source,
  baseFontSize,
  canvasTables,
  onOpenTable,
}: TableActions & {
  children: React.ReactNode;
  node?: any;
  source: string;
  baseFontSize: number;
}) {
  const [copied, setCopied] = useState(false);
  const uiLanguage = useAppStore((s) => s.config.language) === "en" ? "en" : "zh";
  const tableMarkdown = useMemo(() => extractMarkdownNodeSource(source, node?.position), [node?.position, source]);
  const match = useMemo(() => {
    if (!canvasTables || !tableMarkdown) return;
    const candidates = canvasTables.filter(table => normalizeMarkdownForDisplay(table.raw) === tableMarkdown);
    if (candidates.length < 2) return candidates[0]?.answer;
    const before = source.slice(0, node.position.start.offset).replace(/\r\n/g, "\n");
    return candidates[before.split(tableMarkdown).length - 1]?.answer;
  }, [canvasTables, tableMarkdown, source, node]);
  const openLabel = uiLanguage === "zh" ? "在画布中打开表格" : "Open table in Canvas";
  const copyLabel = copied
    ? uiLanguage === "zh" ? "已复制" : "Copied"
    : uiLanguage === "zh" ? "复制" : "Copy";

  const grid = useMemo(() => {
    const [head, body] = childElements(children);
    const headerRow = childElements(head?.props.children)[0];
    const headings = childElements(headerRow?.props.children).map(h => h.props.children);
    const entries = childElements(body?.props.children);
    if (!headings.length || entries.length < 1 || headings.length > 64 || entries.length * headings.length > 20_000) return null;
    const rows = entries.map(node => ({ node, values: childElements(node.props.children).map(collectText) }));
    return { headings, rows, labels: headings.map(collectText) };
  }, [children]);
  const copyTable = async (view: string[][] | null) => {
    try {
      const content = tableMarkdown || markdownTableToTsv(collectText(children));
      await navigator.clipboard.writeText(view ? view.map(row => row.join("\t")).join("\n") : markdownTableToTsv(content) || content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  };

  const actions = (view: string[][] | null) => <>
        {match && onOpenTable && (
          <button type="button" title={openLabel} aria-label={openLabel}
            data-testid="markdown-table-canvas" data-block-id={match.id}
            className="flex items-center rounded-md border border-[var(--surface-border)] bg-[var(--surface-2)] px-2 text-[var(--surface-text-muted)] shadow-sm hover:text-[var(--accent-light)]"
            onClick={() => onOpenTable(match)}>
            <IconCanvas className="size-3.5" aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={() => copyTable(view)}
          data-testid="markdown-table-copy"
          className="rounded-md border px-2 py-1 text-[10px] shadow-sm transition-colors"
          style={{
            borderColor: "var(--surface-border)",
            backgroundColor: "var(--surface-2)",
            color: "var(--surface-text-muted)",
          }}
        >
          {copyLabel}
        </button>

    </>;
  const size = Math.max(12, baseFontSize - 1);
  return (
    <div data-testid="markdown-table" className="group/table relative my-4 min-w-0 overflow-hidden rounded-lg border"
      style={{ borderColor: "var(--surface-border)", backgroundColor: "var(--surface-2)", color: "var(--surface-text)" }}>
      {grid ? <InteractiveTable {...grid} size={size} language={uiLanguage} actions={actions} /> :
        <><div className="chat-table-tools justify-end">{actions(null)}</div>
        <div className="overflow-x-auto"><table className="min-w-full" style={{ fontSize: size }}>{children}</table></div></>}
    </div>
  );
}

const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  baseFontSize = 13,
  sourceId,
  presentation = "document",
  linkWorkspaceFiles = false,
  renderImages = true,
  canvasTables,
  onOpenTable,
  onJumpToQuote,
  canJumpToQuote,
  quoteSourceTurnId,
  quoteJumpLabel,
}: TableActions & {
  content: string;
  baseFontSize?: number;
  sourceId?: string;
  presentation?: "document" | "assistant_update" | "observation" | "user_message";
  linkWorkspaceFiles?: boolean;
  renderImages?: boolean;
  onJumpToQuote?: (tag: string) => void;
  canJumpToQuote?: (tag: string, sourceTurnId?: string) => boolean;
  quoteSourceTurnId?: string;
  quoteJumpLabel?: string;
}) {
  const isUserMessage = presentation === "user_message";
  const compact = presentation !== "document";
  const muted = presentation === "assistant_update" || presentation === "observation";
  const observation = presentation === "observation";
  const normalized = useMemo(
    () => (isUserMessage ? normalizeUserMarkdownForDisplay(content) : normalizeMarkdownForDisplay(content)),
    [content, isUserMessage],
  );
  const workspace = useAppStore((state) => linkWorkspaceFiles ? state.currentWorkspace : "");
  const uiLanguage = useAppStore((state) => state.config.language) === "en" ? "en" : "zh";
  const rehypePlugins = useMemo(() => {
    const plugins: any[] = [];
    if (onJumpToQuote && canJumpToQuote && hasQuoteJumpMarker(normalized)) {
      plugins.push(rehypeQuoteJumpAnchors((tag) => canJumpToQuote(tag, quoteSourceTurnId)));
    }
    if (workspace) {
      plugins.push(linkWorkspaceFilesInMarkdown(workspace));
    }
    return plugins.length ? plugins : undefined;
  }, [canJumpToQuote, normalized, onJumpToQuote, quoteSourceTurnId, workspace]);

  const components = useMemo(() => ({
    code: (props: any) => (
      <CodeBlock
        {...props}
        baseFontSize={baseFontSize}
        enableMath={!isUserMessage}
        allowCompactPlainText={!isUserMessage}
        compact={isUserMessage}
      />
    ),
    // Keep model commentary separate from captured evidence. Never load suggested
    // images or mount a second interactive preview inside the inspector.
    pre: observation
      ? ({ children }: { children?: React.ReactNode }) => <pre><code>{collectText(children)}</code></pre>
      : PreBlock,
    ...((observation || !renderImages) && { img: ({ alt }: { alt?: string }) => alt || null }),
    h1: ({ children }: any) => <Heading level={1} baseFontSize={baseFontSize} sourceId={sourceId} compact={compact} compactMargins={isUserMessage}>{children}</Heading>,
    h2: ({ children }: any) => <Heading level={2} baseFontSize={baseFontSize} sourceId={sourceId} compact={compact} compactMargins={isUserMessage}>{children}</Heading>,
    h3: ({ children }: any) => <Heading level={3} baseFontSize={baseFontSize} sourceId={sourceId} compact={compact} compactMargins={isUserMessage}>{children}</Heading>,
    h4: ({ children }: any) => <Heading level={4} baseFontSize={baseFontSize} sourceId={sourceId} compact={compact} compactMargins={isUserMessage}>{children}</Heading>,
    h5: ({ children }: any) => <Heading level={5} baseFontSize={baseFontSize} sourceId={sourceId} compact={compact} compactMargins={isUserMessage}>{children}</Heading>,
    h6: ({ children }: any) => <Heading level={6} baseFontSize={baseFontSize} sourceId={sourceId} compact={compact} compactMargins={isUserMessage}>{children}</Heading>,
    p: ({ children, node }: any) => (
      <p
        className={`whitespace-pre-wrap last:mb-0 ${compact ? "mb-2" : "mb-3"} ${
          muted ? "text-[var(--surface-text-muted)]" : "text-[var(--surface-text)]"
        }`}
      >
        {isUserMessage ? renderUserMessageCommand(normalized, node?.position?.start.offset, children) : children}
      </p>
    ),
    a: ({ href, children, node }: any) => {
      const quoteTag = node?.properties?.["data-quote-jump-tag"];
      if (typeof quoteTag === "string" && onJumpToQuote) {
        return (
          <button
            type="button"
            className="mb-1 block text-left text-[var(--accent-light)] hover:underline"
            data-testid="jump-to-quote"
            onClick={() => onJumpToQuote(quoteTag)}
          >
            {quoteJumpLabel || (uiLanguage === "zh" ? "↖ 回到原回复" : "↖ Original reply")}
          </button>
        );
      }
      const path = node?.properties["data-workspace-file-path"];
      if (workspace && typeof path === "string") {
        const line = node.properties["data-workspace-file-line"] as number | undefined;
        const column = node.properties["data-workspace-file-column"] as number | undefined;
        return <ChatFileLink workspace={workspace} link={{ path, line, column, label: path.split("/").pop() || path }}>{children}</ChatFileLink>;
      }
      if (!href) return <>{children}</>;
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" className="theme-text underline underline-offset-4 transition-opacity hover:opacity-80" style={{ textDecorationColor: "var(--accent-subtle-border)" }}>
          {children}
        </a>
      );
    },
    ul: ({ children }: any) => <ul className={`ml-5 list-disc ${compact ? "mb-2 space-y-1 last:mb-0" : "mb-3 space-y-1.5"}`}>{children}</ul>,
    ol: ({ children }: any) => <ol className={`ml-5 list-decimal ${compact ? "mb-2 space-y-1 last:mb-0" : "mb-3 space-y-1.5"}`}>{children}</ol>,
    li: ({ children, className }: any) => (
      <li
        className={`${muted ? "text-[var(--surface-text-muted)]" : "text-[var(--surface-text)]"} marker:text-[var(--surface-text-subtle)]${
          typeof className === "string" && className.includes("task-list-item") ? " task-list-item list-none -ml-5" : ""
        }`}
      >
        {children}
      </li>
    ),
    blockquote: ({ children }: any) => <Blockquote compact={isUserMessage}>{children}</Blockquote>,
    hr: () => <hr className={isUserMessage ? "my-3 border-t border-[var(--surface-border-soft)]" : "my-5 border-t border-[var(--surface-border-soft)]"} />,
    table: ({ children, node }: any) => (
      isUserMessage ? (
        <div
          data-testid="user-markdown-table"
          tabIndex={0}
          role="region"
          aria-label={uiLanguage === "zh" ? "表格" : "Table"}
          className="user-markdown-table my-2.5 first:mt-0 last:mb-0 min-w-0 max-w-full max-h-[50vh] overflow-auto rounded-lg border"
        >
          <table className="w-full border-collapse text-left" style={{ fontSize: `${Math.max(12, baseFontSize - 1)}px` }}>
            {children}
          </table>
        </div>
      ) : (
        <TableBlock node={node} source={normalized} baseFontSize={baseFontSize}
          canvasTables={canvasTables} onOpenTable={onOpenTable}>{children}</TableBlock>
      )
    ),
    thead: ({ children }: any) => (
      isUserMessage
        ? <thead>{children}</thead>
        : <thead style={{ backgroundColor: "var(--surface-3)", color: "var(--surface-text-strong)" }}>{children}</thead>
    ),
    th: ({ children }: any) => (
      isUserMessage
        ? <th>{children}</th>
        : <th className="border-b px-4 py-3 text-left font-semibold" style={{ borderColor: "var(--surface-border)" }}>{children}</th>
    ),
    td: ({ children }: any) => (
      isUserMessage
        ? <td>{children}</td>
        : <td className="border-b px-4 py-3 align-top" style={{ borderColor: "var(--surface-border-soft)", color: "var(--surface-text)" }}>{children}</td>
    ),
    strong: ({ children }: any) => (
      <strong className={muted ? "font-medium text-[var(--surface-text-strong)]" : "font-semibold text-[var(--surface-text-strong)]"}>
        {children}
      </strong>
    ),
    em: ({ children }: any) => <em className="theme-plan-text italic">{children}</em>,
    sup: ({ children }: any) => <sup className="rounded-full bg-[var(--accent-subtle)] px-1 text-[0.75em] theme-text">{children}</sup>,
    section: ({ children, className }: any) => (
      <section className={`${className || ""} mt-4 rounded-xl border border-[var(--surface-border-soft)] bg-[var(--surface-1)] px-4 py-3 text-[var(--surface-text)]`}>
        {children}
      </section>
    ),
    input: ({ checked, type }: any) => {
      if (type !== "checkbox") return null;
      return (
        <span className={`mr-2 inline-flex h-4 w-4 items-center justify-center rounded border text-[11px] ${checked ? "border-[#34d399] bg-[#34d399] text-[#04130c]" : "border-[#3f3f46] bg-transparent text-transparent"}`}>
          ✓
        </span>
      );
    },
  }), [baseFontSize, compact, isUserMessage, muted, normalized, observation, onJumpToQuote, onOpenTable, quoteJumpLabel, renderImages, sourceId, uiLanguage, workspace, canvasTables]);

  if (!normalized) return null;

  return (
    <div
      data-markdown-presentation={presentation}
      className="markdown-body min-w-0 break-words text-[var(--surface-text)] [overflow-wrap:anywhere]"
      style={{
        fontSize: `${baseFontSize}px`,
        lineHeight: `${Math.max(22, Math.round(baseFontSize * 1.7))}px`,
      }}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
});

export default MarkdownRenderer;
