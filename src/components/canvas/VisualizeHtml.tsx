import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { VisualState } from "../../lib/visualize";
import { frameShell, mountVisualFrame } from "./visualizeFrame";

// Both clients publish the resolved theme here. The phone has no desktop store.
function watchTheme(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}
const readTheme = () => document.documentElement.dataset.theme || "dark";

interface Props {
  html: string;
  title: string;
  language: "zh" | "en";
  state: VisualState;
  onChange: (state: VisualState, interacted?: boolean) => void;
}

export default function VisualizeHtml(props: Props) {
  const { html, language, title } = props;
  const theme = useSyncExternalStore(watchTheme, readTheme);
  const latest = useRef(props);
  latest.current = props;
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [height, setHeight] = useState(144);
  const [ready, setReady] = useState(false);
  const [retry, setRetry] = useState(0);
  const zh = language === "zh";
  useEffect(() => {
    if (!loaded || !frame.current) return;
    const host = frame.current;
    let stop: (() => void) | undefined;
    function start() {
      if (stop) return;
      setReady(false);
      try {
        stop = mountVisualFrame(host, html, latest.current.state, theme, {
          resize: setHeight, error: setError,
          update(values, interacted) {
            setReady(true);
            if (JSON.stringify(values) !== JSON.stringify(latest.current.state)) latest.current.onChange(values, interacted);
          },
        });
      } catch (e) { setError(e instanceof Error ? e.message : "script"); }
    }
    // A long transcript can contain many previews. No worker for an offscreen card.
    const observer = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting) start();
      else { stop?.(); stop = undefined; }
    }, { rootMargin: "160px" });
    observer.observe(host);
    return () => { observer.disconnect(); stop?.(); };
  }, [loaded, html, retry, theme]);
  return <div className="vz-custom" data-testid="visualize-custom" data-ready={ready && !error}>
    <iframe ref={frame} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer"
      srcDoc={frameShell} style={{ height }} hidden={!!error}
      onLoad={() => setLoaded(true)} />
    {!ready && !error && <small role="status">{zh ? "正在准备本地交互…" : "Preparing local controls…"}</small>}
    {error && <div role="alert">
      {error === "timeout" ? (zh ? "计算超时，已停止预览。" : "Time limit reached. Preview stopped.")
        : (zh ? "无法运行此预览。请使用简单的本地控件、唯一 ID 和独立的 script 标签。" :
          "Cannot run this preview. Use simple local controls, unique IDs and a separate script tag.")}
      <button type="button" onClick={() => { setError(""); setRetry(n => n+1); }}>{zh ? "重试" : "Retry"}</button>
      <details><summary>{zh ? "查看源码" : "View source"}</summary><pre>{html}</pre></details>
    </div>}
  </div>;
}
