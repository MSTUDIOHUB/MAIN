// Trusted, self-contained event bridge in an opaque-origin frame. Loaded as
// text by Vite. Model markup is received as data after startup. The only
// script allowed in this document is this bridge, never a widget script.
"use strict";
const tags = new Set(("style div span label input output button select option fieldset legend section article main header footer " +
  "b strong small em i br p ul ol li h1 h2 h3 h4 h5 h6 hr pre code table thead tbody tr th td progress meter " +
  "details summary figure figcaption aside nav time mark sub sup caption tfoot " +
  "svg g rect line circle ellipse path polyline polygon text tspan desc defs linearGradient radialGradient stop " +
  "clipPath mask pattern marker filter feTurbulence feColorMatrix feGaussianBlur feOffset feBlend feComposite " +
  "feFlood feMerge feMergeNode feDropShadow").split(" "));
const attrs = new Set(("id class style for type name value max min step checked selected disabled hidden open " +
  "placeholder aria-label role title colspan rowspan").split(" "));
const geometry = new Set(("x y x1 x2 y1 y2 d width height viewBox cx cy r rx ry fill stroke stroke-width points opacity transform text-anchor " +
  "preserveAspectRatio fill-opacity fill-rule stroke-opacity stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset " +
  "vector-effect pathLength dx dy dominant-baseline font-family font-size font-weight letter-spacing " +
  "offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod fx fy fr clip-path clip-rule mask filter " +
  "patternUnits patternTransform patternContentUnits marker-start marker-end marker-mid refX refY markerWidth markerHeight orient " +
  "baseFrequency numOctaves seed stitchTiles stdDeviation in in2 result values mode operator flood-color flood-opacity color-interpolation-filters").split(" "));
const flags = new Set(["hidden", "disabled", "checked", "selected", "open"]);
const token = name => /^[\w.-]{1,64}$/.test(name) ? name : "?";
// Only fragment paint servers are local. Never accept escapes, indirect
// resources, imports or arbitrary at-rules. The frame CSP remains in force.
function checkCSS(s, sheet = false) {
  // Permit ordinary author comments. Check the joined tokens too so
  // splitting a resource name across a comment cannot bypass validation.
  s = s.replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = s.match(/@(?!keyframes\b|-webkit-keyframes\b|media\b|supports\b|container\b)[\w-]*/i);
  if (rule || (!sheet && s.includes("@"))) throw Error("rule:" + token(rule?.[0].slice(1) || ""));
  if (/\\|\/\*|url\s*\((?!\s*(?:"#[a-z][\w.-]{0,63}"|'#[a-z][\w.-]{0,63}'|#[a-z][\w.-]{0,63})\s*\))|(?:image-set|image|src|paint)\s*\(|(?:https?|data|file|blob|tauri):/i.test(s)) throw Error("css");
}
function checkGeometry(name, value) {
  checkCSS(value);
  // Bound work in native SVG filters, outside the JS execution budget.
  if (name === "numOctaves" && !/^[1-4]$/.test(value)) throw Error("limit:numOctaves");
  if (name === "stdDeviation" && (value.trim().split(/[ ,]+/).some(n => !(+n >= 0 && +n <= 32)))) throw Error("limit:stdDeviation");
}
const control = el => ["input","select"].includes(el.localName);
const toggle = el =>
  el.type === "checkbox" || el.type === "radio";

function prepare(doc, html, saved) {
  const template = doc.createElement("template");
  template.innerHTML = html;
  const scripts = [];
  const nodes = new Map();
  const children = Array.from(template.content.querySelectorAll("*"));
  if (children.length > 350) throw Error("limit:elements");
  if (children.filter(el => el.localName.startsWith("fe")).length > 16) throw Error("limit:filters");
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
    if (!tags.has(tag)) throw Error("tag:" + token(tag));
    if (tag === "style") checkCSS(el.textContent ?? "", true);
    for (const { name, value } of Array.from(el.attributes)) {
      if (name === "xmlns" && tag === "svg" && value === "http://www.w3.org/2000/svg") continue;
      if (!attrs.has(name) && !geometry.has(name) && !/^(?:data|aria)-[a-z][a-z0-9-]{0,47}$/.test(name)) throw Error("attribute:" + token(tag) + "." + token(name));
      if (geometry.has(name)) checkGeometry(name, value);
      if (name === "style") checkCSS(value);
    }
    if (tag === "input" && !/^(range|number|checkbox|radio|text|color)$/.test(el.type)) throw Error("input:" + token(el.type));
    if (control(el)) el.setAttribute("autocomplete", "off");
    if (el.id) {
      if (!/^[a-zA-Z][\w.-]{0,63}$/.test(el.id) || nodes.has(el.id) || el.id === "main-content" || tag === "style") throw Error("id:" + token(el.id));
      nodes.set(el.id, el);
    }
  }
  if (!template.content.firstElementChild) throw Error("markup");
  if (nodes.size > 96) throw Error("limit:ids");
  const root = doc.getElementById("main-content");
  root.replaceChildren(template.content);
  for (const [key, value] of Object.entries(saved)) {
    const el = nodes.get(key);
    if (el && control(el)) {
      if (toggle(el)) el.checked = value === "true";
      else el.value = value;
    }
  }
  // Private handles for unnamed descendants enable local event delegation.
  // Only explicit IDs are persisted, quoted or restored.
  const handles = new Map();
  if (scripts.length) {
    for (const el of root.querySelectorAll("*")) {
      if (el.localName === "style") continue;
      const key = el.id || "@" + handles.size;
      handles.set(el, key);
      nodes.set(key, el);
    }
  }
  return { root, nodes, handles, script: scripts.join("\n") };
}

// A guest may format a changing label. Accept inert text formatting only,
// never new scripts, styles, event handlers, controls, IDs or resource URLs.
const formatting = new Set("div span b i em strong small p br h1 h2 h3 h4 h5 h6 ul ol li code pre".split(" "));
function replaceFormattedText(el, value) {
  if (!["div", "section", "article", "span", "p", "output", "button", "label"].includes(el.localName) ||
      el.namespaceURI !== "http://www.w3.org/1999/xhtml") throw Error("markup");
  const template = document.createElement("template");
  template.innerHTML = value;
  const children = template.content.querySelectorAll("*");
  if (children.length > 64) throw Error("limit");
  for (const child of children) {
    if (!formatting.has(child.localName) || child.namespaceURI !== el.namespaceURI ||
        Array.from(child.attributes).some(attr => attr.name !== "class")) throw Error("markup");
  }
  el.replaceChildren(template.content);
}

function patch(nodes, outputs, updates, warn) {
  if (!Array.isArray(updates) || updates.length > 512) throw Error("limit");
  let formatted = false;
  for (const change of updates) {
    if (!Array.isArray(change) || change.length !== 3 || !change.every(x => typeof x === "string")) throw Error("script");
    const [id,key,value] = change;
    const el = nodes.get(id);
    if (!el || value.length > 2048) throw Error("script");
    if (key === "value" && (control(el) || ["output","progress","meter"].includes(el.localName))) {
      el.value = value;
    } else if (key === "checked" && control(el) && toggle(el)) el.checked = value === "true";
    else if (key === "textContent" || key === "formattedText") {
      if (key === "formattedText") {
        replaceFormattedText(el, value);
        formatted = true;
      } else el.textContent = value;
      // Local models also use a span, b or div for calculated values.
      if (el.id && !control(el) && el.localName !== "button") outputs.add(id);
    }
    else if (key === "className") el.setAttribute("class", value);
    else if (flags.has(key)) el.toggleAttribute(key, value === "true");
    else if (key.startsWith("attr.")) {
      const name = key.slice(5);
      if (geometry.has(name)) checkGeometry(name, value);
      else if (!["class","title"].includes(name) && !/^(?:data|aria)-[a-z][a-z0-9-]{0,47}$/.test(name)) throw Error("attribute:" + token(el.localName) + "." + token(name));
      el.setAttribute(name, value);
    } else if (key.startsWith("style.")) {
      const name = key.slice(6);
      const prop = name.startsWith("--") ? name : name.replace(/[A-Z]/g, c => "-" + c.toLowerCase());
      checkCSS(value);
      if (flags.has(prop) && /^(true|false)$/.test(value)) {
        // Keep archived widgets usable, report the invalid CSS write to
        // the author during validation so new source uses DOM properties.
        warn("property:" + prop);
        el.toggleAttribute(prop, value === "true");
      } else if (/^[a-zA-Z0-9_-]{1,64}$/.test(prop) && (value === "" || CSS.supports(prop, value))) {
        el.style.setProperty(prop, value);
      } else warn("style:" + token(prop));
    } else throw Error("write:" + token(key));
  }
  if (formatted && document.getElementById("main-content").querySelectorAll("*").length > 350) throw Error("limit");
}

// Exercise handlers inside the disposable verification frame only. Never
// synthesize a user click, persist state or probe the on-screen instance.
function* sampleInputs(handles) {
  let remaining = 24;
  for (const [el] of handles) {
    if (!remaining || el.disabled || el.closest("[hidden]")) continue;
    if (el.localName === "button") {
      remaining--;
      yield { target: el, type: "click" };
    } else if (control(el)) {
      const initial = toggle(el) ? el.checked : el.value;
      if (toggle(el)) el.checked = el.type === "radio" || !el.checked;
      else if (el.localName === "select") {
        const alt = Array.from(el.options).find(o => !o.disabled && !o.selected);
        if (alt) el.value = alt.value;
      } else if (el.type === "range" || el.type === "number") {
        const step = Number(el.step) || 1;
        const n = Number(el.value);
        el.value = String(el.max && n + step > Number(el.max) ? n - step : n + step);
      } else el.value = el.type === "color" ? "#3388cc" : "1";
      // A handler may fail only on the return path. Stay within the same
      // event budget. Do not uncheck the selected radio by itself.
      const reversible = el.type === "checkbox" || el.localName === "select";
      for (let pass = 0; pass < (reversible ? 2 : 1); pass++) {
        if (pass) {
          if (el.disabled || !el.isConnected) break;
          if (toggle(el)) el.checked = initial;
          else el.value = initial;
        }
        for (const type of (toggle(el) ? ["click","input","change"] : ["input","change"])) {
          if (!remaining--) return;
          yield { target: el, type };
        }
      }
    }
  }
}

// Supplemental layout evidence only. Intentional overlays must not reject
// an otherwise functional widget. Never send user text out of the frame.
function coveredText(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let budget = 80;
  for (let text = walker.nextNode(); text && budget; text = walker.nextNode()) {
    const parent = text.parentElement;
    if (!text.textContent.trim() || parent.closest("style,svg,select,[hidden],[aria-hidden=true]")) continue;
    range.selectNodeContents(text);
    const box = range.getBoundingClientRect();
    if (box.width < 32 || box.height < 10 || box.y < 0 || box.bottom > innerHeight) continue;
    budget--;
    let hits = 0;
    for (let i = 0; i < 7; i++) {
      const stack = document.elementsFromPoint(box.x + box.width * (i + .5) / 7, box.y + box.height / 2);
      const at = stack.indexOf(parent);
      if (at <= 0) continue;
      if (stack.slice(0, at).some(other => {
        if (parent.contains(other) || other.contains(parent)) return false;
        const css = getComputedStyle(other);
        return +css.opacity > .5 && (css.backgroundColor.startsWith("rgb(") || css.backgroundImage.includes("gradient("));
      })) hits++;
    }
    if (hits >= 2) return "covered:" + innerWidth + ":" + Math.round(box.y) + ":" + Math.round(box.height);
  }
}

function connect(port, html, saved, palette, verify) {
  const send = message => port.postMessage(message);
  const style = document.documentElement.style;
  style.colorScheme = palette.theme;
  for (const name of ["ink", "panel", "line", "accent"]) style.setProperty("--" + name, palette[name]);
  const { root, nodes, handles, script } = prepare(document, html, saved);
  const probes = verify && script ? sampleInputs(handles) : null;
  let warning;
  let layout;
  const controls = Array.from(nodes).filter(([, el]) => control(el));
  const short = text => text.slice(0, 256).replace(/[\uD800-\uDBFF]$/, "");
  const fields = () => controls.map(([id, el]) => [id, short(el.value), toggle(el) && el.checked]);
  let interacted = false;
  const outputs = new Set(Array.from(nodes).filter(([,el]) => el.id && el.localName === "output").map(([id]) => id));
  const capture = () => {
    const values = [];
    for (const [id, el] of controls) if (el.id) values.push([id, toggle(el) ? String(el.checked) : short(el.value)]);
    for (const id of outputs) {
      const el = nodes.get(id);
      if (el.isConnected && !el.closest("[hidden]")) values.push([id, short(el.textContent ?? "")]);
    }
    send({ kind: "snapshot", state: Object.fromEntries(values.slice(0, 48)), interacted,
      warning: warning && layout ? warning + "|" + layout : warning });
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
    const id = script ? handles.get(el) : el?.id;
    if (!id || !nodes.has(id)) return;
    interacted = true;
    if (!script) return capture();
    const data = { id, type: event.type, inputs: fields() };
    if (!busy) return run(data);
    const last = queue[queue.length - 1];
    if (event.type === "input" && last?.id === id && last.type === "input") queue.pop();
    if (queue.length >= 32) return send({kind: "error"});
    queue.push(data);
  }
  port.onmessage = ({data}) => {
    if (data.kind === "stop") return dispose();
    busy = false;
    try {
      patch(nodes, outputs, data.changes, reason => { warning ??= reason; });
      if (verify && !interacted && warning) layout = coveredText(root);
      if (queue.length) run(queue.shift());
      else {
        const next = probes?.next().value;
        if (next) handle(next);
        else capture();
      }
    } catch (error) { send({kind: "error", reason: error.message}); }
  };
  observer.observe(root);
  if (!verify) for (const type of events) root.addEventListener(type, handle);
  if (script) {
    const elements = Array.from(handles, ([el, key]) => ({
      key, id: el.id, parent: handles.get(el.parentElement), dataset: { ...el.dataset },
      tagName: el.tagName, type: el.getAttribute("type"), name: el.getAttribute("name") ?? "",
      value: control(el) ? el.value : el.getAttribute("value") ?? "",
      textContent: (el.textContent ?? "").slice(0, 2048), className: el.getAttribute("class") ?? "",
      checked: !!el.checked, hidden: el.hasAttribute("hidden"), disabled: el.hasAttribute("disabled"),
      open: el.hasAttribute("open"), selected: !!el.selected,
      attributes: Object.fromEntries(Array.from(el.attributes, attr => [attr.name, attr.value])),
      styles: Object.fromEntries(Array.from(el.style, name => [name, el.style.getPropertyValue(name)])),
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
  const { html, saved, palette, verify } = event.data;
  try { disconnect = connect(port, html, saved, palette, verify); }
  catch (error) { port.postMessage({kind:"error", reason: error.message}); }
});
