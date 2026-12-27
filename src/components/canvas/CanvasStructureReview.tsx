import { useLayoutEffect, useRef, useState } from "react";
import type { StructureNode } from "../../lib/canvasCompute";
import { brokenReasonLabels, fileName, isGdscriptStructure, isMarkdownStructure, isTypescriptStructure, typeName } from "../../lib/canvasStructure";
import {
  buildBrokenLinksHandoff, buildReviewFixHandoff, buildStaleDocsHandoff, isRunnableGodotEditor,
  type analyzeReview, changeLabels, MAX_EDITMODE_METHODS, outcomeLabels, outcomeSummary, type ReviewCall,
} from "../../lib/canvasStructureReview";
import { IconArrowRight, IconCheck, IconClose, IconDiff, IconFileCode, IconRunTests, IconStop, IconTestTube } from "../Icons";
import { editModeError, useCanvasEditMode } from "./useCanvasEditMode";

interface Props {
  node: StructureNode;
  review: Review;
  language: "zh" | "en";
  workspace?: string;
  scanning: boolean;
  onBusy: (busy: boolean) => void;
  onChange: (patch: Partial<StructureNode>) => void;
  onFocus: (id: number, method?: string) => void;
  onPreview: (path: string, line?: number) => void;
  onHandOffToChat?: (payload: { prompt: string; filePaths?: string[] }) => void;
}
type Review = ReturnType<typeof analyzeReview>;
const time = (ms: number, lang: string) => new Date(ms).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function CallSites({ sites, incoming, markdown, language, onPreview }: Pick<Props, "language" | "onPreview"> & {
  sites: ReviewCall[]; incoming: boolean; markdown?: boolean;
}) {
  const group = sites.filter(s => incoming === s.incoming);
  const zh = language === "zh";
  const [limit, setLimit] = useState(30);
  return <div className="review-sites">
    <small>{markdown
      ? (incoming ? (zh ? "被谁引用（入链）" : "Referenced by") : (zh ? "引用了谁（出链）" : "Links to"))
      : (incoming ? (zh ? "非测试调用方" : "Non-test callers") : (zh ? "调用与创建" : "Calls & creation"))}</small>
    {!group.length && <small>{zh ? "未发现" : "None found"}</small>}
    {group.slice(0, limit).map(({ path, from, to, line, change }, i) => {
      const removed = change === "removed";
      const where = (removed ? (zh ? "基线 " : "Baseline ") : "") + path + ":" + line;
      return <button key={i} type="button" data-testid="review-site" data-change={change} title={`${from} → ${to}\n${where}`}
        disabled={removed} onClick={() => onPreview(path, line)}>
        {change && <b>{changeLabels[language][change]}</b>}
        <span>{incoming ? from : to}</span>
        <small>{removed && (zh ? "基线 " : "Old ")}L{line}</small>
      </button>;
    })}
    {group.length > limit && <button type="button" onClick={() => setLimit(n => n+30)}>{zh ? "更多调用" : "More sites"}</button>}
  </div>;
}

function Changes({ node, language, onChange, onFocus, onPreview, review, locked }: Props & { locked: boolean }) {
  const { files, partial } = review;
  const zh = language === "zh";
  const [limit, setLimit] = useState(12);
  const data = node.snapshot!;
  const markdown = isMarkdownStructure(data, node.domain);
  const base = node.baseline ?? data;
  const rows = files.flatMap(f => (f.members.length ? f.members : [undefined]).map(member => ({
    path: f.path, change: member?.change ?? f.change, member,
  })));
  return <div className="review-baseline" data-testid="review-baseline">
    <div className="structure-row">
      <IconDiff className="size-4" />
      <strong title={new Date(base.capturedAt).toLocaleString(language)}>{zh ? "基线" : "Baseline"} · {time(base.capturedAt, language)}</strong>
      <IconArrowRight className="size-3.5" />
      <span>{partial ? (zh ? "索引不完整，暂停比较与测试" : "Partial index. Comparison and tests paused.")
        : files.length ? (zh ? `${files.length} 个文件变化` : `${files.length} files changed`)
        : node.baseline?.revision === data.revision ? (zh ? "与基线一致" : "Matches baseline")
        : node.baseline ? (zh ? "项目配置变化" : "Project settings changed")
        : (zh ? "源码改动后，重新扫描即可比较" : "Rescan after editing to compare changes")}</span>
      {node.baseline && <button type="button" disabled={locked || !!data.skipped || data.truncated}
        data-testid="review-rebase" onClick={() => onChange({ baseline: undefined })}>
        {zh ? "以当前快照为基线" : "Use current as baseline"}
      </button>}
    </div>
    {rows.length > 0 && <div className="review-changes">
      {rows.slice(0, limit).map(({ member, path, change }, i) => <button type="button" key={i} disabled={locked || change === "removed"}
        title={path} data-change={change} data-testid="review-change" onClick={() => member?.focus !== undefined
          ? onFocus(member.focus, member.method) : onPreview(path)}>
        <b>{changeLabels[language][change]}</b>
        <span>{member ? (markdown ? `${member.type} · ${member.method}` : `${member.type}.${member.method}()`) : fileName(path)}</span>
        {member && <small>L{member.line}</small>}
      </button>)}
      {rows.length > limit && <button type="button" onClick={() => setLimit(n => n+20)}>+{rows.length - limit}</button>}
    </div>}
  </div>;
}

export default function CanvasStructureReview(props: Props) {
  const { node, language, workspace, onBusy, onChange, onPreview, scanning } = props;
  const data = node.snapshot!;
  const markdown = isMarkdownStructure(data, node.domain);
  const gdscript = isGdscriptStructure(data, node.domain);
  const typescript = isTypescriptStructure(data, node.domain);
  const zh = language === "zh";
  const { review } = props;
  const { type, line, sites, related, stale, partial, outcomes, targets, affectedDocs, brokenLinks } = review;
  const expected = new Map(related.filter(r => r.test.eligible).map(r => [r.test.name, r.test.count]));
  const { stage, run, prepare, details, error, cancel } = useCanvasEditMode({
    workspace, path: node.path, domain: node.domain ?? data.domain, runner: data.editor, scope: data.scope,
    revision: data.revision, expected, onBusy, onReport: report => onChange({ report }),
  });
  const locked = scanning || stage !== "idle";
  const prompt = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (stage === "confirm") prompt.current?.scrollIntoView({ block: "nearest" });
  }, [stage]);
  const eligible = [...expected.keys()];
  const [pickLimit, setPickLimit] = useState(type ? 6 : 12);
  const [checked, setChecked] = useState(() => new Set(eligible.length <= MAX_EDITMODE_METHODS ? eligible : []));
  const names = eligible.filter(n => checked.has(n));
  const selected = type && data.files[type.file].path;
  const count = names.reduce((total, n) => total + expected.get(n)!, 0);
  const total = related.reduce((total, r) => total + r.test.count, 0);
  if (!data.revision) return <div className="structure-message">
    {zh ? "请重新扫描一次，为旧画布建立比较基线。" : "Rescan this older board to establish a baseline."}</div>;
  const visibleBroken = type && node.focus !== undefined ? brokenLinks.filter(b => b.source === node.focus) : brokenLinks;
  return <div className="structure-review" data-testid="structure-review">
    <Changes {...props} locked={locked} />
    {markdown && affectedDocs.length > 0 && <section className="review-tests" data-testid="review-affected-docs">
      <div className="structure-row">
        <IconDiff className="size-4" />
        <strong>{zh ? `疑似过期文档 · ${affectedDocs.length} 篇` : `Potentially stale docs · ${affectedDocs.length}`}</strong>
        <small>{zh ? "关联源码或文档自基线后已变更" : "Linked code or docs changed since baseline"}</small>
        {props.onHandOffToChat && <button type="button" className="review-run" data-testid="review-handoff-stale-docs"
          onClick={() => {
            const payload = buildStaleDocsHandoff(node, language, review);
            if (payload) props.onHandOffToChat?.(payload);
          }}>{zh ? "交给主对话同步文档" : "Sync docs in chat"}</button>}
      </div>
      <div className="review-cases">
        {affectedDocs.map(doc => <div className="review-case" key={doc.id}>
          <div>
            <button type="button" onClick={() => props.onFocus(doc.id)} title={doc.path}>
              <span>{doc.name}</span><small>{fileName(doc.path)}</small>
            </button>
            <small>{doc.reasons.slice(0, 3).map(r => `${fileName(r.target)}:${r.line}`).join(", ")}</small>
          </div>
        </div>)}
      </div>
    </section>}
    {markdown && visibleBroken.length > 0 && <section className="review-tests" data-testid="review-broken-links">
      <div className="structure-row">
        <IconClose className="size-4" />
        <strong>{zh ? `断链体检 · ${visibleBroken.length} 处` : `Broken links · ${visibleBroken.length}`}</strong>
        {props.onHandOffToChat && <button type="button" className="review-run" data-testid="review-handoff-broken-links"
          onClick={() => {
            const payload = buildBrokenLinksHandoff(node, language, review);
            if (payload) props.onHandOffToChat?.(payload);
          }}>{zh ? "交给主对话修复断链" : "Fix links in chat"}</button>}
      </div>
      <div className="review-cases">
        {visibleBroken.slice(0, 30).map((b, idx) => {
          const srcPath = data.files[data.types[b.source].file].path;
          return <div className="review-case" key={idx} data-outcome="failed">
            <div>
              <button type="button" title={`${srcPath}:${b.line} → ${b.target}`} onClick={() => onPreview(srcPath, b.line)}>
                <span>{fileName(srcPath)} · L{b.line}</span>
                <small>→ {b.target}</small>
              </button>
              <b>{brokenReasonLabels[language][b.reason]}</b>
            </div>
          </div>;
        })}
      </div>
    </section>}
    {!markdown && targets.length > 0 && <div className={type ? "review-picks compact" : "review-picks"} data-testid="review-picks">
      <small>{type ? (zh ? "聚焦方法" : "Focus method") :
        (zh ? `${targets.length} 个方法 · 按直接调用它们的测试方法数排序` : `${targets.length} methods · Ranked by direct test methods`)}</small>
      <div>{targets.slice(0, pickLimit).map(t => <button key={t.focus + "." + t.method} type="button"
        disabled={locked} title={data.files[data.types[t.focus].file].path} onClick={() => props.onFocus(t.focus, t.method)}>
        <span>{!type && <small>{typeName(data.types[t.focus])}</small>}<strong>{t.method}()</strong></span>
        <b title={zh ? "关联测试方法数" : "Related test methods"}><IconTestTube className="size-3.5" />{t.count}</b>
      </button>)}</div>
      {targets.length > pickLimit && <button type="button" onClick={() => setPickLimit(l => l + 12)}>
        {zh ? "更多方法" : "More methods"}</button>}
    </div>}
    {!type || !selected ? <div className="structure-message">
      {markdown ? (zh ? "搜索一个文档或章节，或点击上方变更，查看出入链与断链。" : "Search for a doc or heading, or pick a change above to inspect links.")
        : (zh ? "搜索一个类型或方法，或点击上方改动，查看调用方和相关测试。" : "Search for a type or method, or select a change above to inspect callers and tests.")}
    </div> : <>
      <div className="review-path" data-testid="review-path">
        <CallSites {...{ language, sites, onPreview, markdown }} incoming />
        <IconArrowRight className="size-5" aria-hidden="true" style={{ visibility: sites.some(s => s.incoming) ? "visible" : "hidden" }} />
        <button type="button" className="review-origin" data-testid="review-definition" title={`${selected}:${line}`}
          onClick={() => onPreview(selected, line)}>
          <small>{node.method ? typeName(type) : type.namespace || (markdown ? (type.kind === "code" ? (zh ? "代码文件" : "code") : (zh ? "文档" : "doc")) : type.kind)}</small>
          <strong>{node.method ? (markdown ? node.method : node.method + "()") : typeName(type)}</strong>
          <span><IconFileCode className="size-3.5" />{fileName(selected)}:{line}</span>
        </button>
        <IconArrowRight className="size-5" aria-hidden="true" style={{ visibility: sites.some(s => !s.incoming) ? "visible" : "hidden" }} />
        <CallSites {...{ language, sites, onPreview, markdown }} incoming={false} />
      </div>
      {!markdown && <section className="review-tests" data-testid="review-tests">
        <div className="structure-row">
          <IconTestTube className="size-4" />
          <strong>{zh ? "关联测试" : "Related tests"} · {related.length}
            {total !== related.length && (zh ? ` 个方法 / ${total} 个用例` : ` methods / ${total} cases`)}</strong>
          {node.report && related.length > review.pendingMethods ? <span data-testid="review-status" className="review-status"
            data-outcome={stale ? "stale" : outcomes.includes("failed") ? "failed" : review.failures === 0 ? "passed" : undefined} role="status">
            {stale ? (zh ? "代码已变化，旧结果已过期" : "Code changed · Stale results") :
              outcomeSummary(outcomes, language, review.pendingMethods)}
            {" · "}{time(node.report.finishedAt, language)}
          </span> : <small>{zh ? "根据源码中的直接调用推断" : "Inferred from direct calls"}</small>}
          {stage === "idle" && eligible.length > 0 && <button type="button" className="review-run" data-testid="review-run"
            disabled={!workspace || !names.length || partial || scanning} onClick={() => prepare(names)}>
            <IconRunTests className="size-3.5" />{zh ? `运行 ${count} 项` : `Run ${count}`}
          </button>}
          {props.onHandOffToChat && related.some(r => r.test.result === "failed") && (
            <button type="button" className="review-run" data-testid="review-handoff-fix"
              onClick={() => {
                const payload = buildReviewFixHandoff(node, language, review, details);
                if (payload) props.onHandOffToChat?.(payload);
              }}>{zh ? "交给主对话修复" : "Fix in chat"}</button>
          )}
          {(stage === "checking" || stage === "running") && <>
            <span role="status" className="review-running"><IconRunTests className="size-3.5" />
              {stage === "checking" ? (zh ? "检查权限…" : "Checking permissions…") : (zh ? "引擎测试中…" : "Running in Editor…")}</span>
            <button type="button" data-testid="review-stop" onClick={cancel}><IconStop className="size-3" />{zh ? "取消" : "Cancel"}</button>
          </>}
        </div>
        {error && <p role="alert" className="structure-warning">{editModeError(error, zh)}</p>}
        {!related.length && <p className="review-note">{zh ? "扫描范围内没有发现直接调用它的测试。间接调用、反射和动态绑定可能遗漏。"
          : "No direct test calls in this scope. Indirect calls, reflection and dynamic dispatch can be missed."}</p>}
        {related.length > 0 && <div className="review-cases">
          {related.map(({ path, line, test }) => <div className="review-case" data-testid="review-case" key={test.name} data-outcome={test.result}>
            <div>
              {test.eligible && <input type="checkbox" checked={checked.has(test.name)} aria-label={test.name}
                disabled={locked || (names.length >= MAX_EDITMODE_METHODS && !checked.has(test.name))}
                onChange={e => {
                  const next = new Set(checked);
                  if (e.currentTarget.checked) next.add(test.name);
                  else next.delete(test.name);
                  setChecked(next);
                }} />}
              <button type="button" data-testid="review-test-source" title={`${test.name}\n${path}:${line}`} onClick={() => onPreview(path, line)}>
                <span>{test.method}</span>{test.count > 1 && <b>× {test.count}</b>}<small>{fileName(path)} · L{line}</small>
              </button>
              <b title={test.outcomes.length > 1 ? outcomeSummary(test.outcomes, language) : undefined}>
                {test.result === "passed" && <IconCheck className="size-3.5" />}{test.result === "failed" && <IconClose className="size-3.5" />}
                {outcomeLabels[language][test.result]}
                {test.outcomes.length > 1 && ` ${test.outcomes.filter(s => s === test.result).length}/${test.count}`}</b>
            </div>
            {test.result === "failed" && (details[test.name] || (!stale && node.report?.summaries?.[test.name])) &&
              <pre data-testid="review-failure">{details[test.name] || node.report?.summaries?.[test.name]}</pre>}
          </div>)}
        </div>}
        {stage === "confirm" && <div ref={prompt} className="review-approval" data-testid="review-confirmation" role="group">
          <strong>{data.editor}{typescript || gdscript ? "" : " · EditMode"} · {zh ? `运行所选 ${count} 项测试？` : `Run ${count} selected tests?`}</strong>
          <p>{typescript
            ? (zh ? "将在当前工作区运行所选测试文件与用例。测试代码可能写入文件或更新缓存。"
              : "Runs the selected test files and cases in this workspace. Tests may write files or update caches.")
            : gdscript
              ? (zh ? "将以无头模式（godot --headless）运行所选 GUT / GdUnit4 测试。测试代码可能写入临时文件或更新缓存。"
                : "Runs selected GUT / GdUnit4 tests via godot --headless. Tests may write temporary files or update caches.")
            : (zh ? "将以批处理方式打开下方项目，执行项目代码和测试，可能更新缓存或写入项目文件。请先关闭该项目的编辑器。"
              : "Batch mode runs project and test code, which may update caches or write files. Close this project's Editor first.")}</p>
          <code>{workspace}</code>
          <div>{names.map(n => <code key={n}>{n}{expected.get(n)! > 1 && ` × ${expected.get(n)}`}</code>)}</div>
          <div className="structure-row">
            <button type="button" data-testid="review-cancel" onClick={cancel}>{zh ? "取消" : "Cancel"}</button>
            <button type="button" data-testid="review-confirm" className="review-run" onClick={run}>
              <IconRunTests className="size-3.5" />{zh ? "确认运行" : "Confirm run"}</button>
          </div>
        </div>}
        {related.length > 0 && stage === "idle" && <p className="review-note">
          {gdscript ? (isRunnableGodotEditor(data.editor)
              ? `${data.editor} · ${zh ? "仅保留最近一次运行记录与失败摘要" : "Most recent run & failure summaries only"}`
              : (zh ? "已在源码中发现关联的 GUT / GdUnit4 测试。安装 GUT 或 GdUnit4 插件后可直接在此运行。"
                : "Discovered GUT / GdUnit4 tests in source. Install GUT or GdUnit4 addon to run them here."))
            : typescript ? (!data.editor ? (zh ? "未检测到本地测试运行器（需 Vitest / Jest 或 node:test）。" : "No local test runner found (Vitest, Jest, or node:test).")
              : `${data.editor} · ${zh ? "仅保留最近一次运行记录与失败摘要" : "Most recent run & failure summaries only"}`)
            : !data.editor ? (zh ? "请打开 Unity 或团结引擎项目根目录才能运行。" : "Open a Unity or Tuanjie project root to run tests.")
            : eligible.length !== related.length ? (zh ? "仅支持 Editor 或 EditMode 目录下可唯一定位且用例数明确的测试。" : "Only unique Editor or EditMode tests with a known case count can run here.")
            : eligible.length > MAX_EDITMODE_METHODS ? (zh ? `每次最多选 ${MAX_EDITMODE_METHODS} 个方法` : `Select up to ${MAX_EDITMODE_METHODS} test methods`)
            : `${data.editor} · EditMode · ${zh ? "仅保留最近一次运行记录与失败摘要" : "Most recent run & failure summaries only"}`}
        </p>}
      </section>}
    </>}
  </div>;
}
