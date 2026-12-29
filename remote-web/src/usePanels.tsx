import { useLayoutEffect, useRef, useState } from "react";

type Pane = "nav" | "chat" | "files" | "tools";
type Edge = Exclude<Pane, "chat">;
export type Layout = "auto" | "full" | "focus";

export function usePanels(owner: string, canOpenFiles: boolean) {
  const [element, root] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [layout, setLayout] = useState<Layout>("auto");
  const [maximized, setMaximized] = useState(false);
  const [selectedPane, setFocus] = useState<Pane>("chat");
  const [collapsed, setCollapsed] = useState(false);
  const [side, setSide] = useState<"files" | "tools">("tools");
  const [requestedFiles, setFilesOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const filesOpen = canOpenFiles && requestedFiles;
  const focus = !canOpenFiles && selectedPane === "files" ? "chat" : selectedPane;
  const [sizes, setSizes] = useState<Partial<Record<Edge, number>>>({});
  const drag = useRef<{ start: number; value: number } | null>(null);
  // Never open a tool on the next project just because it was visible on the last one.
  useLayoutEffect(() => {
    setMaximized(false);
    setFilesOpen(false);
    setToolsOpen(false);
    setFocus("chat");
  }, [owner]);
  useLayoutEffect(() => {
    const el = element;
    if (!el) return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => observer.disconnect();
  }, [element]);

  const focused = maximized || layout === "focus";
  const single = focused || width < 548;
  const navDocked = !single && !collapsed && width >= (layout === "full" ? 672 : 710);
  const bothDocked = !single && width >= (navDocked ? 1120 : 946);
  const nav = navDocked || focus === "nav";
  const navOnly = nav && !navDocked;
  const files = !navOnly && filesOpen && (single ? focus === "files" : bothDocked || side === "files");
  const chat = single ? focus === "chat" : !nav || navDocked;
  // A navigation drawer can temporarily cover the selected tool in a split layout.
  const toolsSelected = toolsOpen && (single ? focus === "tools" : bothDocked || side === "tools");
  const tools = !navOnly && toolsSelected;
  const edges: Edge[] = [];
  if (nav && chat) edges.push("nav");
  if (files && chat) edges.push("files");
  if (tools && chat) edges.push("tools");
  const min = { nav: 152, files: 222, tools: 224 };
  const preferred = {
    nav: Math.min(258, Math.floor(width * (files || tools ? 0.216 : 0.263))),
    files: Math.max(220, Math.min(376, Math.floor(width * 0.208))),
    tools: Math.min(448, Math.floor(width * (nav ? 0.335 : 0.426))),
  };
  const max = { nav: 410, files: 760, tools: 790 };
  // A temporarily narrow window never overwrites the chosen wide pane widths.
  let budget = width - Math.min(364, Math.max(275, Math.floor(width * 0.42))) -
    edges.reduce((n, edge) => n + min[edge] + 5, 0);
  const actual = { ...min };
  for (const edge of edges) {
    const extra = Math.max(0, Math.min(budget, Math.min(max[edge], sizes[edge] ?? preferred[edge]) - min[edge]));
    budget -= extra;
    actual[edge] += extra;
  }

  function divider(edge: Edge, label: string) {
    if (!edges.includes(edge)) return null;
    const sign = edge === "nav" ? 1 : -1;
    const horizontalRoom = Math.max(min[edge], Math.min(max[edge], actual[edge] + Math.max(0, budget)));
    const update = (n: number) => setSizes(current => ({
      ...current, [edge]: Math.round(Math.max(min[edge], Math.min(
        edge === edges[edges.length - 1] ? horizontalRoom : max[edge], n,
      ))),
    }));
    const reset = () => setSizes(current => ({ ...current, [edge]: undefined }));
    return <div
      className="divider" role="separator" aria-orientation="vertical" aria-label={label}
      aria-valuemin={min[edge]} aria-valuenow={actual[edge]} aria-valuemax={max[edge]} tabIndex={0}
      onDoubleClick={reset}
      onPointerDown={e => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { start: e.clientX, value: actual[edge] };
      }}
      onPointerMove={e => {
        if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        update(drag.current.value + sign * (e.clientX - drag.current.start));
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={e => {
        if (e.key === "Home" || e.key === "Enter") reset();
        else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          update(actual[edge] + (e.key === "ArrowLeft" ? -12 : 12) * sign);
        }
      }}
    />;
  }

  const columns = [
    nav && (chat ? `${actual.nav}px 5px` : "minmax(0,1fr)"),
    chat && "minmax(0,1fr)",
    files && (chat ? `5px ${actual.files}px` : "minmax(0,1fr)"),
    tools && (chat ? `5px ${actual.tools}px` : "minmax(0,1fr)"),
  ].filter(Boolean).join(" ");

  const choose = (pane: Pane) => {
    if (pane === "chat") setMaximized(false);
    if (pane === "files") {
      setFilesOpen(true);
      if (!bothDocked) setToolsOpen(false);
    }
    if (pane === "tools") {
      setToolsOpen(true);
      if (!bothDocked) setFilesOpen(false);
    }
    if (pane === "files" || pane === "tools") setSide(pane);
    setFocus(pane);
  };

  function closePanel(pane: "files" | "tools") {
    setMaximized(false);
    if (pane === "files" || (!bothDocked && !maximized)) setFilesOpen(false);
    if (pane === "tools" || (!bothDocked && !maximized)) setToolsOpen(false);
    setSide(pane === "tools" ? "files" : "tools");
    setFocus("chat");
  }

  function toggleNav() {
    if (navDocked) {
      setCollapsed(true);
      setFocus("chat");
    } else if (!single && width >= (layout === "full" ? 672 : 710)) {
      setCollapsed(false);
      setFocus("nav");
    } else {
      setFocus(focus === "nav" ? "chat" : "nav");
    }
  }
  return {
    root, columns, layout, setLayout, single, focus, choose, toggleNav, nav, navOnly, chat, files, filesOpen, tools, toolsSelected,
    focused, toggleFocus: () => layout === "focus" ? setLayout("auto") : setMaximized(!maximized),
    divider, reset: () => { setSizes({}); setCollapsed(false); },
    closeFiles: () => closePanel("files"),
    closeTools: () => closePanel("tools"),
  };
}
