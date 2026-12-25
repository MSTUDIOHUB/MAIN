import type { ReactNode } from "react";
import type { SubagentRunRecord } from "../lib/subagents";
import MarkdownRenderer from "./MarkdownRenderer";
import SubagentReportBase from "./SubagentReportBase";

export default function SubagentReport({ run, summary, tabs, notice, zh }: {
  run: SubagentRunRecord;
  summary: string;
  tabs: ReactNode;
  notice: ReactNode;
  zh: boolean;
}) {
  return (
    <SubagentReportBase
      run={run}
      summary={summary}
      tabs={tabs}
      notice={notice}
      zh={zh}
      renderMarkdown={(content, size) => (
        <MarkdownRenderer content={content} presentation="assistant_update" baseFontSize={size} />
      )}
    />
  );
}
