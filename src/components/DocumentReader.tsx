import type { ReactNode } from "react";
import DocumentReaderBase from "./DocumentReaderBase";
import MarkdownRenderer from "./MarkdownRenderer";

export default function DocumentReader({ kind, title, subtitle, text, zh, toolbar, children, renderDocument, path, sourceId }: {
  kind: "subagent" | "plan";
  title: string;
  subtitle: string;
  text: string;
  zh: boolean;
  toolbar: (actions: ReactNode) => ReactNode;
  /** Panel-only details, such as progress and draft controls, stay mounted while reading. */
  children?: ReactNode;
  renderDocument?: (expanded: boolean) => ReactNode;
  path?: string;
  sourceId?: string;
}) {
  return (
    <DocumentReaderBase
      kind={kind}
      title={title}
      subtitle={subtitle}
      text={text}
      zh={zh}
      toolbar={toolbar}
      path={path}
      sourceId={sourceId}
      renderDocument={renderDocument ?? (modal => (
        <MarkdownRenderer content={text} baseFontSize={modal ? 15 : 13} sourceId={sourceId} />
      ))}
    >
      {children}
    </DocumentReaderBase>
  );
}
