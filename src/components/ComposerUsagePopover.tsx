import type { ReactNode } from "react";
import type { summarizeTurnProviderUsage } from "../lib/providerTokenUsage";
import "./ComposerUsagePopover.css";

interface UsageMeterProps {
  label: string;
  percent: number | null;
  percentTestId: string;
  children: ReactNode;
}

export function UsageMeter({ label, percent, percentTestId, children }: UsageMeterProps) {
  const level = percent === null ? "unknown" : percent > 90 ? "danger" : percent >= 75 ? "warn" : undefined;
  return (
    <div className="composer-usage-column" data-level={level}>
      <div className="composer-usage-head">
        <span>{label}</span>
        <strong data-testid={percentTestId}>
          {percent === null ? "—" : `${Math.round(percent * 10) / 10}%`}
        </strong>
      </div>
      <div className="composer-usage-bar" aria-hidden="true">
        {percent !== null && <div style={{ width: `${percent}%` }} />}
      </div>
      <div className="composer-usage-value">{children}</div>
    </div>
  );
}

interface CloudUsageProps {
  en: boolean;
  estimate: number;
  hasTurn: boolean;
  usage: ReturnType<typeof summarizeTurnProviderUsage>;
}

// The cloud profile has no configured context ceiling. The estimate and the
// sum of provider receipts are independent counts, not parts of one budget.
export function CloudUsage({ en, estimate, hasTurn, usage }: CloudUsageProps) {
  const format = (value: number) => value.toLocaleString(en ? "en-US" : "zh-CN");
  const partial = en ? "Partial" : "部分";
  const missing = usage.pending ? (en ? "Pending" : "等待回报") : hasTurn ? (en ? "Unavailable" : "未提供") : "—";
  const completeCache = usage.cacheReports === usage.reported;
  const notes: string[] = [];
  if (usage.pending) notes.push(en ? `${usage.pending} requests pending` : `${usage.pending} 次请求等待回报`);
  if (usage.unreported) notes.push(en ? `${usage.unreported} requests without usage` : `${usage.unreported} 次请求未回报用量`);
  if (usage.restored) notes.push(en ? "Restored usage covers saved responses" : "恢复的用量仅含已保存的响应");

  return (
    <>
      <div className="composer-usage-column is-cloud" data-testid="composer-context-estimate">
        <div className="composer-usage-head">{en ? "Est. context" : "预估上下文"}</div>
        <div className="composer-usage-total"><strong>≈{format(estimate)}</strong> tokens</div>
      </div>
      <div className="composer-usage-column is-cloud" data-testid="composer-turn-api-usage">
        <div className="composer-usage-head">
          {en ? "Turn API" : "本轮 API"}
          {!!usage.reported && (usage.unreported > 0 || usage.restored) && <small>{partial}</small>}
        </div>
        <div className="composer-usage-total">
          {usage.reported ? <><strong>{format(usage.totalTokens)}</strong> tokens</> : missing}
        </div>
      </div>
      {(usage.reported > 0 || notes.length > 0) && (
        <div data-testid="composer-turn-api-usage-details" className="composer-usage-details">
          {usage.reported > 0 && (
            <>
              <div>{en ? "Input" : "输入"} <b>{format(usage.inputTokens)}</b></div>
              <div>{en ? "Output" : "输出"} <b>{format(usage.outputTokens)}</b></div>
            </>
          )}
          {usage.cacheReports > 0 && (
            <>
              <div>{en ? "Cached input" : "缓存命中输入"} <b>{format(usage.cachedInputTokens)}</b></div>
              {completeCache
                ? <div>{en ? "Uncached input" : "缓存未命中输入"} <b>{format(usage.inputTokens - usage.cachedInputTokens)}</b></div>
                : <div>{en ? "Partial cache data" : "部分缓存数据"}</div>}
            </>
          )}
          {notes.map(line => <span key={line}>{line}</span>)}
        </div>
      )}
    </>
  );
}
