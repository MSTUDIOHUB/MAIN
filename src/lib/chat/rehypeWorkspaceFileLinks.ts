import type { Element, Root, RootContent, Text } from "hast";
import { findWorkspaceFileLinks, parseWorkspaceFileLink, type WorkspaceFileLink } from "./workspaceFileLinks";

function text(value: string): Text {
  return { type: "text", value };
}

function linkElement(link: WorkspaceFileLink, children: Element["children"] = [text(link.line ? `${link.label}:${link.line}` : link.label)]): Element {
  return {
    type: "element",
    tagName: "a",
    properties: {
      href: "#workspace-file",
      "data-workspace-file-path": link.path,
      ...(link.line ? { "data-workspace-file-line": link.line } : {}),
      ...(link.column ? { "data-workspace-file-column": link.column } : {}),
    },
    children,
  };
}

export function linkWorkspaceFilesInMarkdown(workspace: string) {
  function rewrite(node: RootContent): RootContent[] {
    if (node.type === "text") {
      const references = findWorkspaceFileLinks(node.value, workspace);
      if (!references.length) return [node];
      const result: RootContent[] = [];
      let end = 0;
      for (const reference of references) {
        if (reference.start > end) result.push(text(node.value.slice(end, reference.start)));
        result.push(linkElement(reference));
        end = reference.end;
      }
      if (end < node.value.length) result.push(text(node.value.slice(end)));
      return result;
    }
    if (node.type !== "element") return [node];

    if (node.tagName === "a") {
      const href = node.properties.href;
      if (typeof href !== "string") return [node];
      const link = parseWorkspaceFileLink(href, workspace, { href: true });
      if (!link) return [node];
      const labelNode = node.children.length === 1 ? node.children[0] : null;
      const label = labelNode?.type === "text" ? labelNode.value :
        labelNode?.type === "element" && labelNode.tagName === "code" && labelNode.children[0]?.type === "text"
          ? labelNode.children[0].value : "";
      const labelIsPath = label && parseWorkspaceFileLink(label, workspace)?.path === link.path;
      return [linkElement(link, labelIsPath || !node.children.length ? undefined : node.children)];
    }

    if (node.tagName === "pre") return [node];
    if (node.tagName === "code") {
      const value = node.children.length === 1 && node.children[0].type === "text" ? node.children[0].value : "";
      const link = parseWorkspaceFileLink(value, workspace);
      return link ? [linkElement(link)] : [node];
    }
    node.children = node.children.flatMap(rewrite) as Element["children"];
    return [node];
  }

  return () => (tree: Root) => {
    tree.children = tree.children.flatMap(rewrite);
  };
}
