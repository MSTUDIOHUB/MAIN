import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { XYPosition } from "@xyflow/react";
import type { CanvasNode } from "../../lib/canvasBoard";
import { IconBrush } from "./art/ArtIcons";
import { isArtInput } from "../../lib/canvasArtwork";
import { isModelImage } from "../../lib/canvasModelNodes";
import { isImpactPath } from "../../lib/canvasImpact";
import {
  IconCalculate, IconCube, IconStructure, IconRelations, IconChat, IconExternalLink, IconFile, IconFileJson, IconFileTable, IconFileText,
  IconFolderPlus, IconGlobe, IconImageIcon, IconPlus, IconRefresh, IconSave, IconSettings,
  IconTool, IconTrash, IconZap,
} from "../Icons";

export type CanvasContextMenuTarget =
  | { type: "pane"; flowPosition: XYPosition }
  | { type: "node"; node: CanvasNode; flowPosition: XYPosition };

export type CanvasContextMenuAction =
  | { type: "compute"; flowPosition: XYPosition }
  | { type: "art"; nodeId?: string; flowPosition: XYPosition }
  | { type: "model3d"; flowPosition: XYPosition }
  | { type: "model-image"; nodeId: string }
  | { type: "structure"; path: string; domain?: "csharp" | "gdscript" | "markdown" | "typescript" }
  | { type: "impact"; path: string }
  | { type: "new-table"; flowPosition: XYPosition }
  | { type: "new-note"; flowPosition: XYPosition }
  | { type: "new-tool"; flowPosition: XYPosition }
  | { type: "add-web"; flowPosition: XYPosition }
  | { type: "import-asset"; flowPosition: XYPosition }
  | { type: "add-file"; flowPosition: XYPosition }
  | { type: "run-node"; nodeId: string }
  | { type: "run-cascade"; nodeId: string }
  | { type: "run-cascade-stale"; nodeId: string }
  | { type: "add-visual-edge"; nodeId: string }
  | { type: "send-to-chat"; nodeId: string }
  | { type: "bind-note"; nodeId: string }
  | { type: "sync-note"; nodeId: string }
  | { type: "reload-note"; nodeId: string }
  | { type: "bind-table"; nodeId: string }
  | { type: "sync-table"; nodeId: string }
  | { type: "reload-table"; nodeId: string }
  | { type: "export-table-json"; nodeId: string }
  | { type: "export-table-csv"; nodeId: string }
  | { type: "promote-asset"; nodeId: string }
  | { type: "refresh-web"; nodeId: string }
  | { type: "open-web"; nodeId: string }
  | { type: "open-mcp-settings" }
  | { type: "duplicate-node"; nodeId: string }
  | { type: "delete-node"; nodeId: string };

interface CanvasContextMenuProps {
  x: number;
  y: number;
  target: CanvasContextMenuTarget;
  language: "zh" | "en";
  canImportFiles: boolean;
  hasDownstream: boolean;
  staleDownstreamCount?: number;
  onClose: () => void;
  onAction: (action: CanvasContextMenuAction) => void;
}

const MENU_COPY = {
  zh: {
    menuLabel: "画布操作菜单",
    newTable: "新建表格",
    newNote: "新建笔记",
    newTool: "新建外部工具",
    addWeb: "添加网页链接",
    importAsset: "导入外部素材",
    addFile: "添加项目文件",
    runNode: "运行此节点 AI",
    runTool: "运行工具",
    runCascade: "沿连线级联运行下游",
    runCascadeStale: "仅重跑过期下游",
    addVisualEdge: "添加说明连线…",
    bindNote: "绑定项目 .md 文件",
    syncNote: "同步到 .md 文件",
    reloadNote: "从 .md 重新加载",
    openMcpSettings: "MCP 工具设置",
    sendToChat: "发送到主对话",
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
    newTool: "New external tool",
    addWeb: "Add web link",
    importAsset: "Import external asset",
    addFile: "Add project file",
    runNode: "Run AI on node",
    runTool: "Run tool",
    runCascade: "Run downstream cascade",
    runCascadeStale: "Rerun stale downstream",
    addVisualEdge: "Add illustrative link…",
    bindNote: "Bind project .md file",
    syncNote: "Sync to .md file",
    reloadNote: "Reload from .md",
    openMcpSettings: "MCP settings",
    sendToChat: "Send to Chat",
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

export default function CanvasContextMenu({
  x,
  y,
  target,
  language,
  canImportFiles,
  hasDownstream,
  staleDownstreamCount = 0,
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
            onClick={() => fire({ type: "compute", flowPosition: target.flowPosition })}>
            <IconCalculate className="canvas-glyph" aria-hidden="true" />
            <span>{language === "zh" ? "计算与交互" : "Interactive nodes"}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "art", flowPosition: target.flowPosition })}>
            <IconBrush className="canvas-glyph" aria-hidden="true" />
            <span>{language === "zh" ? "2D 绘图" : "2D studio"}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "model3d", flowPosition: target.flowPosition })}>
            <IconCube className="canvas-glyph" aria-hidden="true" />
            <span>{language === "zh" ? "3D 建模" : "3D modeling"}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "new-tool", flowPosition: target.flowPosition })}>
            <IconTool className="canvas-glyph" aria-hidden="true" />
            <span>{copy.newTool}</span>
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
          {isModelImage(target.node) && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => fire({ type: "model-image", nodeId: target.node.id })}>
              <IconCube className="canvas-glyph" aria-hidden="true" />
              <span>{language === "zh" ? "图片转 3D" : "Image to 3D"}</span>
            </button>
          )}
          {target.node.kind === "file" && /\.(cs|asmdef)$/.test(target.node.path) && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => { if (target.node.kind === "file") fire({ type: "structure", path: target.node.path }); }}>
              <IconStructure className="canvas-glyph" aria-hidden="true" />
              <span>{language === "zh" ? "查看代码结构" : "Explore code structure"}</span>
            </button>
          )}
          {target.node.kind === "file" && /\.(?:gd|tscn)$/i.test(target.node.path) && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => { if (target.node.kind === "file") fire({ type: "structure", path: target.node.path, domain: "gdscript" }); }}>
              <IconStructure className="canvas-glyph" aria-hidden="true" />
              <span>{language === "zh" ? "查看 GDScript 图谱" : "Explore GDScript map"}</span>
            </button>
          )}
          {target.node.kind === "file" && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(target.node.path) && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => { if (target.node.kind === "file") fire({ type: "structure", path: target.node.path, domain: "typescript" }); }}>
              <IconStructure className="canvas-glyph" aria-hidden="true" />
              <span>{language === "zh" ? "查看 TS/JS 图谱" : "Explore TS/JS map"}</span>
            </button>
          )}
          {target.node.kind === "file" && /\.(?:md|markdown)$/i.test(target.node.path) && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => { if (target.node.kind === "file") fire({ type: "structure", path: target.node.path, domain: "markdown" }); }}>
              <IconStructure className="canvas-glyph" aria-hidden="true" />
              <span>{language === "zh" ? "查看文档图谱" : "Explore doc map"}</span>
            </button>
          )}
          {target.node.kind === "file" && isImpactPath(target.node.path) && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => { if (target.node.kind === "file") fire({ type: "impact", path: target.node.path }); }}>
              <IconRelations className="canvas-glyph" aria-hidden="true" />
              <span>{language === "zh" ? "分析依赖" : "Analyze dependencies"}</span>
            </button>
          )}
          {(target.node.kind === "table" || target.node.kind === "note" || target.node.kind === "tool") && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => fire({ type: "run-node", nodeId: target.node.id })}>
              <IconZap className="canvas-glyph" aria-hidden="true" />
              <span>{target.node.kind === "tool" ? copy.runTool : copy.runNode}</span>
            </button>
          )}
          {hasDownstream && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => fire({ type: "run-cascade", nodeId: target.node.id })}>
              <IconZap className="canvas-glyph" aria-hidden="true" />
              <span>{copy.runCascade}</span>
            </button>
          )}
          {staleDownstreamCount > 0 && (
            <button type="button" role="menuitem" className="canvas-context-item"
              onClick={() => fire({ type: "run-cascade-stale", nodeId: target.node.id })}>
              <IconRefresh className="canvas-glyph" aria-hidden="true" />
              <span>{copy.runCascadeStale} ({staleDownstreamCount})</span>
            </button>
          )}
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "add-visual-edge", nodeId: target.node.id })}>
            <IconRelations className="canvas-glyph" aria-hidden="true" />
            <span>{copy.addVisualEdge}</span>
          </button>
          <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "send-to-chat", nodeId: target.node.id })}>
            <IconChat className="canvas-glyph" aria-hidden="true" />
            <span>{copy.sendToChat}</span>
          </button>

          {target.node.kind === "note" && canImportFiles && (
            <>
              <div className="canvas-context-divider" role="separator" />
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "bind-note", nodeId: target.node.id })}>
                <IconFile className="canvas-glyph" aria-hidden="true" />
                <span>{copy.bindNote}</span>
              </button>
              {target.node.binding && (
                <>
                  <button type="button" role="menuitem" className="canvas-context-item"
                    onClick={() => fire({ type: "sync-note", nodeId: target.node.id })}>
                    <IconSave className="canvas-glyph" aria-hidden="true" />
                    <span>{copy.syncNote}</span>
                  </button>
                  <button type="button" role="menuitem" className="canvas-context-item"
                    onClick={() => fire({ type: "reload-note", nodeId: target.node.id })}>
                    <IconRefresh className="canvas-glyph" aria-hidden="true" />
                    <span>{copy.reloadNote}</span>
                  </button>
                </>
              )}
            </>
          )}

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

          {isArtInput(target.node) && <button type="button" role="menuitem" className="canvas-context-item"
            onClick={() => fire({ type: "art", nodeId: target.node.id, flowPosition: target.flowPosition })}>
            <IconBrush className="canvas-glyph" aria-hidden="true" />
            <span>{language === "zh" ? "2D 绘图" : "2D studio"}</span>
          </button>}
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

          {target.node.kind === "tool" && (
            <>
              <div className="canvas-context-divider" role="separator" />
              <button type="button" role="menuitem" className="canvas-context-item"
                onClick={() => fire({ type: "open-mcp-settings" })}>
                <IconSettings className="canvas-glyph" aria-hidden="true" />
                <span>{copy.openMcpSettings}</span>
              </button>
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
