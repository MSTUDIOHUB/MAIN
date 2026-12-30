import { lazy, memo, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { IconCheck, IconClose, IconCode, IconCopy, IconExpand, IconFileText, IconMinus } from "../../src/components/Icons";
import { renderUserMessageCommand } from "../../src/components/UserMessageCommand";
import { linkWorkspaceFilesInMarkdown } from "../../src/lib/chat/rehypeWorkspaceFileLinks";
import { findWorkspaceFileLinks } from "../../src/lib/chat/workspaceFileLinks";
import {
  decodeInlineMathCode,
  extractMarkdownNodeSource,
  markdownTableToTsv,
  normalizeMarkdownForDisplay,
  normalizeUserMarkdownForDisplay,
} from "../../src/lib/markdownDisplay";
import { iconLabel } from "./iconLabel";
import "./markdown.css";

function PlainText({ children }: { children?: string | null }) {
  return <span style={{ whiteSpace: "pre-wrap" }}>{children}</span>;
}

const MarkdownParser = lazy<typeof import("./MarkdownParser").default>(() =>
  import("./MarkdownParser").catch(() => ({ default: PlainText })));

export interface MessageTextProps {
  text: string;
  zh?: boolean;
  workspace?: string;
  onOpenFile?: (path: string) => void;
  mode?: "assistant" | "user";
}

export function CopyButton({ text, label, zh }: { text: string; label: string; zh: boolean }) {
  const [result, setResult] = useState<"ok" | "error">();
  const timeout = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timeout.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult("ok");
    } catch {
      setResult("error");
    }
    window.clearTimeout(timeout.current);
    timeout.current = window.setTimeout(() => setResult(undefined), 1600);
  }
  const Icon = result === "ok" ? IconCheck : result === "error" ? IconClose : IconCopy;
  const hint = result === "ok" ? (zh ? "已复制" : "Copied") : result === "error" ? (zh ? "复制失败" : "Copy failed") : label;
  return <button type="button" className="md-action" {...iconLabel(hint)} onClick={copy}>
    <Icon className={"icon " + (result === "error" ? "remove" : "")} />
  </button>;
}

function FileLink({ path, children, onOpenFile }: { path: string; children: ReactNode; onOpenFile: (path: string) => void }) {
  return <button className="message-file" type="button" title={path} onClick={() => onOpenFile(path)}>
    <IconFileText className="icon" />{children}
  </button>;
}

export function UserText({ text, workspace, onOpenFile }: MessageTextProps) {
  if (!workspace || !onOpenFile) return text;
  const parts: ReactNode[] = [];
  let end = 0;
  for (const link of findWorkspaceFileLinks(text, workspace)) {
    parts.push(text.slice(end, link.start));
    parts.push(<FileLink key={link.start} path={link.path} onOpenFile={onOpenFile}>
      {link.label}{link.line ? ":" + link.line : ""}
    </FileLink>);
    end = link.end;
  }
  parts.push(text.slice(end));
  return parts;
}

function CodeBlock({ language, code, zh }: { language: string; code: string; zh: boolean }) {
  const canCollapse = code.split("\n").length > 18 || code.length > 2400;
  const [expanded, setExpanded] = useState(false);
  const [wrap, setWrap] = useState(false);
  const Toggle = expanded ? IconMinus : IconExpand;
  return <div className="md-panel">
    <div className="md-bar">
      <span>{language || "text"}</span>
      {canCollapse && <button type="button" className="md-action" aria-expanded={expanded}
        {...iconLabel(expanded ? (zh ? "收起代码" : "Collapse code") : (zh ? "展开代码" : "Expand code"))}
        onClick={() => setExpanded(!expanded)}><Toggle className="icon" /></button>}
      <button type="button" className="md-action" aria-pressed={wrap} {...iconLabel(zh ? "自动换行" : "Wrap lines")}
        onClick={() => setWrap(!wrap)}><IconCode className="icon" /></button>
      <CopyButton text={code} zh={zh} label={zh ? "复制代码" : "Copy code"} />
    </div>
    <pre className={canCollapse && !expanded ? "md-compact" : ""} style={{ whiteSpace: wrap ? "pre-wrap" : "pre" }}>
      <code>{code}</code>
    </pre>
  </div>;
}

export const MarkdownView = memo(function MarkdownView({ text, zh = true, workspace, onOpenFile, mode = "assistant" }: MessageTextProps) {
  const isUser = mode === "user";
  const source = isUser ? normalizeUserMarkdownForDisplay(text) : normalizeMarkdownForDisplay(text);
  if (isUser && !source) return null;
  return <div className={isUser ? "md-root md-user" : "md-root"}>
    <Suspense fallback={<PlainText>{text}</PlainText>}>
      <MarkdownParser
        skipHtml={!isUser}
        rehypePlugins={workspace && onOpenFile ? [linkWorkspaceFilesInMarkdown(workspace)] : []}
        components={{
          // Rendering a reply must never automatically contact an external host.
          img: ({ alt }) => alt || null,
          p: ({ node, children }) => (
            <p>{isUser ? renderUserMessageCommand(source, node?.position?.start.offset, children) : children}</p>
          ),
          h1: ({ children }) => <h1 data-markdown-heading-level="1">{children}</h1>,
          h2: ({ children }) => <h2 data-markdown-heading-level="2">{children}</h2>,
          h3: ({ children }) => <h3 data-markdown-heading-level="3">{children}</h3>,
          h4: ({ children }) => <h4 data-markdown-heading-level="4">{children}</h4>,
          h5: ({ children }) => <h5 data-markdown-heading-level="5">{children}</h5>,
          h6: ({ children }) => <h6 data-markdown-heading-level="6">{children}</h6>,
          a({ node, children, href }) {
            const path = node?.properties?.["data-workspace-file-path"];
            if (typeof path === "string" && onOpenFile) {
              return <FileLink path={path} onOpenFile={onOpenFile}>{children}</FileLink>;
            }
            return href && /^https?:\/\//i.test(href)
              ? <a target="_blank" rel="noopener noreferrer" href={href}>{children}</a>
              : <>{children}</>;
          },
          code: ({ children }) => <code>{isUser ? children : decodeInlineMathCode(String(children))}</code>,
          pre({ node, children }) {
            const el = node?.children[0];
            if (el?.type !== "element" || el.children[0]?.type !== "text") return <pre>{children}</pre>;
            const language = /language-([\w-]+)/.exec(String(el.properties.className || ""))?.[1] || "";
            return <CodeBlock code={el.children[0].value.replace(/\n$/, "")} language={language} zh={zh} />;
          },
          table({ node, children }) {
            if (isUser) {
              return (
                <div className="md-user-table" tabIndex={0} role="region" aria-label={zh ? "表格" : "Table"}>
                  <table>{children}</table>
                </div>
              );
            }
            const markdown = extractMarkdownNodeSource(source, node?.position);
            return <div className="md-panel">
              <div className="md-bar">
                <span>{zh ? "表格" : "Table"}</span>
                <CopyButton text={markdownTableToTsv(markdown) || markdown} zh={zh} label={zh ? "复制表格" : "Copy table"} />
              </div>
              <div className="md-table"><table>{children}</table></div>
            </div>;
          },
        }}>{source}</MarkdownParser>
    </Suspense>
  </div>;
});
