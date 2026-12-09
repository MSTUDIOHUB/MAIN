import type { ReactNode } from "react";
import { useAppStore } from "../store/useAppStore";
import { findWorkspaceFileLinks, type WorkspaceFileLink } from "../lib/chat/workspaceFileLinks";

export default function ChatFileLink({ workspace, link, children }: {
  workspace: string;
  link: WorkspaceFileLink;
  children?: ReactNode;
}) {
  const destination = `${link.path}${link.line ? `:${link.line}${link.column ? `:${link.column}` : ""}` : ""}`;

  return (
    <a
      className="chat-workspace-file-link"
      data-testid="chat-file-link"
      data-file-path={link.path}
      data-file-line={link.line}
      href={`#file=${encodeURIComponent(destination)}`}
      title={destination}
      onClick={(event) => {
        event.preventDefault();
        const state = useAppStore.getState();
        if (state.currentWorkspace === workspace) void state.openFileViewer(link.path, workspace, link.line);
      }}
    >
      {children ?? (link.line ? `${link.label}:${link.line}` : link.label)}
    </a>
  );
}

export function renderChatFileReferences(text: string, workspace: string): ReactNode {
  const links = workspace ? findWorkspaceFileLinks(text, workspace) : [];
  if (!links.length) return text;

  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const link of links) {
    if (link.start > cursor) parts.push(text.slice(cursor, link.start));
    parts.push(<ChatFileLink key={link.start} workspace={workspace} link={link} />);
    cursor = link.end;
  }
  parts.push(text.slice(cursor));
  return parts;
}
