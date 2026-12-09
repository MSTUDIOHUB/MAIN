import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { classifyAttachment } from "../../lib/attachments";
import type { CanvasBoard, CanvasWebGameNode } from "../../lib/canvasBoard";
import { collectUpstreamNodesInOrder } from "../../lib/canvasGraph";
import {
  WEB_GAME_BRIDGE_CHANNEL,
  buildLiveGameDataPayload,
  compileWebGameSrcdoc,
  validateLocalPreviewUrl,
  type CanvasLiveGameData,
  type WebGameConsoleEntry,
} from "../../lib/canvasWebGameBridge";
import {
  IconClose,
  IconExternalLink,
  IconGlobe,
  IconImageIcon,
  IconRefresh,
  IconTerminal,
  IconTrash,
  IconZap,
} from "../Icons";

export interface LocalGamePreviewChatPayload {
  title: string;
  prompt: string;
  screenshotDataUrl?: string;
  nodeId?: string;
}

export interface LocalGamePreviewPaneProps {
  board: CanvasBoard | null;
  workspace: string;
  language: "zh" | "en";
  activeNodeId: string | null;
  onSelectNodeId: (nodeId: string | null) => void;
  suggestedLocalUrls: readonly string[];
  onFixInNode: (nodeId: string, instruction: string) => void;
  onSendToChat: (payload: LocalGamePreviewChatPayload) => void;
}

type PreviewSourceMode = "sandbox" | "url";
type PreviewViewportPreset = "responsive" | "desktop" | "mobile";

interface CompiledSandboxDoc {
  instanceKey: string;
  nodeId: string;
  html: string;
  token: string;
  srcdoc: string;
}

interface PendingScreenshotRequest {
  requestId: string;
  timer: number;
  resolve: (result: { dataUrl?: string; error?: string }) => void;
}

const MAX_CONSOLE_ENTRIES = 200;
const SCREENSHOT_TIMEOUT_MS = 2000;

const VIEWPORT_DIMENSIONS: Record<Exclude<PreviewViewportPreset, "responsive">, { width: number; height: number }> = {
  desktop: { width: 1280, height: 720 },
  mobile: { width: 390, height: 844 },
};

const PREVIEW_COPY = {
  zh: {
    sourceTabsLabel: "预览来源",
    sandboxTab: "画布原型",
    urlTab: "本地服务",
    nodeSelectLabel: "选择游戏节点",
    noGameNodes: "画布中暂无网页游戏节点",
    noGameNodesHint: "在画布中新建网页游戏节点，或切换到「本地服务」预览本地开发服务器。",
    emptyGameHtml: "当前游戏节点尚无 HTML 内容",
    liveSync: "实时同步",
    liveSyncTitle: "上游表格或图片变更时热注入到试玩画面，不重载 iframe",
    reload: "重新加载",
    viewportLabel: "视口预设",
    viewportAuto: "自适应",
    viewportDesktop: "16:9",
    viewportMobile: "9:16",
    screenshot: "截图",
    screenshotCapturing: "截图中…",
    screenshotUrlOnlyNotice: "本地服务模式受跨域限制，仅画布原型模式支持一键截图。",
    screenshotNoGameNotice: "当前没有可截图的画布游戏原型。",
    screenshotTimeout: "截图超时（2 秒内未收到画布响应）。",
    screenshotCaptured: "已捕获试玩画面截图",
    sendScreenshotToChat: "发给主对话",
    dismiss: "关闭",
    urlPlaceholder: "输入 localhost 地址，例如 http://localhost:5173",
    urlGo: "打开",
    openExternal: "在浏览器打开",
    detectedServers: "已检测本地服务",
    urlEmptyTitle: "本地服务试玩",
    urlEmptyHint: "输入 localhost / 127.0.0.1 地址，或点击上方检测到的本地开发服务器。",
    console: "控制台",
    consoleEmpty: "暂无控制台日志或运行错误。",
    clearConsole: "清空",
    fixInNode: "节点 AI 修复",
    fixInChat: "发给主对话修复",
    compiling: "正在加载试玩环境…",
    iframeTitle: "网页游戏试玩窗口",
    urlIframeTitle: "本地服务预览窗口",
  },
  en: {
    sourceTabsLabel: "Preview source",
    sandboxTab: "Prototype",
    urlTab: "Localhost",
    nodeSelectLabel: "Select web game node",
    noGameNodes: "No web game nodes on this canvas",
    noGameNodesHint: "Create a Web Game node on the canvas, or switch to Localhost to preview a local dev server.",
    emptyGameHtml: "This Web Game node has no HTML content yet",
    liveSync: "Live Sync",
    liveSyncTitle: "Hot-inject upstream table and asset updates without reloading the iframe",
    reload: "Reload",
    viewportLabel: "Viewport preset",
    viewportAuto: "Auto",
    viewportDesktop: "16:9",
    viewportMobile: "9:16",
    screenshot: "Screenshot",
    screenshotCapturing: "Capturing…",
    screenshotUrlOnlyNotice: "Screenshot capture is only available in Prototype mode.",
    screenshotNoGameNotice: "No active Web Game prototype is available to capture.",
    screenshotTimeout: "Screenshot capture timed out after 2s.",
    screenshotCaptured: "Captured game screenshot",
    sendScreenshotToChat: "Send to Chat",
    dismiss: "Dismiss",
    urlPlaceholder: "Enter localhost URL, e.g. http://localhost:5173",
    urlGo: "Go",
    openExternal: "Open in browser",
    detectedServers: "Detected local servers",
    urlEmptyTitle: "Localhost Preview",
    urlEmptyHint: "Enter a localhost / 127.0.0.1 URL above or click a detected local dev server.",
    console: "Console",
    consoleEmpty: "No console output or runtime errors yet.",
    clearConsole: "Clear",
    fixInNode: "Fix with Node AI",
    fixInChat: "Send Errors to Chat",
    compiling: "Loading game preview…",
    iframeTitle: "Web game prototype preview",
    urlIframeTitle: "Localhost game preview",
  },
};

function createBridgeToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `bridge-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function openLocalUrlExternally(url: string): void {
  void openUrl(url).catch(() => {
    window.open(url, "_blank", "noopener,noreferrer");
  });
}

function computeUpstreamFingerprint(board: CanvasBoard | null, webGameNodeId: string | null): string {
  if (!board || !webGameNodeId) return "";
  const upstream = collectUpstreamNodesInOrder(board, webGameNodeId);
  const signature: unknown[] = [];
  for (const { node } of upstream) {
    if (node.kind === "table") {
      signature.push({
        k: "table",
        id: node.id,
        title: node.title,
        columns: node.columns.map(col => [col.id, col.name, col.type ?? ""]),
        rows: node.rows.map(row => [row.id, row.cells]),
      });
    } else if (node.kind === "asset" && node.assetKind === "image") {
      signature.push({
        k: "asset",
        id: node.id,
        title: node.title,
        assetId: node.assetId,
        fileName: node.fileName,
      });
    } else if (node.kind === "file" && classifyAttachment(node.path) === "image") {
      signature.push({
        k: "file",
        id: node.id,
        title: node.title,
        path: node.path,
      });
    }
  }
  return JSON.stringify(signature);
}

function formatErrorPrompt(
  language: "zh" | "en",
  targetLabel: string,
  errors: readonly WebGameConsoleEntry[],
  forNodeAi: boolean,
): string {
  const recent = errors.slice(-10);
  const lines = recent.map((entry, index) => {
    const stackPart = entry.stack && entry.stack.trim() && entry.stack.trim() !== entry.message.trim()
      ? `\n   Stack: ${entry.stack.trim().slice(0, 400)}`
      : "";
    return `${index + 1}. ${entry.message}${stackPart}`;
  });
  if (forNodeAi) {
    return language === "en"
      ? `Fix the following runtime error(s) in “${targetLabel}” while preserving existing gameplay and live __CANVAS_DATA__ integration:\n\n${lines.join("\n")}`
      : `请修复《${targetLabel}》运行时的以下错误，同时保留现有玩法和 window.__CANVAS_DATA__ 实时数据联动：\n\n${lines.join("\n")}`;
  }
  return language === "en"
    ? `Please help fix the runtime error(s) captured in the Local Game Preview for “${targetLabel}”:\n\n\`\`\`\n${lines.join("\n")}\n\`\`\``
    : `请协助修复本地试玩窗口中《${targetLabel}》捕获到的以下运行错误：\n\n\`\`\`\n${lines.join("\n")}\n\`\`\``;
}

function formatEntryTime(timestamp: number): string {
  try {
    const date = new Date(timestamp);
    return date.toTimeString().slice(0, 8);
  } catch {
    return "";
  }
}

export default function LocalGamePreviewPane({
  board,
  workspace,
  language,
  activeNodeId,
  onSelectNodeId,
  suggestedLocalUrls,
  onFixInNode,
  onSendToChat,
}: LocalGamePreviewPaneProps) {
  const copy = PREVIEW_COPY[language];
  const [sourceMode, setSourceMode] = useState<PreviewSourceMode>("sandbox");
  const [liveSync, setLiveSync] = useState(true);
  const [viewport, setViewport] = useState<PreviewViewportPreset>("responsive");
  const [reloadNonce, setReloadNonce] = useState(0);

  // Localhost URL state
  const [urlInput, setUrlInput] = useState(() => suggestedLocalUrls[0] ?? "");
  const [activeUrl, setActiveUrl] = useState("");
  const [urlError, setUrlError] = useState<string | null>(null);

  // Sandbox compilation & live data bridge state
  const [compiled, setCompiled] = useState<CompiledSandboxDoc | null>(null);
  const [compiling, setCompiling] = useState(false);

  // Console & screenshot state
  const [consoleEntries, setConsoleEntries] = useState<WebGameConsoleEntry[]>([]);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [capturingScreenshot, setCapturingScreenshot] = useState(false);
  const [screenshotDataUrl, setScreenshotDataUrl] = useState<string | null>(null);
  const [screenshotNotice, setScreenshotNotice] = useState<string | null>(null);

  // Stage container size for scaled fixed viewports (16:9 / 9:16)
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });

  const sandboxIframeRef = useRef<HTMLIFrameElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const boardRef = useRef<CanvasBoard | null>(board);
  boardRef.current = board;

  const activeTokenRef = useRef<string | null>(null);
  const iframeLoadedRef = useRef(false);
  const pendingLiveDataRef = useRef<CanvasLiveGameData | null>(null);
  const lastInjectedFingerprintRef = useRef<string>("");
  const autoExpandedRef = useRef(false);
  const pendingScreenshotRef = useRef<PendingScreenshotRequest | null>(null);

  const webGameNodes = useMemo(
    () => (board?.nodes.filter((node): node is CanvasWebGameNode => node.kind === "webgame") ?? []),
    [board],
  );

  const activeNode = useMemo(() => {
    if (webGameNodes.length === 0) return null;
    if (activeNodeId) {
      const matched = webGameNodes.find(node => node.id === activeNodeId);
      if (matched) return matched;
    }
    return webGameNodes[0];
  }, [activeNodeId, webGameNodes]);

  // Switch back to sandbox when a specific webgame node is explicitly selected from the canvas.
  const prevActiveNodeIdRef = useRef<string | null>(activeNodeId);
  useEffect(() => {
    if (activeNodeId && activeNodeId !== prevActiveNodeIdRef.current) {
      setSourceMode("sandbox");
    }
    prevActiveNodeIdRef.current = activeNodeId;
  }, [activeNodeId]);

  const upstreamFingerprint = useMemo(
    () => computeUpstreamFingerprint(board, activeNode?.id ?? null),
    [board, activeNode?.id],
  );
  const upstreamFingerprintRef = useRef(upstreamFingerprint);
  upstreamFingerprintRef.current = upstreamFingerprint;

  // Observe stage size for 16:9 / 9:16 scaling.
  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const updateSize = () => {
      const rect = element.getBoundingClientRect();
      setStageSize(prev =>
        Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    updateSize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Cancel any in-flight screenshot request on unmount.
  const clearPendingScreenshot = useCallback((error?: string) => {
    const pending = pendingScreenshotRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingScreenshotRef.current = null;
    pending.resolve({ error });
  }, []);

  useEffect(() => () => clearPendingScreenshot("Preview unmounted."), [clearPendingScreenshot]);

  // Compile initial srcDoc ONLY when node.id, node.html, workspace, sourceMode, or reloadNonce changes.
  useEffect(() => {
    if (sourceMode !== "sandbox" || !activeNode || !activeNode.html.trim() || !boardRef.current) {
      activeTokenRef.current = null;
      iframeLoadedRef.current = false;
      pendingLiveDataRef.current = null;
      setCompiled(null);
      setCompiling(false);
      return;
    }

    let cancelled = false;
    const token = createBridgeToken();
    const instanceKey = `${activeNode.id}:${reloadNonce}:${token}`;
    const currentBoard = boardRef.current;
    const fingerprintAtStart = upstreamFingerprintRef.current;

    activeTokenRef.current = token;
    iframeLoadedRef.current = false;
    pendingLiveDataRef.current = null;
    autoExpandedRef.current = false;
    clearPendingScreenshot();
    setConsoleEntries([]);
    setScreenshotDataUrl(null);
    setScreenshotNotice(null);
    setCompiling(true);

    void buildLiveGameDataPayload(currentBoard, activeNode.id, { workspace })
      .then(liveData => {
        if (cancelled) return;
        const srcdoc = compileWebGameSrcdoc(activeNode.html, liveData, token);
        lastInjectedFingerprintRef.current = fingerprintAtStart;
        setCompiled({
          instanceKey,
          nodeId: activeNode.id,
          html: activeNode.html,
          token,
          srcdoc,
        });
        setCompiling(false);
      })
      .catch(() => {
        if (cancelled) return;
        const fallbackData: CanvasLiveGameData = {
          updatedAt: Date.now(),
          tables: {},
          tableList: [],
          assets: {},
        };
        const srcdoc = compileWebGameSrcdoc(activeNode.html, fallbackData, token);
        lastInjectedFingerprintRef.current = fingerprintAtStart;
        setCompiled({
          instanceKey,
          nodeId: activeNode.id,
          html: activeNode.html,
          token,
          srcdoc,
        });
        setCompiling(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sourceMode, activeNode?.id, activeNode?.html, workspace, reloadNonce, clearPendingScreenshot]);

  // Hot-inject live upstream table / image data updates WITHOUT remounting the iframe.
  useEffect(() => {
    if (sourceMode !== "sandbox" || !liveSync || !activeNode || !compiled || !boardRef.current) return;
    if (compiled.nodeId !== activeNode.id || compiled.html !== activeNode.html) return;
    if (upstreamFingerprint === lastInjectedFingerprintRef.current) return;

    let cancelled = false;
    const targetToken = compiled.token;
    const targetFingerprint = upstreamFingerprint;

    void buildLiveGameDataPayload(boardRef.current, activeNode.id, { workspace })
      .then(liveData => {
        if (cancelled || activeTokenRef.current !== targetToken) return;
        lastInjectedFingerprintRef.current = targetFingerprint;
        const win = sandboxIframeRef.current?.contentWindow;
        if (iframeLoadedRef.current && win) {
          win.postMessage(
            {
              channel: WEB_GAME_BRIDGE_CHANNEL,
              token: targetToken,
              type: "canvas:data-update",
              payload: liveData,
            },
            "*",
          );
        } else {
          pendingLiveDataRef.current = liveData;
        }
      })
      .catch(() => {
        // Ignore transient asset read errors during live sync.
      });

    return () => {
      cancelled = true;
    };
  }, [sourceMode, liveSync, activeNode?.id, activeNode?.html, upstreamFingerprint, workspace, compiled]);

  // Listen to bridge messages strictly verified by source window, channel, and per-run token.
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!sandboxIframeRef.current?.contentWindow) return;
      if (event.source !== sandboxIframeRef.current.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object") return;
      if (data.channel !== WEB_GAME_BRIDGE_CHANNEL || data.token !== activeTokenRef.current) return;

      if (data.type === "canvas:console") {
        const rawLevel = data.level;
        const level: WebGameConsoleEntry["level"] =
          rawLevel === "error" || rawLevel === "warn" ? rawLevel : "log";
        const entry: WebGameConsoleEntry = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          level,
          message: typeof data.message === "string" ? data.message : String(data.message ?? ""),
          stack: typeof data.stack === "string" && data.stack.trim() ? data.stack : undefined,
          timestamp: typeof data.timestamp === "number" ? data.timestamp : Date.now(),
        };
        setConsoleEntries(prev =>
          prev.length >= MAX_CONSOLE_ENTRIES ? [...prev.slice(-(MAX_CONSOLE_ENTRIES - 1)), entry] : [...prev, entry],
        );
        if (level === "error" && !autoExpandedRef.current) {
          autoExpandedRef.current = true;
          setConsoleOpen(true);
        }
      } else if (data.type === "canvas:screenshot") {
        const pending = pendingScreenshotRef.current;
        if (!pending || data.requestId !== pending.requestId) return;
        window.clearTimeout(pending.timer);
        pendingScreenshotRef.current = null;
        pending.resolve({
          dataUrl: typeof data.dataUrl === "string" ? data.dataUrl : undefined,
          error: typeof data.error === "string" ? data.error : undefined,
        });
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  const handleSandboxIframeLoad = useCallback(() => {
    iframeLoadedRef.current = true;
    const pendingData = pendingLiveDataRef.current;
    const token = activeTokenRef.current;
    const win = sandboxIframeRef.current?.contentWindow;
    if (pendingData && token && win) {
      pendingLiveDataRef.current = null;
      win.postMessage(
        {
          channel: WEB_GAME_BRIDGE_CHANNEL,
          token,
          type: "canvas:data-update",
          payload: pendingData,
        },
        "*",
      );
    }
  }, []);

  const applyLocalUrl = useCallback((rawUrl: string) => {
    const result = validateLocalPreviewUrl(rawUrl);
    if (!result.ok) {
      setUrlError(result.error);
      return;
    }
    setUrlError(null);
    setUrlInput(result.url);
    setActiveUrl(result.url);
  }, []);

  const handleUrlSubmit = useCallback((event: FormEvent) => {
    event.preventDefault();
    applyLocalUrl(urlInput);
  }, [applyLocalUrl, urlInput]);

  const handleReload = useCallback(() => {
    setReloadNonce(prev => prev + 1);
  }, []);

  const handleCaptureScreenshot = useCallback(async () => {
    setScreenshotNotice(null);
    if (sourceMode !== "sandbox") {
      setScreenshotDataUrl(null);
      setScreenshotNotice(copy.screenshotUrlOnlyNotice);
      return;
    }
    const win = sandboxIframeRef.current?.contentWindow;
    const token = activeTokenRef.current;
    if (!activeNode || !compiled || !win || !token) {
      setScreenshotDataUrl(null);
      setScreenshotNotice(copy.screenshotNoGameNotice);
      return;
    }

    clearPendingScreenshot();
    setCapturingScreenshot(true);
    const requestId = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const result = await new Promise<{ dataUrl?: string; error?: string }>(resolve => {
      const timer = window.setTimeout(() => {
        if (pendingScreenshotRef.current?.requestId === requestId) {
          pendingScreenshotRef.current = null;
          resolve({ error: copy.screenshotTimeout });
        }
      }, SCREENSHOT_TIMEOUT_MS);
      pendingScreenshotRef.current = { requestId, timer, resolve };
      win.postMessage(
        {
          channel: WEB_GAME_BRIDGE_CHANNEL,
          token,
          type: "canvas:capture-screenshot",
          requestId,
        },
        "*",
      );
    });

    setCapturingScreenshot(false);
    if (result.dataUrl) {
      setScreenshotDataUrl(result.dataUrl);
      setScreenshotNotice(null);
    } else {
      setScreenshotDataUrl(null);
      setScreenshotNotice(result.error || copy.screenshotTimeout);
    }
  }, [activeNode, clearPendingScreenshot, compiled, copy, sourceMode]);

  const errorEntries = useMemo(
    () => consoleEntries.filter(entry => entry.level === "error"),
    [consoleEntries],
  );
  const errorCount = errorEntries.length;

  const handleFixInNode = useCallback(() => {
    if (sourceMode !== "sandbox" || !activeNode || errorEntries.length === 0) return;
    const instruction = formatErrorPrompt(language, activeNode.title || "Web Game", errorEntries, true);
    onFixInNode(activeNode.id, instruction);
  }, [activeNode, errorEntries, language, onFixInNode, sourceMode]);

  const handleFixInChat = useCallback(() => {
    if (errorEntries.length === 0) return;
    const targetTitle = sourceMode === "sandbox"
      ? (activeNode?.title || "Web Game")
      : (activeUrl || "Localhost Preview");
    const prompt = formatErrorPrompt(language, targetTitle, errorEntries, false);
    onSendToChat({
      title: targetTitle,
      prompt,
      nodeId: sourceMode === "sandbox" ? activeNode?.id : undefined,
    });
  }, [activeNode, activeUrl, errorEntries, language, onSendToChat, sourceMode]);

  const handleSendScreenshotToChat = useCallback(() => {
    if (!screenshotDataUrl) return;
    const title = activeNode?.title || "Web Game";
    const prompt = language === "en"
      ? `Here is a screenshot from the Local Game Preview for “${title}”. Please inspect the visuals and help improve or debug it.`
      : `这是《${title}》本地试玩窗口的实时截图，请结合画面协助优化或排查问题。`;
    onSendToChat({
      title,
      prompt,
      screenshotDataUrl,
      nodeId: activeNode?.id,
    });
    setScreenshotDataUrl(null);
  }, [activeNode, language, onSendToChat, screenshotDataUrl]);

  const fixedFrameLayout = useMemo(() => {
    if (viewport === "responsive") return null;
    const preset = VIEWPORT_DIMENSIONS[viewport];
    const availW = Math.max(120, stageSize.width - 24);
    const availH = Math.max(120, stageSize.height - 24);
    const scale = Math.max(0.2, Math.min(1, availW / preset.width, availH / preset.height));
    return {
      width: preset.width,
      height: preset.height,
      scale,
      scaledWidth: Math.round(preset.width * scale),
      scaledHeight: Math.round(preset.height * scale),
    };
  }, [stageSize.height, stageSize.width, viewport]);

  const renderPreviewFrame = (iframeNode: React.ReactNode) => {
    if (!fixedFrameLayout) {
      return <div className="preview-frame-responsive">{iframeNode}</div>;
    }
    return (
      <div
        className="preview-frame-scaled-outer"
        style={{ width: fixedFrameLayout.scaledWidth, height: fixedFrameLayout.scaledHeight }}
      >
        <div
          className="preview-frame-scaled-inner"
          style={{
            width: fixedFrameLayout.width,
            height: fixedFrameLayout.height,
            transform: `scale(${fixedFrameLayout.scale})`,
          }}
        >
          {iframeNode}
        </div>
      </div>
    );
  };

  return (
    <section
      className="local-game-preview-pane"
      data-testid="local-game-preview-pane"
      aria-label={language === "en" ? "Local Game Preview" : "本地游戏试玩"}
    >
      <header className="preview-header">
        <div className="preview-source-tabs" role="tablist" aria-label={copy.sourceTabsLabel}>
          <button
            type="button"
            role="tab"
            className="preview-tab-btn"
            data-testid="preview-source-sandbox"
            aria-selected={sourceMode === "sandbox"}
            onClick={() => setSourceMode("sandbox")}
          >
            {copy.sandboxTab}
          </button>
          <button
            type="button"
            role="tab"
            className="preview-tab-btn"
            data-testid="preview-source-url"
            aria-selected={sourceMode === "url"}
            onClick={() => setSourceMode("url")}
          >
            {copy.urlTab}
          </button>
        </div>

        <div className="preview-header-controls">
          <div className="preview-viewport-group" role="group" aria-label={copy.viewportLabel}>
            <button
              type="button"
              className="preview-ctrl-btn"
              data-testid="preview-viewport-responsive"
              aria-pressed={viewport === "responsive"}
              onClick={() => setViewport("responsive")}
            >
              {copy.viewportAuto}
            </button>
            <button
              type="button"
              className="preview-ctrl-btn"
              data-testid="preview-viewport-desktop"
              aria-pressed={viewport === "desktop"}
              onClick={() => setViewport("desktop")}
            >
              {copy.viewportDesktop}
            </button>
            <button
              type="button"
              className="preview-ctrl-btn"
              data-testid="preview-viewport-mobile"
              aria-pressed={viewport === "mobile"}
              onClick={() => setViewport("mobile")}
            >
              {copy.viewportMobile}
            </button>
          </div>

          <button
            type="button"
            className="preview-ctrl-btn"
            data-testid="preview-capture-screenshot"
            disabled={capturingScreenshot}
            title={copy.screenshot}
            onClick={() => void handleCaptureScreenshot()}
          >
            <IconImageIcon className="preview-glyph" aria-hidden="true" />
            <span>{capturingScreenshot ? copy.screenshotCapturing : copy.screenshot}</span>
          </button>

          <button
            type="button"
            className="preview-icon-btn"
            data-testid="preview-reload"
            aria-label={copy.reload}
            title={copy.reload}
            onClick={handleReload}
          >
            <IconRefresh className="preview-glyph" aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="preview-subbar">
        {sourceMode === "sandbox" ? (
          <div className="preview-sandbox-bar">
            <select
              className="preview-node-select"
              data-testid="preview-node-select"
              aria-label={copy.nodeSelectLabel}
              value={activeNode?.id ?? ""}
              disabled={webGameNodes.length === 0}
              onChange={event => onSelectNodeId(event.target.value || null)}
            >
              {webGameNodes.length === 0 ? (
                <option value="">{copy.noGameNodes}</option>
              ) : (
                webGameNodes.map(node => (
                  <option key={node.id} value={node.id}>
                    {node.title || "Web Game"}
                  </option>
                ))
              )}
            </select>
            <button
              type="button"
              className="preview-ctrl-btn preview-live-sync-btn"
              data-testid="preview-live-sync"
              aria-pressed={liveSync}
              title={copy.liveSyncTitle}
              onClick={() => setLiveSync(prev => !prev)}
            >
              <IconZap className="preview-glyph" aria-hidden="true" />
              <span>{copy.liveSync}</span>
            </button>
          </div>
        ) : (
          <div className="preview-url-bar-wrap">
            <form className="preview-url-form" onSubmit={handleUrlSubmit}>
              <input
                type="text"
                className="preview-url-input"
                data-testid="preview-url-input"
                value={urlInput}
                placeholder={copy.urlPlaceholder}
                aria-label={copy.urlPlaceholder}
                onChange={event => {
                  setUrlInput(event.target.value);
                  if (urlError) setUrlError(null);
                }}
              />
              <button
                type="submit"
                className="preview-ctrl-btn preview-ctrl-primary"
                data-testid="preview-url-go"
              >
                {copy.urlGo}
              </button>
              <button
                type="button"
                className="preview-icon-btn"
                aria-label={copy.openExternal}
                title={copy.openExternal}
                disabled={!activeUrl}
                onClick={() => activeUrl && openLocalUrlExternally(activeUrl)}
              >
                <IconExternalLink className="preview-glyph" aria-hidden="true" />
              </button>
            </form>

            {suggestedLocalUrls.length > 0 && (
              <div className="preview-url-chips" aria-label={copy.detectedServers}>
                {suggestedLocalUrls.map(url => (
                  <button
                    key={url}
                    type="button"
                    className="preview-url-chip"
                    data-active={activeUrl === url}
                    onClick={() => applyLocalUrl(url)}
                  >
                    <IconGlobe className="preview-glyph" aria-hidden="true" />
                    <span>{url}</span>
                  </button>
                ))}
              </div>
            )}

            {urlError && (
              <div role="alert" className="preview-url-error">
                {urlError}
              </div>
            )}
          </div>
        )}
      </div>

      {(screenshotDataUrl || screenshotNotice) && (
        <div className="preview-screenshot-banner" role="status">
          {screenshotDataUrl ? (
            <>
              <img
                src={screenshotDataUrl}
                alt={copy.screenshotCaptured}
                className="preview-screenshot-thumb"
              />
              <span className="preview-screenshot-label">{copy.screenshotCaptured}</span>
              <button
                type="button"
                className="preview-ctrl-btn preview-ctrl-primary"
                onClick={handleSendScreenshotToChat}
              >
                {copy.sendScreenshotToChat}
              </button>
            </>
          ) : (
            <span className="preview-screenshot-notice">{screenshotNotice}</span>
          )}
          <button
            type="button"
            className="preview-icon-btn"
            aria-label={copy.dismiss}
            onClick={() => {
              setScreenshotDataUrl(null);
              setScreenshotNotice(null);
            }}
          >
            <IconClose className="preview-glyph" aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="preview-stage" ref={stageRef} data-viewport={viewport}>
        {sourceMode === "sandbox" ? (
          !activeNode ? (
            <div className="preview-empty">
              <p className="preview-empty-title">{copy.noGameNodes}</p>
              <p className="preview-empty-hint">{copy.noGameNodesHint}</p>
            </div>
          ) : !activeNode.html.trim() ? (
            <div className="preview-empty">
              <p className="preview-empty-title">{copy.emptyGameHtml}</p>
            </div>
          ) : compiling && !compiled ? (
            <div className="preview-empty" role="status">
              <p className="preview-empty-hint">{copy.compiling}</p>
            </div>
          ) : compiled ? (
            renderPreviewFrame(
              <iframe
                key={compiled.instanceKey}
                ref={sandboxIframeRef}
                className="preview-iframe"
                data-testid="preview-sandbox-iframe"
                title={activeNode.title || copy.iframeTitle}
                sandbox="allow-scripts allow-pointer-lock allow-modals"
                srcDoc={compiled.srcdoc}
                onLoad={handleSandboxIframeLoad}
              />,
            )
          ) : null
        ) : activeUrl ? (
          renderPreviewFrame(
            <iframe
              key={`${activeUrl}:${reloadNonce}`}
              className="preview-iframe"
              data-testid="preview-url-iframe"
              title={copy.urlIframeTitle}
              src={activeUrl}
            />,
          )
        ) : (
          <div className="preview-empty">
            <p className="preview-empty-title">{copy.urlEmptyTitle}</p>
            <p className="preview-empty-hint">{copy.urlEmptyHint}</p>
          </div>
        )}
      </div>

      <footer className="preview-console-drawer" data-open={consoleOpen}>
        <div className="preview-console-header">
          <button
            type="button"
            className="preview-console-toggle"
            data-testid="preview-console-toggle"
            aria-expanded={consoleOpen}
            onClick={() => setConsoleOpen(open => !open)}
          >
            <IconTerminal className="preview-glyph" aria-hidden="true" />
            <span>{copy.console}</span>
            <span
              className="preview-error-badge"
              data-testid="preview-error-count"
              data-has-errors={errorCount > 0}
            >
              {errorCount}
            </span>
          </button>
        </div>

        {consoleOpen && (
          <div className="preview-console-panel" data-testid="preview-console-panel">
            <div className="preview-console-actions">
              <button
                type="button"
                className="preview-ctrl-btn"
                data-testid="preview-fix-node"
                disabled={errorCount === 0 || sourceMode !== "sandbox" || !activeNode}
                onClick={handleFixInNode}
              >
                {copy.fixInNode}
              </button>
              <button
                type="button"
                className="preview-ctrl-btn"
                data-testid="preview-fix-chat"
                disabled={errorCount === 0}
                onClick={handleFixInChat}
              >
                {copy.fixInChat}
              </button>
              <button
                type="button"
                className="preview-icon-btn"
                aria-label={copy.clearConsole}
                title={copy.clearConsole}
                disabled={consoleEntries.length === 0}
                onClick={() => setConsoleEntries([])}
              >
                <IconTrash className="preview-glyph" aria-hidden="true" />
              </button>
            </div>
            {consoleEntries.length === 0 ? (
              <p className="preview-console-empty">{copy.consoleEmpty}</p>
            ) : (
              <ul className="preview-console-list">
                {consoleEntries.map(entry => (
                  <li key={entry.id} className="preview-console-item" data-level={entry.level}>
                    <span className="preview-console-level">{entry.level}</span>
                    <span className="preview-console-time">{formatEntryTime(entry.timestamp)}</span>
                    <div className="preview-console-body">
                      <div className="preview-console-msg">{entry.message}</div>
                      {entry.stack && <pre className="preview-console-stack">{entry.stack}</pre>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </footer>
    </section>
  );
}
