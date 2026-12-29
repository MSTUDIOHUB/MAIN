import { useMemo } from "react";
import { canShowInline, InlineVisual } from "../../src/components/canvas/VisualizeWidget";
import { canvasAnswerMarkdown, type CanvasAnswer } from "../../src/lib/canvasAnswer";
import { parseCanvasBlocks } from "../../src/lib/canvasAnswerMarkdown";
import { MarkdownView, type MessageTextProps } from "./MarkdownView";

interface Props extends MessageTextProps {
  requested: boolean;
  onQuote: (snapshot: string) => void;
}

export default function VisualReply({ requested, onQuote, ...props }: Props) {
  const language = props.zh ? "zh" : "en";
  const parts = useMemo(() => {
    const result: (string | CanvasAnswer)[] = [];
    let cursor = 0;
    for (const { answer, start, end } of parseCanvasBlocks(props.text, language, requested).explicit) {
      // Keep desktop-only project scans in the original Markdown, alongside any other prose.
      if (answer.view === "impact" || answer.view === "structure") continue;
      const before = props.text.slice(cursor, start);
      if (before.trim()) result.push(before);
      result.push(canShowInline(answer) ? answer : canvasAnswerMarkdown(answer, undefined, language));
      cursor = end;
    }
    const rest = props.text.slice(cursor);
    if (rest.trim()) result.push(rest);
    return result;
  }, [props.text, language, requested]);
  return <>{parts.map((part, index) => typeof part === "string"
    ? <MarkdownView key={index} {...props} text={part} />
    : <InlineVisual key={part.id} initial={part} language={language} onQuote={onQuote} />)}</>;
}
