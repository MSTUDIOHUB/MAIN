import { Handle, NodeResizer, Position } from "@xyflow/react";
import { memo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import type { AppConfig } from "../../lib/appTypes";
import {
  createCanvasNodeId,
  type CanvasTableColumn,
  type CanvasTableNode,
  type CanvasTableRow,
} from "../../lib/canvasBoard";
import {
  IconCheck, IconClose, IconExpand, IconFile, IconFileJson, IconFileTable,
  IconRefresh, IconSave, IconTrash,
} from "../Icons";
import NodePromptBar, { type UpstreamNodeRef } from "./NodePromptBar";
import type { CanvasUpstreamBudgetSummary } from "../../lib/canvasGraph";

export interface TableNodeCardProps {
  node: CanvasTableNode;
  selected: boolean;
  language: "zh" | "en";
  canImportFiles: boolean;
  config: AppConfig;
  upstreamNodes: UpstreamNodeRef[];
  hasDownstream: boolean;
  stale?: boolean;
  staleDownstreamCount?: number;
  budget?: CanvasUpstreamBudgetSummary;
  running: boolean;
  streamPreview?: string;
  canUndo: boolean;
  onSelect: (nodeId: string) => void;
  onUpdate: (nodeId: string, patch: Partial<CanvasTableNode>) => void;
  onResize: (nodeId: string, width: number, height: number) => void;
  onPromptChange: (nodeId: string, prompt: string) => void;
  onModelChange: (nodeId: string, modelRef: string) => void;
  onRun: (nodeId: string) => void;
  onAbort: (nodeId: string) => void;
  onCascade: (nodeId: string) => void;
  onCascadeStale?: (nodeId: string) => void;
  onUndo: (nodeId: string) => void;
  onExportJson: (nodeId: string) => void;
  onExportCsv: (nodeId: string) => void;
  onBind: (nodeId: string) => void;
  onSync: (nodeId: string) => void;
  onReload: (nodeId: string) => void;
  onExpandTable: (nodeId: string) => void;
  onExpandPrompt: (nodeId: string) => void;
}

const TABLE_COPY = {
  zh: {
    table: "表格",
    select: "选择",
    addRow: "+ 行",
    addCol: "+ 列",
    colDefault: (idx: number) => `列 ${idx}`,
    removeCol: (name: string) => `删除列 ${name}`,
    removeRow: (idx: number) => `删除第 ${idx} 行`,
    exportJson: "JSON",
    exportCsv: "CSV",
    exportJsonTitle: "导出 JSON",
    exportCsvTitle: "导出 CSV",
    bind: "绑定文件",
    sync: "同步到文件",
    reload: "从文件重新加载",
    regenerate: "重新生成表格",
    expand: "全屏编辑表格",
    generating: "AI 正在生成表格…",
    doubleClickRename: "双击重命名",
  },
  en: {
    table: "Table",
    select: "Select",
    addRow: "+ Row",
    addCol: "+ Column",
    colDefault: (idx: number) => `Col ${idx}`,
    removeCol: (name: string) => `Remove column ${name}`,
    removeRow: (idx: number) => `Remove row ${idx}`,
    exportJson: "JSON",
    exportCsv: "CSV",
    exportJsonTitle: "Export JSON",
    exportCsvTitle: "Export CSV",
    bind: "Bind file",
    sync: "Sync to file",
    reload: "Reload from file",
    regenerate: "Regenerate table",
    expand: "Expand table editor",
    generating: "Generating table…",
    doubleClickRename: "Double-click to rename",
  },
};

function parseClipboardMatrix(raw: string): string[][] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const delimiter = normalized.includes("\t") ? "\t" : ",";
  return lines.map(line => {
    const cells: string[] = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          current += ch;
        }
      } else if (ch === '"' && current === "") {
        inQuotes = true;
      } else if (ch === delimiter) {
        cells.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    cells.push(current);
    return cells;
  });
}

const TableNodeCard = memo(function TableNodeCard({
  node,
  selected,
  language,
  canImportFiles,
  config,
  upstreamNodes,
  hasDownstream,
  stale = false,
  staleDownstreamCount = 0,
  budget,
  running,
  streamPreview,
  canUndo,
  onSelect,
  onUpdate,
  onResize,
  onPromptChange,
  onModelChange,
  onRun,
  onAbort,
  onCascade,
  onCascadeStale,
  onUndo,
  onExportJson,
  onExportCsv,
  onBind,
  onSync,
  onReload,
  onExpandTable,
  onExpandPrompt,
}: TableNodeCardProps) {
  const copy = TABLE_COPY[language];
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [editingColId, setEditingColId] = useState<string | null>(null);
  const [colDraft, setColDraft] = useState("");
  const gridRef = useRef<HTMLTableElement>(null);

  const commitTitle = () => {
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (next && next !== node.title) onUpdate(node.id, { title: next });
  };

  const startEditCol = (col: CanvasTableColumn) => {
    setEditingColId(col.id);
    setColDraft(col.name);
  };

  const commitCol = () => {
    if (!editingColId) return;
    const nextName = colDraft.trim();
    const targetId = editingColId;
    setEditingColId(null);
    if (!nextName) return;
    const columns = node.columns.map(col => (col.id === targetId ? { ...col, name: nextName } : col));
    onUpdate(node.id, { columns });
  };

  const removeColumn = (colId: string) => {
    if (node.columns.length <= 1) return;
    const columns = node.columns.filter(col => col.id !== colId);
    const rows = node.rows.map(row => {
      const cells = { ...row.cells };
      delete cells[colId];
      return { ...row, cells };
    });
    onUpdate(node.id, { columns, rows });
  };

  const addColumn = () => {
    const newCol: CanvasTableColumn = {
      id: createCanvasNodeId(),
      name: copy.colDefault(node.columns.length + 1),
      type: "text",
    };
    const rows = node.rows.map(row => ({
      ...row,
      cells: { ...row.cells, [newCol.id]: "" },
    }));
    onUpdate(node.id, { columns: [...node.columns, newCol], rows });
  };

  const addRow = () => {
    const newRow: CanvasTableRow = {
      id: createCanvasNodeId(),
      cells: Object.fromEntries(node.columns.map(col => [col.id, ""])),
    };
    onUpdate(node.id, { rows: [...node.rows, newRow] });
  };

  const removeRow = (rowId: string) => {
    onUpdate(node.id, { rows: node.rows.filter(row => row.id !== rowId) });
  };

  const updateCell = (rowId: string, colId: string, value: string) => {
    const rows = node.rows.map(row =>
      row.id === rowId ? { ...row, cells: { ...row.cells, [colId]: value } } : row,
    );
    onUpdate(node.id, { rows });
  };

  const focusCell = (rowIdx: number, colIdx: number) => {
    const input = gridRef.current?.querySelector<HTMLInputElement>(
      `input[data-row="${rowIdx}"][data-col="${colIdx}"]`,
    );
    if (input) {
      input.focus();
      input.select();
    }
  };

  const handleCellKeyDown = (
    event: KeyboardEvent<HTMLInputElement>,
    rowIdx: number,
    colIdx: number,
  ) => {
    event.stopPropagation();
    if (event.key === "Tab") {
      event.preventDefault();
      const totalCols = node.columns.length;
      if (event.shiftKey) {
        if (colIdx > 0) focusCell(rowIdx, colIdx - 1);
        else if (rowIdx > 0) focusCell(rowIdx - 1, totalCols - 1);
      } else if (colIdx + 1 < totalCols) {
        focusCell(rowIdx, colIdx + 1);
      } else if (rowIdx + 1 < node.rows.length) {
        focusCell(rowIdx + 1, 0);
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (rowIdx + 1 < node.rows.length) {
        focusCell(rowIdx + 1, colIdx);
      } else {
        addRow();
        requestAnimationFrame(() => focusCell(rowIdx + 1, colIdx));
      }
    }
  };

  const handleCellPaste = (
    event: ClipboardEvent<HTMLInputElement>,
    startRowIdx: number,
    startColIdx: number,
  ) => {
    const raw = event.clipboardData.getData("text/plain");
    if (!raw || (!raw.includes("\t") && !raw.includes("\n"))) return;
    event.preventDefault();
    event.stopPropagation();
    const matrix = parseClipboardMatrix(raw);
    if (!matrix.length) return;

    const maxColsNeeded = startColIdx + Math.max(...matrix.map(r => r.length));
    const columns = node.columns.slice();
    while (columns.length < maxColsNeeded) {
      columns.push({
        id: createCanvasNodeId(),
        name: copy.colDefault(columns.length + 1),
        type: "text",
      });
    }

    const rows = node.rows.map(row => ({ ...row, cells: { ...row.cells } }));
    const maxRowsNeeded = startRowIdx + matrix.length;
    while (rows.length < maxRowsNeeded) {
      rows.push({
        id: createCanvasNodeId(),
        cells: Object.fromEntries(columns.map(col => [col.id, ""])),
      });
    }

    for (let r = 0; r < matrix.length; r += 1) {
      const targetRow = rows[startRowIdx + r];
      for (let c = 0; c < matrix[r].length; c += 1) {
        const col = columns[startColIdx + c];
        if (col) targetRow.cells[col.id] = matrix[r][c];
      }
    }
    onUpdate(node.id, { columns, rows });
  };

  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={340}
        minHeight={210}
        lineClassName="canvas-resizer-line"
        handleClassName="canvas-resizer-handle"
        onResizeEnd={(_event, params) => onResize(node.id, Math.round(params.width), Math.round(params.height))}
      />
      <article
        className="canvas-card canvas-table-card"
        data-testid="canvas-table-card"
        data-canvas-node={node.id}
        data-selected={selected}
        data-running={running}
      >
        <Handle type="target" position={Position.Left} aria-hidden="true" />
        <Handle type="source" position={Position.Right} aria-hidden="true" />

        <div className="canvas-card-heading">
          <span className="canvas-card-icon canvas-card-icon-table" title={copy.table} aria-hidden="true">
            <IconFileTable className="canvas-glyph" aria-hidden="true" />
          </span>
          {editingTitle ? (
            <input
              type="text"
              className="canvas-inline-title nodrag nopan nokey"
              value={titleDraft}
              autoFocus
              onChange={event => setTitleDraft(event.target.value)}
              onBlur={commitTitle}
              onKeyDown={event => {
                event.stopPropagation();
                if (event.key === "Enter") commitTitle();
                if (event.key === "Escape") {
                  setTitleDraft(node.title);
                  setEditingTitle(false);
                }
              }}
              onClick={event => event.stopPropagation()}
            />
          ) : (
            <h3
              title={`${node.title} (${copy.doubleClickRename})`}
              onDoubleClick={event => {
                event.stopPropagation();
                setTitleDraft(node.title);
                setEditingTitle(true);
              }}
            >
              {node.title}
            </h3>
          )}
          {stale && !running && (
            <span className="canvas-stale-badge" data-testid="canvas-stale-badge">
              {language === "zh" ? "上游已更新" : "Upstream changed"}
            </span>
          )}
          {node.binding && (
            <span className="canvas-binding-badge" title={node.binding.path}>
              {node.binding.path}
            </span>
          )}
          <span onDoubleClick={event => event.stopPropagation()}>
            <button
              type="button"
              className="canvas-icon-button nodrag nopan nokey"
              aria-label={`${copy.select} ${node.title}`}
              title={`${copy.select} ${node.title}`}
              aria-pressed={selected}
              onClick={event => { event.stopPropagation(); onSelect(node.id); }}
            >
              {selected
                ? <IconCheck className="canvas-glyph" aria-hidden="true" />
                : <span className="canvas-check-outline" aria-hidden="true" />}
            </button>
          </span>
        </div>

        {running && (
          <div className="canvas-running-strip" role="status">
            <span className="canvas-running-dot" aria-hidden="true" />
            <span className="canvas-running-text">
              {streamPreview ? `${copy.generating} (${streamPreview.length} chars)` : copy.generating}
            </span>
          </div>
        )}

        <div
          className="canvas-table-scroll nodrag nopan nokey"
          onWheel={event => event.stopPropagation()}
        >
          <table className="canvas-table-grid" ref={gridRef}>
            <thead>
              <tr>
                <th className="canvas-table-row-num" scope="col">#</th>
                {node.columns.map(col => (
                  <th key={col.id} scope="col" className="canvas-table-th">
                    {editingColId === col.id ? (
                      <input
                        type="text"
                        className="canvas-table-col-input nodrag nopan nokey"
                        value={colDraft}
                        autoFocus
                        onChange={event => setColDraft(event.target.value)}
                        onBlur={commitCol}
                        onKeyDown={event => {
                          event.stopPropagation();
                          if (event.key === "Enter") commitCol();
                          if (event.key === "Escape") setEditingColId(null);
                        }}
                        onClick={event => event.stopPropagation()}
                      />
                    ) : (
                      <div className="canvas-table-col-head">
                        <span
                          className="canvas-table-col-name"
                          title={`${col.name} (${copy.doubleClickRename})`}
                          onDoubleClick={event => {
                            event.stopPropagation();
                            startEditCol(col);
                          }}
                        >
                          {col.name}
                        </span>
                        {node.columns.length > 1 && (
                          <button
                            type="button"
                            className="canvas-table-col-remove nodrag nopan nokey"
                            aria-label={copy.removeCol(col.name)}
                            title={copy.removeCol(col.name)}
                            onClick={event => {
                              event.stopPropagation();
                              removeColumn(col.id);
                            }}
                          >
                            <IconClose className="canvas-glyph-xs" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {node.rows.map((row, rowIdx) => (
                <tr key={row.id} className="canvas-table-tr">
                  <td className="canvas-table-row-num">
                    <span className="canvas-table-row-idx">{rowIdx + 1}</span>
                    {node.rows.length > 1 && (
                      <button
                        type="button"
                        className="canvas-table-row-remove nodrag nopan nokey"
                        aria-label={copy.removeRow(rowIdx + 1)}
                        title={copy.removeRow(rowIdx + 1)}
                        onClick={event => {
                          event.stopPropagation();
                          removeRow(row.id);
                        }}
                      >
                        <IconTrash className="canvas-glyph-xs" aria-hidden="true" />
                      </button>
                    )}
                  </td>
                  {node.columns.map((col, colIdx) => (
                    <td key={col.id} className="canvas-table-td">
                      <input
                        type="text"
                        data-testid="canvas-table-cell"
                        data-row={rowIdx}
                        data-col={colIdx}
                        aria-label={`${col.name} ${rowIdx + 1}`}
                        className="canvas-table-cell-input nodrag nopan nokey"
                        value={row.cells[col.id] ?? ""}
                        onChange={event => updateCell(row.id, col.id, event.target.value)}
                        onKeyDown={event => handleCellKeyDown(event, rowIdx, colIdx)}
                        onPaste={event => handleCellPaste(event, rowIdx, colIdx)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="canvas-table-add-bar" onDoubleClick={event => event.stopPropagation()}>
          <button
            type="button"
            className="canvas-table-add-btn nodrag nopan nokey"
            data-testid="canvas-table-add-row"
            onClick={event => { event.stopPropagation(); addRow(); }}
          >
            {copy.addRow}
          </button>
          <button
            type="button"
            className="canvas-table-add-btn nodrag nopan nokey"
            data-testid="canvas-table-add-col"
            onClick={event => { event.stopPropagation(); addColumn(); }}
          >
            {copy.addCol}
          </button>
        </div>

        <div className="canvas-card-actions canvas-table-footer" onDoubleClick={event => event.stopPropagation()}>
          <div className="canvas-table-footer-left">
            <button
              type="button"
              className="canvas-card-mini nodrag nopan nokey"
              title={copy.exportJsonTitle}
              onClick={event => { event.stopPropagation(); onExportJson(node.id); }}
            >
              <IconFileJson className="canvas-glyph-sm" aria-hidden="true" />
              {copy.exportJson}
            </button>
            <button
              type="button"
              className="canvas-card-mini nodrag nopan nokey"
              title={copy.exportCsvTitle}
              onClick={event => { event.stopPropagation(); onExportCsv(node.id); }}
            >
              <IconFileTable className="canvas-glyph-sm" aria-hidden="true" />
              {copy.exportCsv}
            </button>
            {canImportFiles && (
              <button
                type="button"
                className="canvas-card-mini nodrag nopan nokey"
                title={node.binding ? `${copy.bind}: ${node.binding.path}` : copy.bind}
                onClick={event => { event.stopPropagation(); onBind(node.id); }}
              >
                <IconFile className="canvas-glyph-sm" aria-hidden="true" />
                {copy.bind}
              </button>
            )}
            {canImportFiles && node.binding && (
              <>
                <button
                  type="button"
                  className="canvas-icon-button nodrag nopan nokey"
                  aria-label={copy.sync}
                  title={copy.sync}
                  onClick={event => { event.stopPropagation(); onSync(node.id); }}
                >
                  <IconSave className="canvas-glyph" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="canvas-icon-button nodrag nopan nokey"
                  aria-label={copy.reload}
                  title={copy.reload}
                  onClick={event => { event.stopPropagation(); onReload(node.id); }}
                >
                  <IconRefresh className="canvas-glyph" aria-hidden="true" />
                </button>
              </>
            )}
          </div>

          <div className="canvas-table-footer-right">
            {node.prompt?.trim() && (
              <button
                type="button"
                className="canvas-icon-button nodrag nopan nokey"
                aria-label={copy.regenerate}
                title={copy.regenerate}
                disabled={running}
                onClick={event => { event.stopPropagation(); onRun(node.id); }}
              >
                <IconRefresh className="canvas-glyph" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="canvas-icon-button nodrag nopan nokey"
              aria-label={copy.expand}
              title={copy.expand}
              onClick={event => { event.stopPropagation(); onExpandTable(node.id); }}
            >
              <IconExpand className="canvas-glyph" aria-hidden="true" />
            </button>
          </div>
        </div>
      </article>

      <NodePromptBar
        node={node}
        selected={selected}
        upstreamNodes={upstreamNodes}
        config={config}
        language={language}
        hasDownstream={hasDownstream}
        staleDownstreamCount={staleDownstreamCount}
        budget={budget}
        running={running}
        canUndo={canUndo}
        onPromptChange={onPromptChange}
        onModelChange={onModelChange}
        onRun={onRun}
        onAbort={onAbort}
        onCascade={onCascade}
        onCascadeStale={onCascadeStale}
        onUndo={onUndo}
        onExpandPrompt={onExpandPrompt}
        onTableEditModeChange={(id, editMode) => onUpdate(id, { editMode })}
      />
    </>
  );
});

export default TableNodeCard;
