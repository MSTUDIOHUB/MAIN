import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { refractor } from "refractor";
import tsx from "refractor/tsx";

refractor.register(tsx);

export default function FileSyntax({ text, language }: { text: string; language: string }) {
  try {
    if (refractor.registered(language)) {
      return toJsxRuntime(refractor.highlight(text, language), { Fragment, jsx, jsxs });
    }
  } catch {
    // A tokenizer failure must leave the exact source available.
  }
  return text;
}
