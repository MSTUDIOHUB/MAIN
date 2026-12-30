import type { ModelOp } from "../../../lib/canvasModelNodes";

const icons: Record<ModelOp, React.ReactNode> = {
  lathe: <path d="M9 2h6c-3 4 0 6 2 10s0 7-1 9H8c-1-2-3-5-1-9s5-6 2-10ZM3 12c-5 5 23 5 18 0M3 12l3 1-2 3" />,
  trace: <path d="M3 4h18v12H3zM3 16l6-6 4 4 3-3 5 5M3 20h18M15 8h.5" />,
  elevations: <><path d="m2 5 6-2 8 2 6-2v16l-6 2-8-2-6 2zM8 3v16m8-14v16" /><path d="m9 11 3-3 3 3v5H9Z" /></>,
  room: <path d="M3 5l9 4 9-4v13l-9 4-9-4V5Zm9 4v13M3 5l9-3 9 3" />,
  facade: <path d="M2 5h20v15h-3V9h-5v11H2V5Zm3 4h6v6H5zM8 9v6m-3-3h6" />,
  roof: <path d="m2 13 10-9 10 9v4L12 8 2 17v-4Zm4 2v5h12v-5" />,
  box: <path d="m12 2 9 5v10l-9 5-9-5V7l9-5ZM3 7l9 5 9-5m-9 5v10" />,
  sphere: <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12q9 6 18 0" /></>,
  cone: <><ellipse cx="12" cy="5" rx="4.5" ry="2" /><path d="M7.5 5 3 17c0 5 18 5 18 0L16.5 5M3 17c0-5 18-5 18 0" /></>,
  cylinder: <><ellipse cx="12" cy="6" rx="8" ry="3.5" /><path d="M4 6v12c0 5 16 5 16 0V6" /></>,
  torus: <><ellipse cx="12" cy="11" rx="10" ry="6" /><ellipse cx="12" cy="11" rx="4" ry="2" /><path d="M2 11v2c0 9 20 9 20 0v-2" /></>,
  gear: <><path d="M10 2h4l.8 3 2 .8 2.7-1.4 2 3.6-2.3 2v4l2.3 2-2 3.6-2.7-1.4-2 .8-.8 3h-4l-.8-3-2-.8-2.7 1.4-2-3.6 2.3-2v-4l-2.3-2 2-3.6 2.7 1.4 2-.8z" /><circle cx="12" cy="12" r="3" /></>,
  cut: <><circle cx="15" cy="12" r="7" strokeDasharray="2 3" /><path d="M12 5.7a7 7 0 1 0 0 12.6 7 7 0 0 1 0-12.6Z" fill="currentColor" fillOpacity=".16" /></>,
  union: <path d="M12 6a7 7 0 1 0 0 12 7 7 0 1 0 0-12Z" fill="currentColor" fillOpacity=".16" />,
  intersect: <><circle cx="15" cy="12" r="7" /><circle cx="9" cy="12" r="7" /><path d="M12 6v12" strokeWidth="4" opacity=".4" /></>,
  move: <path d="M12 2v20M9 5l3-3 3 3m-6 14 3 3 3-3M2 12h20M5 9l-3 3 3 3m14-6 3 3-3 3" />,
  rotate: <path d="M20 10a8.5 8.5 0 1 0 0 5M20 4v6h-6" />,
  scale: <path d="M13 3h8v8M21 3 11 13m-3-6H3v14h14v-5" />,
  bevel: <path d="M4 20V4h10l6 6v10H4Zm0-7h8m0 7v-7l5-6" />,
  shell: <path d="M3 5h4v11h10V5h4v15H3z" />,
  array: <path d="M2 8h4v8H2zm8 0h4v8h-4zm8 0h4v8h-4z" />,
  radial: <>{[0, 60, 120, 180, 240, 300].map(deg => <circle key={deg} cx="12" cy="4" r="2" transform={'rotate(' + deg + ' 12 12)'} />)}</>,
  material: <><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" fillOpacity=".35" /><path d="M6 12a6 6 0 0 1 4-5" /></>,
  preview: <><path d="M2 12q10-16 20 0-10 16-20 0Z" /><circle cx="12" cy="12" r="3.5" /></>,
};

export function ModelIcon({ op }: { op: ModelOp }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round"
    strokeLinejoin="round" fill="none" className="model-icon">{icons[op]}</svg>;
}
