import { Children, type ReactNode } from "react";
import { hasVisualizePrefix } from "../lib/visualizeCommand";
import { IconCanvas } from "./Icons";
import "./UserMessageCommand.css";

/** Decorate only the opening paragraph, leaving the Markdown source and subsequent inline nodes intact. */
export function renderUserMessageCommand(source: string, offset: number | undefined, children: ReactNode) {
  if (offset === undefined || !hasVisualizePrefix(source) || offset > source.search(/\S/)) return children;

  return Children.map(children, (child, index) => {
    if (index !== 0 || typeof child !== "string") return child;
    const match = /^(\s*)\/(\S+)/.exec(child);
    if (!match) return child;
    const [prefix, spaces, label] = match;
    return <>
      {spaces}
      <span className="user-command-pill" data-testid="user-command-pill">
        <IconCanvas className="icon" aria-hidden="true" />{label}
      </span>
      {child.slice(prefix.length)}
    </>;
  });
}
