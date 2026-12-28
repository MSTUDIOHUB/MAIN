// Trusted, self-contained event bridge in an opaque-origin frame. Loaded as
// text by Vite. Model markup is received as data after startup. The only
// script allowed in this document is this bridge, never a widget script.
"use strict";
const tags = new Set(("style div span label input output button select option section article main header footer " +
  "b strong small em i br p ul ol li h1 h2 h3 h4 h5 h6 hr pre code table thead tbody tr th td progress meter " +
  "details summary svg g rect line circle ellipse path polyline polygon text").split(" "));
const attrs = new Set(("id class style for type name value max min step checked selected disabled hidden open " +
  "placeholder aria-label role title colspan rowspan").split(" "));
const geometry = new Set("x y x1 x2 y1 y2 d width height viewBox cx cy r rx ry fill stroke stroke-width points opacity transform text-anchor".split(" "));
const safeCSS = s => !/[@\\]|url\s*\(|image-set\s*\(|\/\*|(?:https?|data|file|blob|tauri):/i.test(s);
const control = el => ["input","select"].includes(el.localName);
const toggle = el =>
  el.type === "checkbox" || el.type === "radio";

function prepare(doc, html, saved) {
  const template = doc.createElement("template");
  template.innerHTML = html;
  const scripts = [];
  const nodes = new Map();
  const children = Array.from(template.content.querySelectorAll("*"));
  if (children.length > 350) throw Error("limit");
  for (const el of children) {
    const tag = el.localName;
    if (tag === "title" || (tag === "meta" && (el.hasAttribute("charset") || el.getAttribute("name") === "viewport"))) {
      el.remove();
      continue;
    }
    if (tag === "script" && el.namespaceURI === "http://www.w3.org/1999/xhtml" &&
        (!el.attributes.length || (el.attributes.length === 1 && el.getAttribute("type") === "text/javascript"))) {
      scripts.push(el.textContent ?? ""); el.remove(); continue;
    }
    if (!tags.has(tag) || (tag === "style" && !safeCSS(el.textContent ?? ""))) throw Error("markup");
    for (const { name, value } of Array.from(el.attributes)) {
      if ((!attrs.has(name) && !geometry.has(name)) ||
          ((name === "style" || geometry.has(name)) && !safeCSS(value))) throw Error("markup");
    }
    if (tag === "input" && !/^(range|number|checkbox|radio|text|color)$/.test(el.type)) throw Error("markup");
    if (control(el)) el.setAttribute("autocomplete", "off");
    if (el.id) {
      if (!/^[a-zA-Z][\w.-]{0,63}$/.test(el.id) || nodes.has(el.id) || el.id === "main-content" || tag === "style") throw Error("id");
      nodes.set(el.id, el);
    }
  }
  if (!template.content.firstElementChild || nodes.size > 96) throw Error("limit");
  const root = doc.getElementById("main-content");
  root.replaceChildren(template.content);
  for (const [key, value] of Object.entries(saved)) {
    const el = nodes.get(key);
    if (el && control(el)) {
      if (toggle(el)) el.checked = value === "true";
      else el.value = value;
    }
  }
  return { root, nodes, script: scripts.join("\n") };
}

function patch(nodes, outputs, updates) {
  if (!Array.isArray(updates) || updates.length > 512) throw Error("limit");
  for (const change of updates) {
    if (!Array.isArray(change) || change.length !== 3 || !change.every(x => typeof x === "string")) throw Error("script");
    const [id,key,value] = change;
    const el = nodes.get(id);
    if (!el || value.length > 2048) throw Error("script");
    if (key === "value" && (control(el) || ["output","progress","meter"].includes(el.localName))) {
      el.value = value;
    } else if (key === "checked" && control(el) && toggle(el)) el.checked = value === "true";
    else if (key === "textContent") {
      el.textContent = value;
      // Local models also use a span, b or div for calculated values.
      if (!control(el) && el.localName !== "button") outputs.add(id);
    }
    else if (key === "className") el.setAttribute("class", value);
    else if (key === "hidden" || key === "disabled") el.toggleAttribute(key, value === "true");
    else if (key.startsWith("attr.") && geometry.has(key.slice(5)) && safeCSS(value)) el.setAttribute(key.slice(5), value);
    else if (key.startsWith("style.") && safeCSS(value)) {
      const prop = key.slice(6).replace(/[A-Z]/g, c => "-" + c.toLowerCase());
      if (/^[a-z-]{1,48}$/.test(prop)) el.style.setProperty(prop, value);
    }
  }
}

function connect(port, html, saved, palette) {
  const send = message => port.postMessage(message);
  const style = document.documentElement.style;
  style.colorScheme = palette.theme;
  for (const name of ["ink", "panel", "line", "accent"]) style.setProperty("--" + name, palette[name]);
  const { root, nodes, script } = prepare(document, html, saved);
  const controls = Array.from(nodes).filter(([, el]) => control(el));
  const short = text => text.slice(0, 256).replace(/[\uD800-\uDBFF]$/, "");
  const fields = () => controls.map(([id, el]) => [id, short(el.value), toggle(el) && el.checked]);
  let interacted = false;
  const outputs = new Set(Array.from(nodes).filter(([,el]) => el.localName === "output").map(([id]) => id));
  const capture = () => {
    const values = [];
    for (const [id, el] of controls) values.push([id, toggle(el) ? String(el.checked) : short(el.value)]);
    for (const id of outputs) {
      const el = nodes.get(id);
      if (el.isConnected && !el.closest("[hidden]")) values.push([id, short(el.textContent ?? "")]);
    }
    send({ kind: "snapshot", state: Object.fromEntries(values.slice(0, 48)), interacted });
  };
  const events = ["input", "change", "click"];
  const queue = [];
  let busy = false;
  const observer = new ResizeObserver(() => send({kind: "resize", height: root.offsetHeight + 2}));
  const dispose = () => {
    observer.disconnect();
    for (const type of events) root.removeEventListener(type, handle);
    port.close();
  };
  const run = data => {
    busy = true;
    send({kind: "run", data});
  };
  function handle(event) {
    const el = event.target.closest("button,input,select,[id]");
    if (!el || !nodes.has(el.id)) return;
    interacted = true;
    if (!script) return capture();
    const data = { id: el.id, type: event.type, inputs: fields() };
    if (!busy) return run(data);
    const last = queue[queue.length - 1];
    if (event.type === "input" && last?.id === el.id && last.type === "input") queue.pop();
    if (queue.length >= 32) return send({kind: "error"});
    queue.push(data);
  }
  port.onmessage = ({data}) => {
    if (data.kind === "stop") return dispose();
    busy = false;
    try {
      patch(nodes, outputs, data.changes);
      if (queue.length) run(queue.shift());
      else capture();
    } catch { send({kind: "error"}); }
  };
  observer.observe(root);
  for (const type of events) root.addEventListener(type, handle);
  if (script) {
    const elements = Array.from(nodes, ([id, el]) => ({
      id, tagName: el.tagName, type: el.getAttribute("type"), value: control(el) ? el.value : el.getAttribute("value") ?? "",
      textContent: (el.textContent ?? "").slice(0, 2048), className: el.getAttribute("class") ?? "",
      checked: !!el.checked, hidden: el.hasAttribute("hidden"), disabled: el.hasAttribute("disabled"),
      min: el.getAttribute("min"), max: el.getAttribute("max"), step: el.getAttribute("step"),
    }));
    run({kind: "init", script, elements});
  } else capture();
  return dispose;
}

let disconnect;
window.addEventListener("message", event => {
  const port = event.ports[0];
  if (event.source !== parent || !port || event.data?.kind !== "visualize") return;
  disconnect?.();
  const { html, saved, palette } = event.data;
  try { disconnect = connect(port, html, saved, palette); }
  catch { port.postMessage({kind:"error"}); }
});
