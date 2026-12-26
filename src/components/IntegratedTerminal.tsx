import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { getPtyStatus, onPtyData, readPtyBuffer, resizePty, spawnPty, writePty } from "../lib/ipc";
import type { DerivedTerminalTheme } from "../lib/themePresets";

const TERMINAL_FONT_FAMILY = [
  "'JetBrains Mono'",
  "'Fira Code'",
  "'SF Mono'",
  "Menlo",
  "Monaco",
  "Consolas",
  "'Liberation Mono'",
  "'Noto Sans Mono CJK SC'",
  "'Noto Sans CJK SC'",
  "'PingFang SC'",
  "'Microsoft YaHei UI'",
  "'Microsoft YaHei'",
  "'WenQuanYi Micro Hei'",
  "monospace",
].join(", ");

/** Integrated Terminal sub-component with xterm.js */
export default function IntegratedTerminal({
  terminalTheme,
  workspace,
  sessionKey,
}: {
  terminalTheme: DerivedTerminalTheme;
  workspace: string;
  sessionKey?: string;
}) {
  const termRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const terminalThemeRef = useRef(terminalTheme);
  terminalThemeRef.current = terminalTheme;

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.theme = terminalTheme;
    }
  }, [terminalTheme]);

  useEffect(() => {
    if (!termRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "block",
      fontSize: 13,
      fontFamily: TERMINAL_FONT_FAMILY,
      lineHeight: 1.25,
      letterSpacing: 0,
      scrollback: 5000,
      theme: terminalThemeRef.current,
      allowProposedApi: true,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(termRef.current);
    fitAddon.fit();

    xtermRef.current = term;

    let disposed = false;
    let unlisten: (() => void) | null = null;
    let ptyKnownRunning = false;
    let connecting: Promise<void> | null = null;
    let lastSize: { cols: number; rows: number } | undefined;
    let resizePending = false;
    const sendLatestSize = async () => {
      if (resizePending || disposed || !ptyKnownRunning) return;
      resizePending = true;
      try {
        while (!disposed && ptyKnownRunning) {
          const cols = Math.max(term.cols, 20);
          const rows = Math.max(term.rows, 5);
          if (lastSize?.cols === cols && lastSize.rows === rows) break;
          await resizePty(cols, rows, sessionKey);
          lastSize = { cols, rows };
        }
      } catch {
        // A later resize or reconnect may retry the latest dimensions.
        lastSize = undefined;
      } finally {
        resizePending = false;
      }
    };
    let statusCheckedAt = 0;
    let hasRenderedInitialBuffer = false;

    const writeSystemLine = (message: string, color = "90") => {
      term.writeln(`\x1b[${color}m# ${message}\x1b[0m`);
    };

    const terminalHasFocus = () => {
      const container = termRef.current;
      const active = document.activeElement;
      return !!container && !!active && container.contains(active);
    };

    const focusTerminalSoon = (force = false) => {
      if (disposed) return;
      if (!force && !terminalHasFocus()) return;
      requestAnimationFrame(() => {
        if (!disposed) term.focus();
      });
    };

    const subscribePtyData = async () => {
      if (unlisten) return;
      unlisten = await onPtyData((chunk) => {
        if (disposed) return;
        const shouldRefocus = terminalHasFocus();
        term.write(chunk);
        if (shouldRefocus) focusTerminalSoon();
      }, sessionKey);
    };

    const ensurePtyReady = (forceStatusCheck = false): Promise<void> => {
      if (connecting) return connecting;

      const checkedRecently = Date.now() - statusCheckedAt < 1_000;
      if (ptyKnownRunning && checkedRecently && !forceStatusCheck) {
        return Promise.resolve();
      }

      connecting = (async () => {
        let shouldSpawn = false;
        let shouldReplayBuffer = !hasRenderedInitialBuffer;

        try {
          const status = await getPtyStatus(sessionKey);
          statusCheckedAt = Date.now();
          shouldSpawn = !status.active || !status.running;
        } catch {
          shouldSpawn = true;
        }

        if (disposed) return;
        if (shouldSpawn) {
          lastSize = undefined;
          await spawnPty(Math.max(term.cols, 120), Math.max(term.rows, 32), sessionKey, workspace);
          ptyKnownRunning = true;
          statusCheckedAt = Date.now();
          shouldReplayBuffer = true;
        } else {
          ptyKnownRunning = true;
        }

        if (disposed) return;

        await subscribePtyData();

        if (disposed) {
          unlisten?.();
          unlisten = null;
          return;
        }

        if (shouldReplayBuffer) {
          const existingBuffer = await readPtyBuffer(undefined, sessionKey).catch(() => "");
          if (disposed) return;
          if (existingBuffer) {
            term.write(existingBuffer);
          } else {
            writeSystemLine("PTY connected");
          }
          hasRenderedInitialBuffer = true;
        }

        await sendLatestSize();
      })().catch((error) => {
        ptyKnownRunning = false;
        statusCheckedAt = 0;
        if (!disposed) {
          const message = error instanceof Error ? error.message : String(error);
          writeSystemLine(`PTY error: ${message}`, "31");
        }
        throw error;
      }).finally(() => {
        connecting = null;
      });

      return connecting;
    };

    const writeInputToPty = async (data: string) => {
      await ensurePtyReady();
      if (disposed) return;
      try {
        await writePty(data, sessionKey, undefined, undefined, true);
      } catch {
        ptyKnownRunning = false;
        statusCheckedAt = 0;
        if (disposed) return;
        await ensurePtyReady(true);
        if (disposed) return;
        await writePty(data, sessionKey, undefined, undefined, true);
      }
    };

    let frame: number | undefined;
    const syncTerminalSize = () => {
      frame = undefined;
      if (disposed) return;
      try {
        fitAddon.fit();
      } catch {
        // ignore transient fit errors while the panel is resizing/unmounting
      }

      void ensurePtyReady()
        .then(sendLatestSize)
        .catch(() => {});
    };

    void ensurePtyReady().catch(() => {});
    focusTerminalSoon(true);

    const disposable = term.onData((data) => {
      void writeInputToPty(data).catch((error) => {
          if (disposed) return;
          const message = error instanceof Error ? error.message : String(error);
          writeSystemLine(`write failed: ${message}`, "31");
        });
    });

    const resizeObserver = new ResizeObserver(() => {
      if (frame === undefined) frame = requestAnimationFrame(syncTerminalSize);
    });
    resizeObserver.observe(termRef.current);

    return () => {
      disposed = true;
      disposable.dispose();
      resizeObserver.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      unlisten?.();
      term.dispose();
      xtermRef.current = null;
    };
  }, [sessionKey, workspace]);

  const focusTerminal = () => {
    xtermRef.current?.focus();
  };

  const focusTerminalWhenSafe = () => {
    const container = termRef.current;
    const active = document.activeElement;
    if (!active || active === document.body || (container && container.contains(active))) {
      xtermRef.current?.focus();
    }
  };

  return (
    <div
      ref={termRef}
      data-testid="integrated-terminal"
      tabIndex={0}
      className="h-full w-full outline-none"
      onFocus={focusTerminal}
      onPointerDown={focusTerminal}
      onPointerEnter={focusTerminalWhenSafe}
    />
  );
}
