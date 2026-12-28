import { chartSummary, type VisualizeChartSpec } from "./visualizeChart";

export type VisualState = Record<string, string>;
export type VisualWidget = {
  id: string; title: string; summary?: string; state?: VisualState;
} & ({ view: "chart"; spec: VisualizeChartSpec } | { view: "visual"; html: string });

export function readVisualFragment(html: string, id: string, heading: string, language: "zh" | "en"): VisualWidget | null {
  if (!html || html.length > 32_000 || html.includes("\0") ||
      !/<(?:div|section|main|label|input|button|article|output|svg|p|table|select|h[1-6])\b/i.test(html) ||
      (html.match(/<script\b/gi)?.length ?? 0) !== (html.match(/<\/script\s*>/gi)?.length ?? 0)) return null;
  const title = heading || html.match(/<(?:title|h[1-4])\b[^>]*>([^<>]{1,120})<\//i)?.[1]?.trim()
    || (language === "zh" ? "交互预览" : "Interactive preview");
  return { id, title, view: "visual", html };
}

export function widgetSource(widget: VisualWidget) {
  return (widget.view === "visual" ? "```present_visual\n" + widget.html :
    "```present_canvas\n" + JSON.stringify(widget.spec)) + "\n```";
}

export function boundedVisualState(raw: unknown): VisualState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([key, value]) =>
    /^[a-zA-Z][\w.-]{0,63}$/.test(key) && typeof value === "string" && value.length <= 256
  ).slice(0, 48));
}

export function widgetSummary(widget: VisualWidget, language: "zh" | "en") {
  const state = boundedVisualState(widget.state);
  if (widget.view === "chart") return chartSummary(widget.spec, state, language);
  return [widget.title, language === "zh" ? "交互预览快照（模拟数据，非执行回执）" : "Interactive snapshot (simulation, not execution evidence)",
    ...Object.entries(state).map(([name, value]) => name + " = " + JSON.stringify(value))].join("\n");
}
