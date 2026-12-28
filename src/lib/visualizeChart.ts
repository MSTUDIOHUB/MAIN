export interface VisualizeChartSpec {
  view: "chart";
  title: string;
  type: "bar" | "line";
  labels: string[];
  series: { name: string; values: number[] }[];
  unit?: string;
}

function record(input: unknown, keys: string[]): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    && Object.keys(input).every(key => keys.includes(key));
}

function text(input: unknown, max: number): input is string {
  return typeof input === "string" && input.length <= max && !!input.trim()
    && !/[\u0000-\u001f\u007f]/.test(input);
}

/** The short form lets a model emit a single series without repeating its title. */
export function readVisualizeChart(value: unknown): VisualizeChartSpec | null {
  if (!record(value, ["view", "title", "type", "labels", "unit", "values", "series"])
    || value.view !== "chart" || !text(value.title, 120)
    || (value.type !== "bar" && value.type !== "line")
    || (value.unit !== undefined && !text(value.unit, 24))
    || !Array.isArray(value.labels) || !value.labels.length || value.labels.length > 64
    || ("values" in value) === ("series" in value)) return null;
  const labels: string[] = [];
  for (const label of value.labels) {
    if (!text(label, 80)) return null;
    labels.push(label.trim());
  }
  const groups = "values" in value ? [{ name: value.title, values: value.values }] : value.series;
  if (!Array.isArray(groups) || !groups.length || groups.length > 6) return null;
  const series: VisualizeChartSpec["series"] = [];
  for (const group of groups) {
    if (!record(group, ["name", "values"]) || !text(group.name, 120)
      || !Array.isArray(group.values) || group.values.length !== labels.length) return null;
    const name = group.name.trim();
    if (series.some(item => item.name === name)) return null;
    for (const n of group.values) {
      if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 1e12) return null;
    }
    series.push({ name, values: [...group.values] });
  }
  return { view: "chart", title: value.title.trim(), type: value.type, labels, series,
    ...(value.unit ? { unit: value.unit.trim() } : {}) };
}

/** Render and quote exactly the same selection, including after restoring a saved view. */
export function chartSelection(spec: VisualizeChartSpec, state: Record<string, string>) {
  const type = state.chartType === "line" || state.chartType === "bar" ? state.chartType : spec.type;
  const selected = spec.labels.findIndex((_, i) => String(i) === state.chartIndex);
  const series = spec.series.map((group, index) => ({ ...group, index }));
  const hidden = new Set(typeof state.chartHidden === "string" ? state.chartHidden.split(",") : []);
  const visible = series.filter(item => !hidden.has(String(item.index)));
  return { type, selected, visible: visible.length ? visible : series };
}

export function chartSummary(spec: VisualizeChartSpec, state: Record<string, string>, language: "zh" | "en"): string {
  const { type, selected, visible } = chartSelection(spec, state);
  const zh = language === "zh";
  const chart = type === "line" ? (zh ? "折线图" : "Line chart") : (zh ? "柱状图" : "Bar chart");
  const scope = selected >= 0 ? (zh ? "已选数据点" : "Selected point") : (zh ? "全部数据点" : "All points");
  const heading = [spec.title, chart, scope, spec.unit].filter(Boolean).join(" · ");
  const rows = spec.labels.flatMap((label, i) => selected < 0 || selected === i
    ? [[label, ...visible.map(item => String(item.values[i]))].join("\t")] : []);
  return [heading, [zh ? "项目" : "Label", ...visible.map(item => item.name)].join("\t"), ...rows].join("\n");
}

/** Keep a common zero baseline across the two views, with about four grid intervals. */
export function chartScale(values: number[]) {
  const low = Math.min(0, ...values);
  const peak = Math.max(0, ...values);
  const high = peak === low ? 1 : peak;
  const raw = (high - low) / 4 || Number.MIN_VALUE;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(n => n * power).find(n => n >= raw) ?? raw;
  const start = Math.floor(low / step);
  const end = Math.ceil(high / step);
  const ticks = Array.from({ length: end - start + 1 }, (_, i) => Number(((end - i) * step).toPrecision(12)));
  const y = (value: number) => ((end - value / step) / (end - start)) * 100;
  return { ticks, y };
}
