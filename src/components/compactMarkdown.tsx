import React from "react";

export function renderCompactMarkdownInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(\*\*[^*\n]+?\*\*|`[^`\n]+?`)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  let index = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > cursor) nodes.push(text.slice(cursor, match.index));
    const token = match[0] || "";
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={`${keyPrefix}-strong-${index}`} className="font-semibold text-[var(--surface-text)]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={`${keyPrefix}-code-${index}`} className="chat-inline-code whitespace-normal font-mono">
          {token.slice(1, -1)}
        </code>,
      );
    }
    cursor = match.index + token.length;
    index += 1;
  }

  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes.length > 0 ? nodes : [text];
}

export function renderCompactMarkdownText(text: string): React.ReactNode {
  return String(text || "").replace(/\r\n/g, "\n").split("\n").map((line, lineIndex) => {
    const headerMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headerMatch) {
      const level = headerMatch[1].length;
      const content = headerMatch[2];
      const sizeClass = level === 1 ? "text-lg font-bold" : level === 2 ? "text-base font-semibold" : "text-sm font-semibold";
      return (
        <span key={`compact-md-line-${lineIndex}`} className={`block ${sizeClass} text-[var(--surface-text-strong)] my-1`}>
          {renderCompactMarkdownInline(content, `compact-md-${lineIndex}`)}
        </span>
      );
    }
    return (
      <React.Fragment key={`compact-md-line-${lineIndex}`}>
        {lineIndex > 0 && <br />}
        {renderCompactMarkdownInline(line, `compact-md-${lineIndex}`)}
      </React.Fragment>
    );
  });
}
