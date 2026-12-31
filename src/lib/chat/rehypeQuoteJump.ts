import type { Element, ElementContent, Root, RootContent, Text } from "hast";

const QUOTE_MARKER_IN_TEXT_RE = /(?:^|\n)\s*>\s*(?:引用|Quote) · #[a-f0-9]{10}(?=\r?\n|$)/;
const QUOTE_LINE_RE = /^(?:引用|Quote) · #([a-f0-9]{10})$/;

export function hasQuoteJumpMarker(text: string): boolean {
  return QUOTE_MARKER_IN_TEXT_RE.test(String(text || ""));
}

function isQuoteJumpAnchor(node: RootContent | ElementContent | undefined): node is Element {
  return Boolean(
    node &&
      node.type === "element" &&
      node.tagName === "a" &&
      typeof node.properties?.["data-quote-jump-tag"] === "string",
  );
}

function quoteJumpAnchorElement(tag: string): Element {
  return {
    type: "element",
    tagName: "a",
    properties: {
      href: "#quote-jump",
      "data-quote-jump-tag": tag,
    },
    children: [],
  };
}

function textNode(value: string): Text {
  return { type: "text", value };
}

function rewriteParagraphInBlockquote(
  paragraph: Element,
  canJump: (tag: string) => boolean,
): ElementContent {
  const children = paragraph.children;
  const nextChildren: ElementContent[] = [];
  let changed = false;
  let consumeLeadingNewline = false;

  for (let nodeIdx = 0; nodeIdx < children.length; nodeIdx += 1) {
    const child = children[nodeIdx];
    if (child.type !== "text") {
      consumeLeadingNewline = false;
      nextChildren.push(child);
      continue;
    }

    let rawValue = child.value;
    if (consumeLeadingNewline && rawValue.startsWith("\n")) {
      rawValue = rawValue.slice(1);
      consumeLeadingNewline = false;
      if (!rawValue) continue;
    } else {
      consumeLeadingNewline = false;
    }

    const lines = rawValue.split("\n");
    const prevNode = nodeIdx > 0 ? children[nodeIdx - 1] : undefined;
    const nextNode = nodeIdx + 1 < children.length ? children[nodeIdx + 1] : undefined;
    let bufferedLines: string[] | null = null;

    const flushBuffer = () => {
      if (bufferedLines === null) return;
      const value = bufferedLines.join("\n");
      bufferedLines = null;
      if (value) nextChildren.push(textNode(value));
    };

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx];
      const match = QUOTE_LINE_RE.exec(line);
      const startsAtBoundary =
        lineIdx > 0 ||
        nodeIdx === 0 ||
        (prevNode?.type === "text" && prevNode.value.endsWith("\n"));
      const endsAtBoundary =
        lineIdx < lines.length - 1 ||
        nodeIdx === children.length - 1 ||
        (nextNode?.type === "text" && nextNode.value.startsWith("\n"));

      const tag = match?.[1];
      if (tag && startsAtBoundary && endsAtBoundary && canJump(tag)) {
        changed = true;
        if (bufferedLines !== null) {
          flushBuffer();
        } else if (lineIdx === 0 && nextChildren.length > 0) {
          const tail = nextChildren[nextChildren.length - 1];
          if (tail.type === "text" && tail.value.endsWith("\n")) {
            tail.value = tail.value.slice(0, -1);
            if (!tail.value) nextChildren.pop();
          }
        }
        nextChildren.push(quoteJumpAnchorElement(tag));
        if (lineIdx === lines.length - 1 && nextNode?.type === "text" && nextNode.value.startsWith("\n")) {
          consumeLeadingNewline = true;
        }
      } else {
        if (bufferedLines === null) bufferedLines = [line];
        else bufferedLines.push(line);
      }
    }

    flushBuffer();
  }

  if (!changed) return paragraph;
  if (nextChildren.length === 1 && isQuoteJumpAnchor(nextChildren[0])) {
    return nextChildren[0];
  }
  return {
    ...paragraph,
    children: nextChildren,
  };
}

export function rehypeQuoteJumpAnchors(canJump: (tag: string) => boolean) {
  function rewriteNode(node: RootContent, insideBlockquote: boolean): RootContent {
    if (node.type !== "element") return node;
    if (node.tagName === "pre" || node.tagName === "code") return node;
    if (insideBlockquote && node.tagName === "p") {
      return rewriteParagraphInBlockquote(node, canJump);
    }
    const nextInsideBlockquote = insideBlockquote || node.tagName === "blockquote";
    node.children = node.children.map((child) =>
      rewriteNode(child, nextInsideBlockquote),
    ) as ElementContent[];
    return node;
  }

  return () => (tree: Root) => {
    tree.children = tree.children.map((child) => rewriteNode(child, false));
  };
}
