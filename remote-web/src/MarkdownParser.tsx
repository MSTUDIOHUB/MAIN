import ReactMarkdown, { type Options } from "react-markdown";
import remarkGfm from "remark-gfm";

// Keep the parser and its syntax extensions out of the pairing page.
export default function MarkdownParser({ skipHtml = true, ...props }: Options) {
  return <ReactMarkdown {...props} remarkPlugins={[remarkGfm]} skipHtml={skipHtml} />;
}
