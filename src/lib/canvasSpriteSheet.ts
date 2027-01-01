/** Sprite sheets are row-major. Keep the full, identical cell bounds on all
 * frames, including empty ones, so motion and registration are preserved. */
export const MAX_SHEET_FRAMES = 64;
export const MAX_SHEET_FPS = 60;

export type SheetGrid = {
  columns: number;
  rows: number;
  width: number;
  height: number;
  count: number;
};

export function sheetGrid(width: number, height: number, columns: number, rows: number):
  SheetGrid | "size" | "grid" | "limit" | "uneven" {
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 8192)
      || width * height > 16_777_216) return "size";
  if (![columns, rows].every(n => Number.isSafeInteger(n) && n > 0)) return "grid";
  if (columns * rows > MAX_SHEET_FRAMES) return "limit";
  if (width % columns || height % rows) return "uneven";
  return { columns, rows, width: width / columns, height: height / rows, count: columns * rows };
}

export function frameCell(grid: SheetGrid, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= grid.count) throw RangeError("Frame outside sheet");
  return {
    x: (index % grid.columns) * grid.width,
    y: Math.floor(index / grid.columns) * grid.height,
    width: grid.width,
    height: grid.height,
  };
}

export function frameAt(start: number, elapsedMs: number, fps: number, count: number) {
  return (start + Math.floor(Math.max(0, elapsedMs) * fps / 1000)) % count;
}
