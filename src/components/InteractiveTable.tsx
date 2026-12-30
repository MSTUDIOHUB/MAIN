import { useMemo, useState, type ReactNode } from "react";
import { IconSearch } from "./Icons";
import { SnapshotDownload } from "./SnapshotDownload";

type Row = { values: string[]; node: ReactNode };
const pageSize = 50;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compare(left: string, right: string) {
  if (left.trim() && right.trim() && Number.isFinite(Number(left)) && Number.isFinite(Number(right))) {
    return Number(left) - Number(right);
  }
  return collator.compare(left, right);
}

/** Keep the original row elements (including inline code, links and emphasis).
 * The index is only a local view. Editing the answer in Canvas still opens the original. */
export default function InteractiveTable({ headings, labels, rows, actions, language, size }: {
  headings: ReactNode[]; labels: string[]; rows: Row[]; language: "zh" | "en"; size: number;
  actions?: (visible: string[][] | null) => ReactNode;
}) {
  const [column, setColumn] = useState(-1);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [order, setOrder] = useState<{ index: number; descending: boolean }>();
  const [filtering, setFiltering] = useState(false);
  const zh = language === "zh";
  const result = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    const filtered = rows.filter(r => !needle || r.values.some((v, i) => (column < 0 || column === i) && v.toLocaleLowerCase().includes(needle)));
    if (order) filtered.sort((a, b) => (order.descending ? -1 : 1) * compare(a.values[order.index] ?? "", b.values[order.index] ?? ""));
    return filtered;
  }, [rows, order, column, search]);
  const pages = Math.max(1, Math.ceil(result.length / pageSize));
  const current = Math.min(pages - 1, page);
  const exportRows = () => [labels, ...result.map(r => r.values)];
  const find = zh ? "筛选表格" : "Filter table";
  return <>
    <div className="chat-table-tools">
      <button type="button" aria-label={find} title={find} aria-expanded={filtering} onClick={() => {
        if (filtering) { setSearch(""); setColumn(-1); setPage(0); }
        setFiltering(!filtering);
      }}><IconSearch className="size-3.5" /></button>
      {filtering && <>
        <select value={column} aria-label={zh ? "筛选列" : "Filter column"}
          onChange={e => { setColumn(Number(e.target.value)); setPage(0); }}>
          <option value={-1}>{zh ? "所有列" : "All columns"}</option>
          {labels.map((label, i) => <option key={i} value={i}>{label || i + 1}</option>)}
        </select>
        <input type="search" autoFocus aria-label={find} placeholder={zh ? "搜索内容" : "Search"} value={search}
          onChange={e => { setSearch(e.target.value); setPage(0); }} />
      </>}
      <span role="status">{filtering ? result.length + " / " : ""}{rows.length}{zh ? " 行" : " rows"}</span>
      <span className="flex-1" />
      {pages > 1 && <>
        <button type="button" disabled={!current} onClick={() => setPage(current - 1)} aria-label={zh ? "上一页" : "Previous page"}>‹</button>
        <span>{current + 1} / {pages}</span>
        <button type="button" disabled={current + 1 === pages} onClick={() => setPage(current + 1)} aria-label={zh ? "下一页" : "Next page"}>›</button>
      </>}
      <SnapshotDownload name="table.csv" language={language} bytes={() => new TextEncoder().encode("\uFEFF" +
        exportRows().map(row => row.map(value => {
          const safe = /^[\s]*[=+@-]/.test(value) && !Number.isFinite(Number(value)) ? "'" + value : value;
          return '"' + safe.replace(/"/g, '""') + '"';
        }).join(",")).join("\r\n"))} />
      {actions?.(search || order ? exportRows() : null)}
    </div>
    <div className="max-h-[54vh] overflow-auto">
      <table className="min-w-full" style={{ fontSize: size }}>
        <thead className="sticky top-0 bg-[var(--surface-3)] text-[var(--surface-text-strong)]">
          <tr>{headings.map((h, i) => {
            const selected = order?.index === i;
            const label = (zh ? "排序 " : "Sort ") + (labels[i] || i + 1);
            return <th key={i} className="border-b border-[var(--surface-border)] px-4 py-2 text-left font-semibold"
              aria-sort={selected ? order.descending ? "descending" : "ascending" : "none"}>
              <div className="flex items-center gap-1">{h}
                <button type="button" className="rounded px-1 text-[var(--surface-text-muted)] hover:bg-[var(--surface-2)]"
                  title={label} aria-label={label} onClick={() => {
                    setOrder(selected && order.descending ? undefined : { index: i, descending: selected });
                    setPage(0);
                  }}>{selected ? order.descending ? "↓" : "↑" : "↕"}</button>
              </div>
            </th>;
          })}</tr>
        </thead>
        <tbody>{result.slice(current * pageSize, (current + 1) * pageSize).map(row => row.node)}
          {!result.length && <tr><td className="p-4 text-center" colSpan={headings.length}>{zh ? "没有匹配行" : "No matching rows"}</td></tr>}
        </tbody>
      </table>
    </div>
  </>;
}
