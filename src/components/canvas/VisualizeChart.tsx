import { useState } from "react";
import { chartScale, chartSelection, type VisualizeChartSpec } from "../../lib/visualizeChart";
import "./VisualizeChart.css";

interface Props {
  spec: VisualizeChartSpec;
  language: "zh" | "en";
  state: Record<string, string>;
  onChange: (state: Record<string, string>) => void;
}

function tickLabel(n: number) {
  return n !== 0 && (Math.abs(n) < 0.001 || Math.abs(n) >= 1e6) ? n.toExponential() : String(n);
}

export default function VisualizeChart({ spec, language, state, onChange }: Props) {
  const zh = language === "zh";
  const { labels, unit } = spec;
  const { type, selected, visible } = chartSelection(spec, state);
  const [preview, setPreview] = useState(-1);
  const active = selected >= 0 ? selected : preview;
  const { ticks, y } = chartScale(visible.flatMap(item => item.values));
  const zero = y(0);
  const measure = (n: number) => unit ? `${n} ${unit}` : String(n);
  const select = (index: number) => onChange({ ...state, chartIndex: index === selected ? "" : String(index) });
  function toggle(index: number) {
    const hidden = spec.series.map((_, i) => i).filter(i => {
      const shown = visible.some(item => item.index === i);
      return i === index ? shown : !shown;
    });
    if (hidden.length < spec.series.length) onChange({ ...state, chartHidden: hidden.join(",") });
  }

  return <section className="vz-chart" data-testid="visualize-chart" data-chart-type={type} aria-label={spec.title}>
    <div className="vz-chart-controls">
      <div className="vz-chart-types" role="group" aria-label={zh ? "图表类型" : "Chart type"}>
        <button type="button" aria-pressed={type === "bar"} onClick={() => onChange({ ...state, chartType: "bar" })}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 14V7 M8 14V2 M13 14V5" stroke="currentColor" strokeWidth="2.5" />
          </svg>
          {zh ? "柱状图" : "Bar"}
        </button>
        <button type="button" aria-pressed={type === "line"} onClick={() => onChange({ ...state, chartType: "line" })}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M1 13L6 6L10 9L15 2" fill="none" stroke="currentColor" strokeWidth="2" />
          </svg>
          {zh ? "折线图" : "Line"}
        </button>
      </div>
      {unit && <span className="vz-chart-unit">{zh ? "单位" : "Unit"} · {unit}</span>}
    </div>
    {(spec.series.length > 1 || spec.series[0].name !== spec.title) &&
      <div className="vz-chart-legend" role="group" aria-label={zh ? "显示系列" : "Visible series"}>
        {spec.series.map(({ name }, index) => {
          const shown = visible.some(item => item.index === index);
          return <button type="button" key={index} data-series={index} aria-pressed={shown}
            disabled={shown && visible.length === 1} onClick={() => toggle(index)}>
            <i aria-hidden="true" />{name}
          </button>;
        })}
      </div>}

    <div className="vz-chart-plot">
      <div className="vz-chart-axis" aria-hidden="true">
        {ticks.map(tick => <span key={tick}>{tickLabel(tick)}</span>)}
      </div>
      <div className="vz-chart-scroll">
        <div className="vz-chart-points" style={{ minWidth: labels.length * Math.max(48, visible.length * 13) }}>
          {ticks.map((tick, i) => <span aria-hidden="true" key={i} className="vz-chart-grid" data-zero={tick === 0}
            style={{ top: `${i / (ticks.length - 1) * 100}%` }} />)}
          {type === "line" && <svg className="vz-chart-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {visible.map(({ index, values }) => <polyline key={index} data-series={index} fill="none"
              strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke"
              points={values.map((value, i) => `${(i + 0.5) / labels.length * 100},${y(value)}`).join(" ")} />)}
          </svg>}
          {labels.map((label, i) => (
            <button key={i} type="button" className="vz-chart-point" aria-pressed={selected === i}
              aria-label={[label, ...visible.map(item => `${item.name} ${measure(item.values[i])}`)].join(", ")}
              onClick={() => select(i)} onPointerEnter={() => setPreview(i)} onPointerLeave={() => setPreview(-1)}
              onFocus={() => setPreview(i)} onBlur={() => setPreview(-1)}
              onKeyDown={event => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                const next = event.key === "ArrowLeft" ? event.currentTarget.previousElementSibling : event.currentTarget.nextElementSibling;
                if (next instanceof HTMLButtonElement) {
                  event.preventDefault();
                  next.focus();
                }
              }}>
              <span className="vz-chart-label">{label}</span>
              {visible.map(({ index, values }) => {
                const top = y(values[i]);
                return type === "line"
                  ? <span key={index} aria-hidden="true" className="vz-chart-dot" data-series={index} style={{ top: `${top}%` }} />
                  : <span key={index} aria-hidden="true" className="vz-chart-bar" data-series={index} data-negative={values[i] < 0}
                    style={{ top: `${Math.min(top, zero)}%`, height: `${Math.abs(top - zero)}%` }} />;
              })}
            </button>
          ))}
        </div>
      </div>
    </div>
    <div className="vz-chart-detail">
      <div aria-live="polite" aria-atomic="true">
        {!labels[active] ? (zh ? "选择数据点查看并引用数值" : "Select a point to inspect and reference its values") : <>
          <strong>{labels[active]}</strong>
          {visible.map(({ name, index, values }) =>
            <span key={index} data-series={index}><i aria-hidden="true" />{name} <strong>{measure(values[active])}</strong></span>)}
        </>}
      </div>
      {selected >= 0 && <button type="button" onClick={() => select(selected)}>{zh ? "清除选择" : "Clear selection"}</button>}
    </div>
  </section>;
}
