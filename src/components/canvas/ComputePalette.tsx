import { useState, type FormEvent } from "react";
import { localNames, snapValue, validRange, type LocalNode } from "../../lib/canvasCompute";
import { isStructurePath, type StructureDomain } from "../../lib/canvasStructure";
import { isImpactPath } from "../../lib/canvasImpact";
import { IconCalculate, IconFolder, IconRelations, IconStructure } from "../Icons";
import { localIcon } from "./ComputeNodeCard";

type Language = "zh" | "en";
type SimpleKind = Exclude<LocalNode["kind"], "impact" | "structure">;
const kinds: SimpleKind[] = ["parameter", "constant", "calculate", "check", "display"];

export default function ComputePalette({ language, project, onPick, onAdd, onAnalyze, onStructure }: {
  language: Language;
  project: boolean;
  onPick: () => Promise<string[]>;
  onAdd: (kind: SimpleKind | "review") => void;
  onStructure: (path: string, domain?: StructureDomain) => void;
  onAnalyze: (path: string, review: boolean) => void;
}) {
  const zh = language === "zh";
  const [path, setPath] = useState("");
  const canBrowse = isStructurePath(path);
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const pick = async () => {
    setPicking(true);
    try {
      const files = await onPick();
      if (!files.length) return;
      setPath(files[0]);
      setError("");
    } catch (e) {
      setError(String(e));
    } finally {
      setPicking(false);
    }
  };
  return <div className="compute-palette">
    {project && <div className="compute-project">
      <h4><IconStructure className="size-4" />{zh ? "项目图谱" : "Project map"}</h4>
      <p>{zh ? "留空自动识别项目，或输入目录、.gd、.tscn、.cs、.asmdef、.ts/.js 或 .md 路径。只在本地读取。" :
        "Leave empty to auto-detect, or enter a folder, .gd, .tscn, .cs, .asmdef, .ts/.js or .md path. Scanned locally."}</p>
      <div className="compute-path">
        <input data-initial-focus aria-label={zh ? "项目相对路径" : "Project-relative path"} placeholder={zh ? "项目相对路径（可留空）" : "Project-relative path (optional)"}
          value={path} onChange={e => { setPath(e.target.value); setError(""); }} />
        <button type="button" className="canvas-button" onClick={pick} disabled={picking} title={zh ? "选择文件" : "Choose file"}
          aria-label={zh ? "选择文件" : "Choose file"}><IconFolder className="size-4" /></button>
        <button type="button" className="canvas-button canvas-button-primary" data-testid="add-structure"
          disabled={!canBrowse || picking} onClick={() => onStructure(path)}>{zh ? "查看图谱" : "Open map"}</button>
      </div>
      {(error || (path && !canBrowse && !isImpactPath(path))) && <p role="alert">{error || (zh ? "请检查项目路径或文件类型" : "Check the project path or file type")}</p>}
      <div className="compute-choices">
        <button type="button" data-testid="add-structure-gdscript"
          disabled={!canBrowse || picking || /\.(?:cs|asmdef|md|markdown|[cm]?[jt]s|[jt]sx)$/i.test(path)}
          onClick={() => onStructure(path, "gdscript")}>
          <IconStructure className="size-4" />GDScript (Godot)
        </button>
        <button type="button" data-testid="add-structure-typescript"
          disabled={!canBrowse || picking || /\.(?:cs|asmdef|md|markdown|gd|tscn)$/i.test(path)}
          onClick={() => onStructure(path, "typescript")}>
          <IconStructure className="size-4" />TS / JS
        </button>
        <button type="button" data-testid="add-structure-markdown"
          disabled={!canBrowse || picking || /\.(?:cs|asmdef|gd|tscn|[cm]?[jt]s|[jt]sx)$/i.test(path)}
          onClick={() => onStructure(path, "markdown")}>
          <IconStructure className="size-4" />{zh ? "Markdown 文档" : "Markdown docs"}
        </button>
      </div>
      <div className="compute-project-sub">
        <h5><IconRelations className="size-3.5" />{zh ? "单文件依赖影响分析（JS/TS · GDScript/场景 · Markdown · Unity）" : "Single-file dependency impact (JS/TS · GDScript/scene · Markdown · Unity)"}</h5>
        <div className="compute-row">
          <label><input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)} />
            {zh ? "附加评审估算（每项 8 分钟，预算 120 分钟）" : "Add review estimate (8 min each, 120 min budget)"}</label>
          <button type="button" className="canvas-button" disabled={!isImpactPath(path) || picking}
            onClick={() => onAnalyze(path, review)}>{zh ? "分析依赖" : "Analyze"}</button>
        </div>
      </div>
    </div>}
    <div className="compute-secondary-section">
      <div className="compute-section-divider"><span>{zh ? "轻量数值估算" : "Lightweight estimators"}</span></div>
      <div className="compute-choices">
        {kinds.map(kind => {
          const Icon = localIcon[kind];
          return <button type="button" key={kind} data-testid={`add-${kind}`} onClick={() => onAdd(kind)}>
            <Icon className="size-4" />{localNames[language][kind]}
          </button>;
        })}
      </div>
      <button type="button" className="canvas-button compute-template" data-testid="add-review" onClick={() => onAdd("review")}>
        <IconCalculate className="size-4" />{zh ? "试用示例 · 代码评审耗时" : "Try an example · Code review time"}
      </button>
      <p>{zh ? "从右侧输出拖到左侧输入。调整参数时会在本地重新计算，模型和工具需手动运行。" :
        "Drag an output on the right to an input on the left. Values update locally. Models and tools run manually."}</p>
    </div>
  </div>;
}

export function EditComputeNode({ node, language, onSave }: {
  node: LocalNode; language: Language; onSave: (patch: Partial<LocalNode>) => void;
}) {
  const zh = language === "zh";
  const [error, setError] = useState("");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const title = String(data.get("title")).trim();
    const unit = String(data.get("unit") || "").trim() || undefined;
    if (!title || (unit && /[\u0000-\u001f\u007f]/.test(unit))) return setError(zh ? "请检查标题与单位" : "Check title and unit");
    if (node.kind !== "parameter") {
      onSave("unit" in node || data.has("unit") ? { title, unit } : { title });
      return;
    }
    const range = { min: Number(data.get("min")), max: Number(data.get("max")), step: Number(data.get("step")) };
    if (!validRange(range)) {
      setError(zh ? "最大值应大于最小值，步长至少为 0.000001，范围内需有 1 至 2000 步。" :
        "Max must exceed min. Use a step of at least 0.000001 and 1–2000 steps.");
      return;
    }
    onSave({ ...range, title, unit, value: snapValue(range, node.value) });
  };
  return <form className="compute-edit" onSubmit={submit}>
    <label>{zh ? "名称" : "Name"}<input name="title" data-initial-focus required maxLength={120} defaultValue={node.title} /></label>
    {node.kind !== "display" && node.kind !== "impact" && node.kind !== "structure" &&
      <label>{zh ? "单位" : "Unit"}<input name="unit" maxLength={24} defaultValue={node.unit} /></label>}
    {node.kind === "parameter" && <div className="compute-bounds">
      {(["min", "max", "step"] as const).map((key, index) => <label key={key}>
        {(zh ? ["最小值", "最大值", "步长"] : ["Minimum", "Maximum", "Step"])[index]}
        <input name={key} type="number" step="any" required defaultValue={node[key]} />
      </label>)}
    </div>}
    {error && <p role="alert">{error}</p>}
    <button type="submit" className="canvas-button canvas-button-primary">{zh ? "保存" : "Save"}</button>
  </form>;
}
