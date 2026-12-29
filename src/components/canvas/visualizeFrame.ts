import { boundedVisualState, type VisualState } from "../../lib/visualize";
import VisualWorker from "./visualizeWorker?worker&inline";
import bridge from "./visualizeBridge.js?raw";

// WebKit suppresses even parent-installed DOM event handlers in scriptless
// frames. Use an opaque origin, a nonce for our static bridge only, and a
// private port. No model content is interpolated into the frame document.
const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
export const frameShell = `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; script-src 'nonce-${nonce}'">
<style>
:root{font:14px/1.55 system-ui,sans-serif;color:var(--ink);accent-color:var(--accent);overflow-wrap:anywhere}
body{margin:0}*{box-sizing:border-box}#main-content{display:flow-root;padding:12px}
#main-content [hidden]{display:none!important}
fieldset{min-width:0;margin-inline:0;border:1px solid var(--line);border-radius:10px}
section,article,.card{background:var(--panel);border-radius:12px;padding:14px;margin-block:8px}
label{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-block:8px}
button,input,select{font:inherit;color:inherit;max-width:100%}
input:not([type=range],[type=checkbox],[type=radio]),select,button{padding:6px 10px;background:var(--panel);border:1px solid var(--line);border-radius:8px}
button{cursor:pointer}button:hover{border-color:var(--accent)}
input[type=range]{flex:1;min-width:92px}output{font-variant-numeric:tabular-nums;font-weight:600;color:var(--accent)}
h1,h2,h3,p{margin:.5em 0}h1{font-size:19px}h2,h3{font-size:16px}
table{border-collapse:collapse}td,th{border-bottom:1px solid var(--line);padding:6px}svg{max-width:100%}
</style></head><body><main id="main-content"></main><script nonce="${nonce}">${bridge}</script></body></html>`;

export function mountVisualFrame(host: HTMLIFrameElement, html: string, saved: VisualState, theme: string, callbacks: {
  update: (values: VisualState, interacted: boolean) => void;
  error: (reason: string) => void;
  resize: (height: number) => void;
}) {
  const frame = host.contentWindow;
  if (!frame) throw Error("missing frame");
  const style = getComputedStyle(host);
  const palette = {
    theme: theme === "light" ? "light" : "dark",
    ink: style.getPropertyValue("--surface-text"),
    panel: style.getPropertyValue("--surface-2"),
    line: style.getPropertyValue("--surface-border"),
    accent: style.getPropertyValue("--accent-light"),
  };
  const { port1: port, port2 } = new MessageChannel();
  let worker: Worker | undefined;
  let disposed = false;
  let timer = window.setTimeout(() => fail("timeout"), 8000);
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    worker?.terminate();
    port.postMessage({ kind: "stop" });
    port.close();
  }
  function fail(reason: string) {
    if (disposed) return;
    dispose();
    callbacks.error(reason);
  }
  port.onmessage = ({ data: message }) => {
    if (disposed) return;
    switch (message.kind) {
      case "resize":
        if (Number.isFinite(message.height)) callbacks.resize(Math.min(560, Math.max(96, message.height)));
        break;
      case "snapshot":
        clearTimeout(timer);
        callbacks.update(boundedVisualState(message.state), message.interacted === true);
        break;
      case "run":
        try {
          if (!worker) {
            if (message.data.kind !== "init") return fail("script");
            worker = new VisualWorker();
            worker.onerror = () => fail("script");
            worker.onmessage = ({ data }) => {
              if (disposed) return;
              if (data.error) return fail(data.error);
              port.postMessage({ changes: data.changes });
            };
          } else {
            if (message.data.kind === "init") return fail("script");
            clearTimeout(timer);
            timer = window.setTimeout(() => fail("timeout"), 1500);
          }
          worker.postMessage(message.data);
        } catch { fail("script"); }
        break;
      default: fail("markup");
    }
  };
  // Opaque origins require "*". Only the specific frame receives the port.
  frame.postMessage({ kind: "visualize", html, saved: boundedVisualState(saved), palette }, "*", [port2]);
  return dispose;
}
