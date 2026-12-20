import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { IconRefresh, IconExpand, IconStop, IconClose, IconTerminal } from "../../src/components/Icons";
import { ToolButton } from "./ToolButton";
import type { RemoteWorkbenchAction, RemoteWorkbenchResult } from "./protocol";

type Command = Extract<RemoteWorkbenchAction, { kind: "terminal" }>;

export default function RemoteTerminal({ request, connected, zh }: {
  request: (action: RemoteWorkbenchAction) => Promise<RemoteWorkbenchResult>;
  connected: boolean;
  zh: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const send = useRef<(op: Command["operation"], text?: string) => void>(() => {});
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!connected) return;
    const el = host.current!;
    const term = new Terminal({ fontSize: 12, cursorBlink: true, allowProposedApi: false, scrollback: 3000 });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    const measure = () => { if (el.clientWidth > 30 && el.clientHeight > 40) fit.fit(); };
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    measure();
    let active = true;
    let ready = false;
    let pid: number | undefined;
    let offset: number | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let flush: ReturnType<typeof setTimeout>;
    let pending = Promise.resolve();
    let buffer = "";
    let replaying = false;
    function forgetPendingInput() {
      clearTimeout(flush);
      buffer = "";
    }
    const enqueue = (operation: Command["operation"], text?: string) => {
      clearTimeout(timer);
      const expected = pid;
      pending = pending.then(async () => {
        if (!active || (operation !== "read" && operation !== "open" && (!ready || expected !== pid))) return;
        const result = await request({ kind: "terminal", operation, text, pid, offset, cols: term.cols, rows: term.rows });
        if (!active || result.kind !== "terminal") return;
        setError("");
        ready = result.running;
        setRunning(ready);
        if (result.reset || result.pid !== pid) {
          forgetPendingInput();
          term.reset();
          // Old escape sequences can elicit automatic xterm responses. Do not
          // send those as fresh keystrokes to an already running shell.
          if (result.text) {
            replaying = true;
            await new Promise<void>(resolve => term.write(result.text, resolve));
            replaying = false;
            if (!active) return;
          }
        } else if (result.text) term.write(result.text);
        pid = result.pid;
        offset = result.offset;
        if (operation === "open") term.focus();
        clearTimeout(timer);
        if (ready) timer = setTimeout(() => {
          if (active && !document.hidden && el.clientWidth) enqueue("read");
          else if (active) timer = setTimeout(pollVisible, 1200);
        }, result.text ? 240 : 1000);
      }).catch(err => {
        if (!active) return;
        ready = false;
        forgetPendingInput();
        clearTimeout(timer);
        setError(String(err.message || err));
      });
    };
    function pollVisible() {
      if (!active || !ready) return;
      if (!document.hidden && el.clientWidth) enqueue("read");
      else timer = setTimeout(pollVisible, 1200);
    }
    const data = term.onData(text => {
      if (!active || !ready || replaying) return;
      const owner = pid;
      buffer += text;
      clearTimeout(flush);
      flush = setTimeout(() => {
        if (pid === owner && ready) enqueue("input", buffer);
        buffer = "";
      }, 35);
    });
    send.current = enqueue;
    enqueue("read");
    return () => {
      active = false;
      clearTimeout(timer);
      forgetPendingInput();
      resize.disconnect();
      data.dispose();
      term.dispose();
      // The view never owns the process. Only an explicit close ends the PTY.
    };
  }, [request, connected, retry]);

  return <div className="rw-terminal">
    <div className="btn-row">
      {error ? <ToolButton icon={<IconRefresh className="icon" />} label={zh ? "重连" : "Reconnect"} onClick={() => setRetry(v => v + 1)} />
        : running ? <>
          <ToolButton icon={<IconExpand className="icon" />} label={zh ? "适配尺寸" : "Fit PTY"} disabled={!connected} onClick={() => send.current("resize")} />
          <ToolButton icon={<IconStop className="icon" />} label={zh ? "中断 (Ctrl+C)" : "Interrupt (Ctrl+C)"} disabled={!connected} onClick={() => send.current("input", String.fromCharCode(3))} />
          <ToolButton icon={<IconClose className="icon" />} label={zh ? "结束" : "End"} className="danger" disabled={!connected} onClick={() => {
            if (confirm(zh ? "结束当前会话的终端进程？" : "End this session’s terminal process?")) send.current("close");
          }} />
        </> : <ToolButton icon={<IconTerminal className="icon" />} label={zh ? "打开终端" : "Open terminal"} disabled={!connected} onClick={() => send.current("open")} />}
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="rw-pty" ref={host} />
  </div>;
}
