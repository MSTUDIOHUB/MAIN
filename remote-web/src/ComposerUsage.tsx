import { IconGauge } from "../../src/components/Icons";
import { estimateDraftTokens } from "../../src/lib/tokenEstimation";
import { iconLabel } from "./iconLabel";
import type { RemoteUsage } from "./protocol";

interface UsageProps {
  usage: RemoteUsage;
  modelId?: string;
  text: string;
  imageCount: number;
  zh: boolean;
  open: boolean;
  toggle: () => void;
}

export function ComposerUsage({ usage, modelId, text, imageCount, zh, open, toggle }: UsageProps) {
  const { contextLimit, historyTokens, api, profile } = usage;
  const cloud = modelId === "local" ? false : modelId?.startsWith("cloud:") || profile === "cloud";
  const label = cloud ? (zh ? "云端 Token 用量" : "Cloud token usage") : (zh ? "本地上下文用量" : "Local context usage");
  const tokens = historyTokens + estimateDraftTokens(text, imageCount);
  const percent = contextLimit > 0 ? Math.min(100, Math.round(tokens / contextLimit * 1000) / 10) : 0;
  const stroke = percent > 90 ? "var(--red)" : percent >= 75 ? "var(--amber)" : "currentColor";
  const format = (n: number) => n.toLocaleString(zh ? "zh-CN" : "en-US");
  const partial = zh ? "（部分）" : " (partial)";
  const apiValue = api?.reported ? format(api.totalTokens) + " tokens" + (api.unreported || api.restored ? partial : "")
    : api?.pending ? (zh ? "等待回报" : "waiting for usage") : api ? (zh ? "未提供" : "unavailable") : "—";
  const tooltipId = cloud ? "composer-cloud-usage-tooltip" : "composer-local-context-tooltip";
  return <>
    <button className="panel-tab-icon-button" {...iconLabel(label)} aria-expanded={open}
      data-testid={cloud ? "composer-cloud-usage-trigger" : "composer-local-context-usage"}
      aria-describedby={open ? tooltipId : undefined} onClick={toggle}>
      {cloud ? <IconGauge className="icon" /> : <svg viewBox="0 0 16 16" className="icon" fill="none" strokeWidth="2" aria-hidden>
        <circle cx="8" cy="8" r="6" stroke="var(--surface-text-subtle)" strokeOpacity=".85" />
        <circle cx="8" cy="8" r="6" stroke={stroke} pathLength="100" strokeDasharray="100"
          strokeDashoffset={100 - percent} strokeLinecap="round" transform="rotate(-90 8 8)" />
      </svg>}
    </button>
    <span className="composer-divider" aria-hidden />
    {open && <div role="tooltip" className="composer-popup composer-usage" id={tooltipId} data-testid={tooltipId}>
      <div data-testid="composer-context-estimate">
        <span>{zh ? "预估上下文消耗" : "Estimated context"}</span>
        <strong>{cloud ? "~" + format(tokens) + " tokens" : percent.toFixed(1) + "%"}</strong>
      </div>
      {!cloud ? <div>~{format(tokens)} / {format(contextLimit)} tokens</div> : <>
        <div data-testid="composer-turn-api-usage">
          <span>{zh ? "本轮 API 已回报" : "Turn API reported"}</span><strong>{apiValue}</strong>
        </div>
        {api && <>
          {!!api.reported && <>
            <div>{zh ? "输入 " : "Input "}{format(api.inputTokens)} · {zh ? "输出 " : "Output "}{format(api.outputTokens)}</div>
            {!!api.cacheReports && <div>{zh ? "缓存命中输入 " : "Cached input "}{format(api.cachedInputTokens)}
              {api.cacheReports !== api.reported && partial}</div>}
            {api.cacheReports === api.reported && <div>{zh ? "缓存未命中输入 " : "Uncached input "}
              {format(api.inputTokens - api.cachedInputTokens)}</div>}
          </>}
          {!!api.pending && <div>{api.pending}{zh ? " 次请求等待回报" : " requests pending"}</div>}
          {!!api.unreported && <div>{api.unreported}{zh ? " 次请求未回报用量" : " requests without usage"}</div>}
          {api.restored && <div>{zh ? "恢复的用量覆盖已保存的模型响应" : "Restored usage covers saved model responses"}</div>}
        </>}
      </>}
    </div>}
  </>;
}
