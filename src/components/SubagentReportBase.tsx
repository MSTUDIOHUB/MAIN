import { useState, type ReactNode } from "react";
import type { SubagentRunRecord } from "../lib/subagents";
import { IconCheck } from "./Icons";
import DocumentReaderBase from "./DocumentReaderBase";

type View = "report" | "findings" | "adopted";

export default function SubagentReportBase({ run, summary, tabs, notice, zh, renderMarkdown }: {
  run: SubagentRunRecord;
  summary: string;
  tabs: ReactNode;
  notice: ReactNode;
  zh: boolean;
  renderMarkdown: (content: string, baseFontSize: number) => ReactNode;
}) {
  const [view, setView] = useState<View>(run.findings.length > 1 || !summary ? "findings" : "report");
  const adopted = run.findings.filter(item => item.ref && run.adoptedFindingRefs.includes(item.ref));
  const findings = view === "adopted" ? adopted : run.findings;
  const fullText = summary || run.findings.map(item => item.statement).join("\n\n");
  const canSwitch = run.findings.length > 1 || (run.findings.length === 1 && !!summary && summary.trim() !== run.findings[0].statement.trim());

  return (
    <DocumentReaderBase kind="subagent" title={run.name} subtitle={zh ? "任务报告" : "Report"} text={fullText} zh={zh}
      toolbar={actions => <div className="sa-toolbar">{tabs}{actions}</div>}
      renderDocument={expanded => {
        const size = expanded ? 15 : 13.5;
        return (
          <>
            {notice}
            {canSwitch && <div className="sa-switch">
              {!!summary && <button type="button" aria-pressed={view === "report"} onClick={() => setView("report")}>{zh ? "原文" : "Full report"}</button>}
              <button type="button" aria-pressed={view === "findings"} onClick={() => setView("findings")}>{zh ? "发现" : "Findings"} {run.findings.length}</button>
              {!!adopted.length && <button type="button" aria-pressed={view === "adopted"} onClick={() => setView("adopted")}>{zh ? "已采纳" : "Adopted"} {adopted.length}</button>}
            </div>}
            {view === "report" ? renderMarkdown(summary, size) :
              findings.map((item, i) => <section key={item.ref || i} className="sa-finding">
                <div className="sa-line">
                  {item.ref && <b>{item.ref}</b>}
                  {item.severity === "blocking" && <span className="sa-danger">{zh ? "阻塞" : "Blocking"}</span>}
                  {adopted.includes(item) && <span className="sa-state" data-status="completed"><IconCheck className="size-4" />{zh ? "已采纳" : "Adopted"}</span>}
                </div>
                {renderMarkdown(item.statement, size)}
                {!!item.paths.length && <div className="sa-related">
                  {item.paths.map(path => <span key={path} title={path}>{path.split("/").pop()}</span>)}
                </div>}
              </section>)}
          </>
        );
      }}
    />
  );
}
