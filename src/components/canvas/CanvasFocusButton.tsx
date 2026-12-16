import { IconFocusView, IconColumns } from "../Icons";

export interface FocusProps {
  focused: boolean;
  canFocus: boolean;
  onFocusChange: (focused: boolean) => void;
  language: "zh" | "en";
}

export default function CanvasFocusButton({ focused, canFocus, onFocusChange, language }: FocusProps) {
  const zh = language === "zh";
  const title = focused ? (zh ? "展开会话" : "Show conversation")
    : canFocus ? (zh ? "专注编辑" : "Focus canvas") : (zh ? "当前会话需要保持可见" : "Conversation needs attention");
  const Glyph = focused ? IconColumns : IconFocusView;
  return <button type="button" className="canvas-focus-button" onClick={() => onFocusChange(!focused)} disabled={!canFocus}
    title={title} aria-label={title} aria-pressed={focused} data-testid="canvas-focus-toggle">
    <Glyph className="size-4" aria-hidden="true" />
    {focused && <span>{title}</span>}
  </button>;
}
