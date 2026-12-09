import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { XYPosition } from "@xyflow/react";
import type { CanvasNode } from "../../lib/canvasBoard";
import {
  IconChat, IconCode, IconExternalLink, IconFile, IconFileJson, IconFileTable, IconFileText,
  IconFolderPlus, IconGlobe, IconImageIcon, IconPlus, IconRefresh, IconSave,
  IconTrash, IconZap,
} from "../Icons";

export type CanvasContextMenuTarget =
  | { type: "pane"; flowPosition: XYPosition }
  | { type: "node"; node: CanvasNode; flowPosition: XYPosition };

export type CanvasContextMenuAction =
  | { type: "new-table"; flowPosition: XYPosition }
  | { type: "new-note"; flowPosition: XYPosition }
  | { type: "new-webgame"; flowPosition: XYPosition }
  | { type: "add-web"; flowPosition: XYPosition }
  | { type: "import-asset"; flowPosition: XYPosition }
  | { type: "add-file"; flowPosition: XYPosition }
  | { type: "run-node"; nodeId: string }
  | { type: "run-cascade"; nodeId: string }
  | { type: "send-to-chat"; nodeId: string }
  | { type: "play-webgame"; nodeId: string }
  | { type: "edit-webgame-code"; nodeId: string }
  | { type: "export-webgame-html"; nodeId: string }
  | { type: "export-webgame-workspace"; nodeId: string }
  | { type: "bind-table"; nodeId: string }
  | { type: "sync-table"; nodeId: string }
  | { type: "reload-table"; nodeId: string }
  | { type: "export-table-json"; nodeId: string }
  | { type: "export-table-csv"; nodeId: string }
  | { type: "promote-asset"; nodeId: string }
  | { type: "refresh-web"; nodeId: string }
  | { type: "open-web"; nodeId: string }
  | { type: "duplicate-node"; nodeId: string }
  | { type: "delete-node"; nodeId: string };

interface CanvasContextMenuProps {
  x: number;
  y: number;
  target: CanvasContextMenuTarget;
  language: "zh" | "en";
  canImportFiles: boolean;
  hasDownstream: boolean;
  onClose: () => void;
  onAction: (action: CanvasContextMenuAction) => void;
}

const MENU_COPY = {
  zh: {
    menuLabel: "画布操作菜单",
    newTable: "新建表格",
    newNote: "新建笔记",
    newWebGame: "新建网页游戏",
    addWeb: "添加网页链接",
    importAsset: "导入外部素材",
    addFile: "添加项目文件",
    runNode: "运行此节点 AI",
    runCascade: "沿连线级联运行下游",
    sendToChat: "发送到主对话",
    playWebGame: "在试玩窗打开",
    editWebGameCode: "查看/编辑源码",
    exportWebGameHtml: "导出 HTML",
    exportWebGameWorkspace: "导出到项目",
    bindTable: "绑定项目文件",
    syncTable: "同步到文件",
    reloadTable: "从文件重新加载",
    exportJson: "导出 JSON",
    exportCsv: "导出 CSV",
    promoteAsset: "转存到项目目录",
    refreshWeb: "刷新网页内容",
    openWeb: "在浏览器打开",
    duplicate: "复制节点",
    delete: "删除节点",
  },
  en: {
    menuLabel: "Canvas context menu",
    newTable: "New table",
    newNote: "New note",
    newWebGame: "New web game",
    addWeb: "Add web link",
    importAsset: "Import external asset",
    addFile: "Add project file",
    runNode: "Run AI on node",
    runCascade: "Run downstream cascade",
    sendToChat: "Send to Chat",
    playWebGame: "Play in Preview",
    editWebGameCode: "View / Edit HTML",
    exportWebGameHtml: "Export HTML",
    exportWebGameWorkspace: "Export to project",
    bindTable: "Bind workspace file",
    syncTable: "Sync to file",
    reloadTable: "Reload from file",
    exportJson: "Export JSON",
    exportCsv: "Export CSV",
    promoteAsset: "Save to project",
    refreshWeb: "Refresh page",
    openWeb: "Open in browser",
    duplicate: "Duplicate",
    delete: "Delete",
  },
};

function GamepadMenuIcon() {
  return (
    <svg className="canvas-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="6" y1="12" x2="10" y2="12" />
      <line x1="8" y1="10" x2="8" y2="14" />
      <line x1="15" y1="13" x2="15.01" y2="13" />
      <line x1="18" y1="11" x2="18.01" y2="11" />
      <rect x="2" y="6" width="20" height="12" rx="4" />
    </svg>
  );
}

function PlayMenuIcon() {
  return (
    <svg className="canvas-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="6 4 20 12 6 20 6 4" />
    </svg>
  );
}

export default function CanvasContextMenu({
  x,
  y,
  target,
  language,
  canImportFiles,
  hasDownstream,
  onClose,
  onAction,
}: CanvasContextMenuProps) {
  const copy = MENU_COPY[language];
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin));
    const top = Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin));
    setPos({ left, top });
  }, [x, y, target]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [onClose]);

  const fire = (action: CanvasContextMenuAction) => {
    onClose();
    onAction(action);
  };

  return (
    <div
      ref={menuRef}
      className="canvas-context-menu"
      data-testid="canvas-context-menu"
      role="menu"
      aria-label={copy.menuLabel}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={event => event.preventDefault()}
    >
      {target.type === "pane" ? (
        <>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "new-table", flowPosition: target.flowPosition })}>
            <IconFileTable className="canvas-glyph" aria-hidden="true" />
            <span>{copy.newTable}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "new-note", flowPosition: target.flowPosition })}>
            <IconFileText className="canvas-glyph" aria-hidden="true" />
            <span>{copy.newNote}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "new-webgame", flowPosition: target.flowPosition })}>
            <GamepadMenuIcon />
            <span>{copy.newWebGame}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "add-web", flowPosition: target.flowPosition })}>
            <IconGlobe className="canvas-glyph" aria-hidden="true" />
            <span>{copy.addWeb}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "import-asset", flowPosition: target.flowPosition })}>
            <IconImageIcon className="canvas-glyph" aria-hidden="true" />
            <span>{copy.importAsset}</span>
          </button>
          {canImportFiles && (
            <>
              <div className="canvas-context-divider" role="separator" />
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "add-file", flowPosition: target.flowPosition })}>
                <IconFolderPlus className="canvas-glyph" aria-hidden="true" />
                <span>{copy.addFile}</span>
              </button>
            </>
          )}
        </>
      ) : (
        <>
          {(target.node.kind === "table" || target.node.kind === "note" || target.node.kind === "webgame") && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => fire({ type: "run-node", nodeId: target.node.id })}>
              <IconZap className="canvas-glyph" aria-hidden="true" />
              <span>{copy.runNode}</span>
            </button>
          )}
          {hasDownstream && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => fire({ type: "run-cascade", nodeId: target.node.id })}>
              <IconZap className="canvas-glyph" aria-hidden="true" />
              <span>{copy.runCascade}</span>
            </button>
          )}
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "send-to-chat", nodeId: target.node.id })}>
            <IconChat className="canvas-glyph" aria-hidden="true" />
            <span>{copy.sendToChat}</span>
          </button>

          {target.node.kind === "table" && (
            <>
              <div className="canvas-context-divider" role="separator" />
              {canImportFiles && (
                <>
                  <button type="button" role="menuitem" className="canvas-context-item"
                    onClick={() => fire({ type: "bind-table", nodeId: target.node.id })}>
                    <IconFile className="canvas-glyph" aria-hidden="true" />
                    <span>{copy.bindTable}</span>
                  </button>
                  {target.node.binding && (
                    <>
                      <button type="button" role="menuitem" className="canvas-context-item"
                        onClick={() => fire({ type: "sync-table", nodeId: target.node.id })}>
                        <IconSave className="canvas-glyph" aria-hidden="true" />
                        <span>{copy.syncTable}</span>
                      </button>
                      <button type="button" role="menuitem" className="canvas-context-item"
                        onClick={() => fire({ type: "reload-table", nodeId: target.node.id })}>
                        <IconRefresh className="canvas-glyph" aria-hidden="true" />
                        <span>{copy.reloadTable}</span>
                      </button>
                    </>
                  )}
                </>
              )}
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "export-table-json", nodeId: target.node.id })}>
                <IconFileJson className="canvas-glyph" aria-hidden="true" />
                <span>{copy.exportJson}</span>
              </button>
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "export-table-csv", nodeId: target.node.id })}>
                <IconFileTable className="canvas-glyph" aria-hidden="true" />
                <span>{copy.exportCsv}</span>
              </button>
            </>
          )}

          {target.node.kind === "asset" && canImportFiles && (
            <>
              <div className="canvas-context-divider" role="separator" />
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "promote-asset", nodeId: target.node.id })}>
                <IconFolderPlus className="canvas-glyph" aria-hidden="true" />
                <span>{copy.promoteAsset}</span>
              </button>
            </>
          )}

          {target.node.kind === "web" && (
            <>
              <div className="canvas-context-divider" role="separator" />
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "refresh-web", nodeId: target.node.id })}>
                <IconRefresh className="canvas-glyph" aria-hidden="true" />
                <span>{copy.refreshWeb}</span>
              </button>
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "open-web", nodeId: target.node.id })}>
                <IconExternalLink className="canvas-glyph" aria-hidden="true" />
                <span>{copy.openWeb}</span>
              </button>
            </>
          )}

          {target.node.kind === "webgame" && (
            <>
              <div className="canvas-context-divider" role="separator" />
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "play-webgame", nodeId: target.node.id })}>
                <PlayMenuIcon />
                <span>{copy.playWebGame}</span>
              </button>
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "edit-webgame-code", nodeId: target.node.id })}>
                <IconCode className="canvas-glyph" aria-hidden="true" />
                <span>{copy.editWebGameCode}</span>
              </button>
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "export-webgame-html", nodeId: target.node.id })}>
                <IconSave className="canvas-glyph" aria-hidden="true" />
                <span>{copy.exportWebGameHtml}</span>
              </button>
              {canImportFiles && (
                <button type="button" role="menuitem" className="canvas-context-item"
                  onClick={() => fire({ type: "export-webgame-workspace", nodeId: target.node.id })}>
                  <IconFolderPlus className="canvas-glyph" aria-hidden="true" />
                  <span>{copy.exportWebGameWorkspace}</span>
                </button>
              )}
            </>
          )}

          <div className="canvas-context-divider" role="separator" />
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "duplicate-node", nodeId: target.node.id })}>
            <IconPlus className="canvas-glyph" aria-hidden="true" />
            <span>{copy.duplicate}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item canvas-context-item-danger"
            onClick={() => fire({ type: "delete-node", nodeId: target.node.id })}>
            <IconTrash className="canvas-glyph" aria-hidden="true" />
            <span>{copy.delete}</span>
          </button>
        </>
      )}
    </div>
  );
}
