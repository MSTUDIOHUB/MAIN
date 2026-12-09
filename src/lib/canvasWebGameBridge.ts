import { classifyAttachment } from "./attachments";
import { canvasFileTitle, type CanvasBoard, type CanvasWebGameNode } from "./canvasBoard";
import { collectUpstreamNodesInOrder, type CanvasContextDeps } from "./canvasGraph";
import { tableToRecords } from "./canvasTable";

export const WEB_GAME_BRIDGE_CHANNEL = "main-canvas-webgame-bridge";

const MAX_LIVE_GAME_IMAGES = 8;
const BARE_LOCAL_URL_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#].*)?$/i;
const ALLOWED_LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface CanvasLiveGameTable {
  nodeId: string;
  title: string;
  columns: string[];
  rows: Array<Record<string, string>>;
}

export interface CanvasLiveGameData {
  updatedAt: number;
  tables: Record<string, Array<Record<string, string>>>;
  tableList: CanvasLiveGameTable[];
  assets: Record<string, string>;
}

export interface WebGameConsoleEntry {
  id: string;
  level: "log" | "warn" | "error";
  message: string;
  stack?: string;
  timestamp: number;
}

export interface WebGameExportDeps extends Partial<CanvasContextDeps> {
  writeFile?: (path: string, content: string, workspace?: string) => Promise<void>;
}

function uniqueNames(rawNames: readonly string[], fallbackPrefix: string): string[] {
  const used = new Set<string>();
  return rawNames.map((raw, index) => {
    const base = raw.trim() || `${fallbackPrefix} ${index + 1}`;
    let name = base;
    for (let n = 2; used.has(name); n += 1) name = `${base} (${n})`;
    used.add(name);
    return name;
  });
}

/** Collects upstream tables and up to 8 image assets for live preview injection. */
export async function buildLiveGameDataPayload(
  board: CanvasBoard,
  webGameNodeId: string,
  options?: { workspace?: string; deps?: Partial<CanvasContextDeps> },
): Promise<CanvasLiveGameData> {
  const workspace = options?.workspace ?? "";
  const ordered = collectUpstreamNodesInOrder(board, webGameNodeId);
  const tableList: CanvasLiveGameTable[] = [];
  const tables: Record<string, Array<Record<string, string>>> = {};
  const usedTitles = new Set<string>();

  for (const { node } of ordered) {
    if (node.kind !== "table") continue;
    const baseTitle = node.title.trim() || "Table";
    let title = baseTitle;
    for (let n = 2; usedTitles.has(title); n += 1) title = `${baseTitle} (${n})`;
    usedTitles.add(title);
    const columns = uniqueNames(node.columns.map(column => column.name), "Column");
    const rows = tableToRecords(node);
    tableList.push({ nodeId: node.id, title, columns, rows });
    tables[title] = rows;
  }

  const assets: Record<string, string> = {};
  const imageCandidates = [...ordered]
    .reverse()
    .map(entry => entry.node)
    .filter(node =>
      (node.kind === "asset" && node.assetKind === "image") ||
      (node.kind === "file" && Boolean(workspace) && classifyAttachment(node.path) === "image"),
    );

  if (imageCandidates.length > 0) {
    let readCanvasImage = options?.deps?.readCanvasImage;
    let readCanvasAssetContent = options?.deps?.readCanvasAssetContent;
    const needsAssetReader = imageCandidates.some(node => node.kind === "asset") && !readCanvasAssetContent;
    const needsFileReader = imageCandidates.some(node => node.kind === "file") && !readCanvasImage;
    if (needsAssetReader || needsFileReader) {
      const storage = await import("./canvasStorage");
      readCanvasImage ??= storage.readCanvasImage;
      readCanvasAssetContent ??= storage.readCanvasAssetContent;
    }

    let loadedImages = 0;
    for (const node of imageCandidates) {
      if (loadedImages >= MAX_LIVE_GAME_IMAGES) break;
      try {
        if (node.kind === "asset" && readCanvasAssetContent) {
          const content = await readCanvasAssetContent(node.assetId);
          if (!content.dataUrl) continue;
          if (node.title.trim()) assets[node.title] = content.dataUrl;
          if (node.fileName.trim()) assets[node.fileName] = content.dataUrl;
          loadedImages += 1;
        } else if (node.kind === "file" && workspace && readCanvasImage) {
          const dataUrl = await readCanvasImage(workspace, node.path);
          if (!dataUrl) continue;
          const fileName = canvasFileTitle(node.path);
          if (node.title.trim()) assets[node.title] = dataUrl;
          if (fileName.trim()) assets[fileName] = dataUrl;
          loadedImages += 1;
        }
      } catch {
        // Skip unreadable image references so table data still hot-injects.
      }
    }
  }

  return { updatedAt: Date.now(), tables, tableList, assets };
}

function unwrapFencedHtml(rawText: string): string {
  const trimmed = rawText.trim();
  const singleFence = trimmed.match(/^```(?:html|htm)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (singleFence) return singleFence[1].trim();

  const blocks: string[] = [];
  const fenceRe = /```(?:html|htm)?\s*\r?\n?([\s\S]*?)\r?\n?```/gi;
  for (const match of trimmed.matchAll(fenceRe)) {
    const inner = match[1].trim();
    if (inner) blocks.push(inner);
  }
  if (blocks.length > 0) {
    const preferred =
      blocks.find(b => /<!doctype\s+html|<html\b/i.test(b)) ??
      blocks.find(b => /<body\b|<canvas\b|<script\b/i.test(b));
    if (preferred) return preferred;
  }
  return trimmed;
}

function wrapMinimalHtmlDocument(headExtra: string, bodyContent: string, hasBodyTag: boolean): string {
  const body = hasBodyTag ? bodyContent : `<body>\n${bodyContent}\n</body>`;
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="UTF-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    ...(headExtra ? [headExtra] : []),
    "</head>",
    body,
    "</html>",
  ].join("\n");
}

/** Extracts a valid HTML5 document from model output or wraps standalone game fragments. */
export function extractWebGameHtml(rawText: string): string {
  if (!rawText || !rawText.trim()) {
    throw new Error("WebGame HTML output is empty.");
  }

  const candidate = unwrapFencedHtml(rawText);
  const doctypeMatch = candidate.match(/<!DOCTYPE\s+html\b[\s\S]*?<\/html>/i);
  if (doctypeMatch) return doctypeMatch[0].trim();

  const htmlMatch = candidate.match(/<html\b[^>]*>[\s\S]*?<\/html>/i);
  if (htmlMatch) return htmlMatch[0].trim();

  const bodyMatch = candidate.match(/(<style\b[^>]*>[\s\S]*?<\/style>)?\s*(<body\b[^>]*>[\s\S]*?<\/body>)/i);
  if (bodyMatch) {
    return wrapMinimalHtmlDocument((bodyMatch[1] ?? "").trim(), bodyMatch[2].trim(), true);
  }

  const hasGameFragment =
    /<canvas\b[^>]*>[\s\S]*?<\/canvas>/i.test(candidate) ||
    /<script\b[^>]*>[\s\S]*?<\/script>/i.test(candidate);
  if (hasGameFragment) {
    const firstTag = candidate.search(/<(?:style|div|main|section|header|canvas|script|svg|h[1-6]|p|button|span)\b/i);
    const closeMatches = [...candidate.matchAll(/<\/[a-zA-Z][a-zA-Z0-9-]*\s*>/g)];
    const lastClose = closeMatches[closeMatches.length - 1];
    if (firstTag >= 0 && lastClose && lastClose.index !== undefined) {
      const fragment = candidate.slice(firstTag, lastClose.index + lastClose[0].length).trim();
      return wrapMinimalHtmlDocument("", fragment, false);
    }
  }

  throw new Error("Could not extract a valid HTML5 document or game fragment from the output.");
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, "<\\/").replace(/<!--/g, "<\\!--");
}

function injectHeadScript(rawHtml: string, scriptBlock: string): string {
  const headMatch = rawHtml.match(/<head\b[^>]*>/i);
  if (headMatch && headMatch.index !== undefined) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}\n${scriptBlock}${rawHtml.slice(insertAt)}`;
  }
  const doctypeMatch = rawHtml.match(/<!DOCTYPE\b[^>]*>\s*/i);
  if (doctypeMatch && doctypeMatch.index !== undefined) {
    const insertAt = doctypeMatch.index + doctypeMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}${scriptBlock}\n${rawHtml.slice(insertAt)}`;
  }
  return `${scriptBlock}\n${rawHtml}`;
}

/** Compiles iframe srcdoc with live data injection, screenshot capture, and console forwarding. */
export function compileWebGameSrcdoc(
  rawHtml: string,
  initialData: CanvasLiveGameData,
  bridgeToken: string,
): string {
  const bridgeScript = `<script>
(function() {
  var CHANNEL = ${safeInlineJson(WEB_GAME_BRIDGE_CHANNEL)};
  var TOKEN = ${safeInlineJson(bridgeToken)};
  window.__CANVAS_DATA__ = ${safeInlineJson(initialData)};
  var listeners = new Set();
  window.onCanvasDataUpdate = function(cb) {
    if (typeof cb !== "function") return function() {};
    listeners.add(cb);
    return function() { listeners.delete(cb); };
  };

  function postToParent(payload) {
    try {
      if (window.parent && typeof window.parent.postMessage === "function") {
        window.parent.postMessage(payload, "*");
      }
    } catch (_) {}
  }

  function formatArg(arg) {
    if (typeof arg === "string") return arg;
    if (arg instanceof Error) return arg.stack || (arg.name + ": " + arg.message);
    if (arg === null || typeof arg !== "object") {
      try { return String(arg); } catch (_) { return "[Unprintable]"; }
    }
    var seen = typeof WeakSet === "function" ? new WeakSet() : null;
    try {
      return JSON.stringify(arg, function(_, val) {
        if (typeof val === "bigint") return val.toString();
        if (val instanceof Error) return { name: val.name, message: val.message, stack: val.stack };
        if (val && typeof val === "object") {
          if (seen) {
            if (seen.has(val)) return "[Circular]";
            seen.add(val);
          }
        }
        return val;
      });
    } catch (_) {
      try { return Object.prototype.toString.call(arg); } catch (__) { return "[Object]"; }
    }
  }

  function extractStack(args) {
    for (var i = 0; i < args.length; i++) {
      if (args[i] instanceof Error && args[i].stack) return args[i].stack;
    }
    return undefined;
  }

  function emitConsole(level, args, explicitStack) {
    var parts = [];
    for (var i = 0; i < args.length; i++) parts.push(formatArg(args[i]));
    postToParent({
      channel: CHANNEL,
      token: TOKEN,
      type: "canvas:console",
      level: level,
      message: parts.join(" "),
      stack: explicitStack !== undefined ? explicitStack : extractStack(args),
      timestamp: Date.now()
    });
  }

  ["log", "warn", "error"].forEach(function(level) {
    var orig = typeof console !== "undefined" && typeof console[level] === "function" ? console[level] : null;
    if (typeof console !== "undefined") {
      console[level] = function() {
        var args = Array.prototype.slice.call(arguments);
        if (orig) {
          try { orig.apply(console, args); } catch (_) {}
        }
        emitConsole(level, args);
      };
    }
  });

  var reportedErrors = typeof WeakSet === "function" ? new WeakSet() : null;
  var lastErrorSig = "";
  function reportRuntimeError(message, stack, obj) {
    if (obj && typeof obj === "object" && reportedErrors) {
      if (reportedErrors.has(obj)) return;
      reportedErrors.add(obj);
    } else {
      var sig = String(message || "") + "|" + String(stack || "");
      if (sig && sig === lastErrorSig) return;
      lastErrorSig = sig;
    }
    emitConsole("error", [message || "Uncaught error"], stack);
  }

  var prevOnError = window.onerror;
  window.onerror = function(message, source, lineno, colno, error) {
    var detail = error && error.message ? error.message : String(message || "Uncaught error");
    var stack = (error && error.stack) || (source ? source + ":" + lineno + ":" + colno : undefined);
    reportRuntimeError(detail, stack, error);
    if (typeof prevOnError === "function") {
      return prevOnError.apply(this, arguments);
    }
    return false;
  };

  var prevOnRejection = window.onunhandledrejection;
  window.onunhandledrejection = function(event) {
    var reason = event && "reason" in event ? event.reason : event;
    var msg = reason instanceof Error ? reason.message : formatArg(reason);
    var stack = reason instanceof Error ? reason.stack : undefined;
    reportRuntimeError("Unhandled rejection: " + msg, stack, (event && event.promise) || reason);
    if (typeof prevOnRejection === "function") {
      return prevOnRejection.apply(this, arguments);
    }
  };

  if (typeof window.addEventListener === "function") {
    window.addEventListener("error", function(event) {
      var err = event && event.error;
      var msg = (err && err.message) || (event && event.message) || "Uncaught error";
      var stack = (err && err.stack) || (event && event.filename ? event.filename + ":" + event.lineno + ":" + event.colno : undefined);
      reportRuntimeError(msg, stack, err);
    });

    window.addEventListener("unhandledrejection", function(event) {
      var reason = event && "reason" in event ? event.reason : event;
      var msg = reason instanceof Error ? reason.message : formatArg(reason);
      var stack = reason instanceof Error ? reason.stack : undefined;
      reportRuntimeError("Unhandled rejection: " + msg, stack, (event && event.promise) || reason);
    });

    window.addEventListener("message", function(event) {
      var msg = event && event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.channel !== CHANNEL || msg.token !== TOKEN) return;

      if (msg.type === "canvas:data-update") {
        var nextData = msg.data !== undefined ? msg.data : msg.payload;
        window.__CANVAS_DATA__ = nextData;
        listeners.forEach(function(cb) {
          try { cb(nextData); } catch (err) { emitConsole("error", ["onCanvasDataUpdate callback error:", err]); }
        });
        if (typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
          window.dispatchEvent(new CustomEvent("canvas:data-update", { detail: nextData }));
        }
      } else if (msg.type === "canvas:capture-screenshot") {
        var canvases = typeof document !== "undefined" && typeof document.querySelectorAll === "function"
          ? Array.prototype.slice.call(document.querySelectorAll("canvas"))
          : [];
        var largest = null;
        var largestArea = -1;
        for (var i = 0; i < canvases.length; i++) {
          var c = canvases[i];
          var rect = typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : null;
          var area = rect && rect.width > 0 && rect.height > 0
            ? rect.width * rect.height
            : (Number(c.width) || 0) * (Number(c.height) || 0);
          if (area > largestArea) {
            largestArea = area;
            largest = c;
          }
        }
        if (!largest) {
          postToParent({
            channel: CHANNEL,
            token: TOKEN,
            type: "canvas:screenshot",
            requestId: msg.requestId,
            error: "No <canvas> element found in WebGame preview."
          });
          return;
        }
        try {
          var dataUrl = largest.toDataURL("image/png");
          if (!dataUrl || dataUrl === "data:,") {
            postToParent({
              channel: CHANNEL,
              token: TOKEN,
              type: "canvas:screenshot",
              requestId: msg.requestId,
              error: "Canvas screenshot returned empty image data."
            });
            return;
          }
          postToParent({
            channel: CHANNEL,
            token: TOKEN,
            type: "canvas:screenshot",
            requestId: msg.requestId,
            dataUrl: dataUrl
          });
        } catch (err) {
          postToParent({
            channel: CHANNEL,
            token: TOKEN,
            type: "canvas:screenshot",
            requestId: msg.requestId,
            error: "Unable to capture screenshot: " + (err && err.message ? err.message : String(err))
          });
        }
      }
    });
  }
})();
</script>`;
  return injectHeadScript(rawHtml, bridgeScript);
}

/** Compiles self-contained HTML with embedded data and safe local update stub for export. */
export function compileStandaloneExportHtml(rawHtml: string, initialData: CanvasLiveGameData): string {
  const standaloneScript = `<script>
(function() {
  window.__CANVAS_DATA__ = ${safeInlineJson(initialData)};
  var listeners = new Set();
  window.onCanvasDataUpdate = function(cb) {
    if (typeof cb !== "function") return function() {};
    listeners.add(cb);
    return function() { listeners.delete(cb); };
  };
})();
</script>`;
  return injectHeadScript(rawHtml, standaloneScript);
}

/** Validates and normalizes localhost preview URLs, blocking external hosts and unsafe schemes. */
export function validateLocalPreviewUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter a localhost preview URL." };
  }
  const candidate = BARE_LOCAL_URL_RE.test(trimmed) ? `http://${trimmed}` : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: "Invalid preview URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http and https localhost URLs are allowed." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Preview URL cannot include credentials." };
  }
  if (!ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: "Preview URL host must be localhost, 127.0.0.1, or [::1]." };
  }
  return { ok: true, url: parsed.toString() };
}

function assertValidRelativeExportPath(relativePath: string): string {
  const trimmed = relativePath.trim();
  const hasDrivePrefix = /^[a-zA-Z]:/.test(trimmed);
  const hasControl = [...trimmed].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    hasDrivePrefix ||
    hasControl ||
    trimmed.split(/[\\/]/).some(part => part === "" || part === "." || part === "..")
  ) {
    throw new Error("A project-relative export path is required.");
  }
  return trimmed;
}

/** Compiles standalone HTML with live upstream data and writes it to the workspace. */
export async function exportWebGameToWorkspace(
  node: CanvasWebGameNode,
  board: CanvasBoard,
  workspace: string,
  relativePath: string,
  deps?: WebGameExportDeps,
): Promise<{ path: string; html: string; updatedAt: number }> {
  if (!workspace.trim()) {
    throw new Error("A workspace is required to export a WebGame.");
  }
  const cleanPath = assertValidRelativeExportPath(relativePath);
  if (!node.html.trim()) {
    throw new Error("WebGame node has no HTML content to export.");
  }
  const initialData = await buildLiveGameDataPayload(board, node.id, { workspace, deps });
  const html = compileStandaloneExportHtml(node.html, initialData);
  const writeFile = deps?.writeFile ?? (await import("./ipc")).writeFile;
  await writeFile(cleanPath, html, workspace);
  return { path: cleanPath, html, updatedAt: initialData.updatedAt };
}
