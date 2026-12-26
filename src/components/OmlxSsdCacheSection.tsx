import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconRefresh, IconTrash } from "./Icons";
import {
  clearOmlxSsdCache,
  fetchOmlxSsdCacheStats,
  formatOmlxCacheBytes,
  type OmlxSsdCacheErrorKind,
  type OmlxSsdCacheStats,
} from "../lib/omlxSsdCache";
import "./ComposerUsagePopover.css";

interface OmlxSsdCacheSectionProps {
  endpoint: string;
  apiKey: string;
  language: "zh" | "en";
  themeMode: "light" | "dark" | "black";
  composerRunActive: boolean;
  isConfirming: boolean;
  isClearing: boolean;
  onConfirmingChange: (confirming: boolean) => void;
  onClearingChange: (clearing: boolean) => void;
  onRequestPin: () => void;
  onFocusTransitionStart: () => void;
  clearButtonRef: React.RefObject<HTMLButtonElement | null>;
}

interface CacheFeedback {
  type: "success" | "error";
  text: string;
}

function formatActionError(
  kind: OmlxSsdCacheErrorKind,
  detail: string | undefined,
  en: boolean,
): string {
  switch (kind) {
    case "unauthorized":
      return en
        ? "Main oMLX API key required. Update it in Local Model settings."
        : "需要 oMLX 主 API Key，请在本地模型设置中填写。";
    case "busy":
      return detail
        ? (en ? `oMLX is busy: ${detail}` : `oMLX 正忙：${detail}`)
        : (en ? "Model is busy; wait for active requests to finish." : "模型正忙，请等待当前请求完成后重试。");
    case "unsupported":
      return en
        ? "This oMLX server does not support SSD cache clearing."
        : "当前 oMLX 服务不支持删除硬盘缓存接口。";
    case "invalid_endpoint":
      return en
        ? "Invalid oMLX endpoint URL."
        : "oMLX 服务地址无效。";
    case "unreachable":
      return detail && detail !== "aborted"
        ? (en ? `Cannot reach oMLX: ${detail}` : `无法连接 oMLX：${detail}`)
        : (en ? "Cannot reach oMLX server." : "无法连接 oMLX 服务。");
    default:
      return detail
        ? (en ? `Failed to clear cache: ${detail}` : `删除缓存失败：${detail}`)
        : (en ? "Failed to clear SSD cache." : "删除硬盘缓存失败。");
  }
}

export default function OmlxSsdCacheSection({
  endpoint,
  apiKey,
  language,
  composerRunActive,
  isConfirming,
  isClearing,
  onConfirmingChange,
  onClearingChange,
  onRequestPin,
  onFocusTransitionStart,
  clearButtonRef,
}: OmlxSsdCacheSectionProps) {
  const en = language === "en";
  const [stats, setStats] = useState<OmlxSsdCacheStats | null>(null);
  const [statsError, setStatsError] = useState<OmlxSsdCacheErrorKind | null>(null);
  const [isLoadingStats, setIsLoadingStats] = useState(false);
  const [feedback, setFeedback] = useState<CacheFeedback | null>(null);

  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const clearRef = useRef<AbortController | null>(null);
  const runActive = useRef(composerRunActive);
  useLayoutEffect(() => { runActive.current = composerRunActive; }, [composerRunActive]);

  useLayoutEffect(() => {
    setStats(null);
    setStatsError(null);
    setFeedback(null);
    return () => {
      requestSeqRef.current++;
      abortRef.current?.abort();
      clearRef.current?.abort();
      clearRef.current = null;
    };
  }, [endpoint, apiKey]);

  const loadStats = useCallback(async () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setIsLoadingStats(true);
    try {
      const result = await fetchOmlxSsdCacheStats(
        { endpoint, apiKey },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || requestSeqRef.current !== seq) return null;
      if (result.ok) {
        setStats(result.stats);
        setStatsError(null);
        return result.stats;
      }
      setStats(null);
      setStatsError(result.kind);
      return null;
    } finally {
      if (!controller.signal.aborted && requestSeqRef.current === seq) {
        setIsLoadingStats(false);
      }
    }
  }, [endpoint, apiKey]);

  useEffect(() => { void loadStats(); }, [loadStats]);

  useEffect(() => {
    if (isConfirming) {
      cancelButtonRef.current?.focus();
    }
  }, [isConfirming]);

  const serverBusy = (stats?.activeRequests ?? 0) > 0 || (stats?.waitingRequests ?? 0) > 0;
  const isBusy = composerRunActive || serverBusy;
  const clearDisabled = isClearing || isLoadingStats || isBusy || !stats || stats.unavailable;

  const usagePercent =
    stats && stats.diskMaxBytes && stats.diskMaxBytes > 0
      ? Math.min(100, (stats.totalSizeBytes / stats.diskMaxBytes) * 100)
      : null;

  let usageLabel: string;
  if (isLoadingStats && !stats && !statsError) {
    usageLabel = en ? "Loading..." : "读取中…";
  } else if (stats?.unavailable) {
    usageLabel = en ? "Disabled" : "未启用";
  } else if (stats) {
    usageLabel = stats.diskMaxBytes
      ? `${formatOmlxCacheBytes(stats.totalSizeBytes)} / ${formatOmlxCacheBytes(stats.diskMaxBytes)}`
      : formatOmlxCacheBytes(stats.totalSizeBytes);
  } else if (statsError === "unauthorized") {
    usageLabel = en ? "Main API key required" : "需主 API Key";
  } else {
    usageLabel = en ? "Unavailable" : "未获取";
  }

  let barStateClass = "";
  if (usagePercent !== null) {
    if (usagePercent > 90) barStateClass = " is-danger";
    else if (usagePercent >= 75) barStateClass = " is-warn";
  }

  const handleOpenConfirm = () => {
    onRequestPin();
    onFocusTransitionStart();
    setFeedback(null);
    onConfirmingChange(true);
  };

  const handleCancelConfirm = () => {
    onFocusTransitionStart();
    onConfirmingChange(false);
    requestAnimationFrame(() => clearButtonRef.current?.focus());
  };

  const handleConfirmClear = async () => {
    if (clearDisabled || !isConfirming || clearRef.current) return;
    const controller = new AbortController();
    clearRef.current = controller;
    const current = () => clearRef.current === controller && !controller.signal.aborted;
    onRequestPin();
    onFocusTransitionStart();
    onConfirmingChange(false);
    onClearingChange(true);
    setFeedback(null);

    try {
      const before = await loadStats();
      if (!current()) return;
      if (!before || before.unavailable || before.ssdCacheDir !== stats.ssdCacheDir) {
        setFeedback({ type: "error", text: en
          ? "Cache status changed or could not be verified. Refresh before clearing."
          : "缓存目录已变化或状态无法确认，请刷新后再删除。" });
        return;
      }
      if (runActive.current || before.activeRequests || before.waitingRequests) {
        setFeedback({ type: "error", text: formatActionError("busy", undefined, en) });
        return;
      }
      const beforeBytes = before.totalSizeBytes;
      const result = await clearOmlxSsdCache({ endpoint, apiKey }, { signal: controller.signal });
      if (!current()) return;
      if (result.ok) {
        const refreshed = await loadStats();
        if (!current()) return;
        const afterBytes = refreshed?.ssdCacheDir === before.ssdCacheDir ? refreshed.totalSizeBytes : null;
        const freedBytes =
          afterBytes !== null && beforeBytes > afterBytes
            ? beforeBytes - afterBytes
            : null;
        const count = result.totalDeleted;
        const parts: string[] = [];
        if (freedBytes !== null) {
          parts.push(
            en
              ? `freed ${formatOmlxCacheBytes(freedBytes)}`
              : `释放 ${formatOmlxCacheBytes(freedBytes)}`,
          );
        }
        if (count !== null) {
          parts.push(
            en
              ? `${count} files removed`
              : `清理 ${count} 个文件`,
          );
        }
        setFeedback({
          type: "success",
          text:
            parts.length > 0
              ? (en ? `SSD cache cleared (${parts.join(", ")}).` : `已清空硬盘缓存（${parts.join("，")}）。`)
              : (en ? "SSD cache cleared." : "已清空硬盘缓存。"),
        });
      } else {
        setFeedback({
          type: "error",
          text: formatActionError(result.kind, result.detail, en),
        });
      }
    } finally {
      if (current()) {
        clearRef.current = null;
        onClearingChange(false);
        const seq = requestSeqRef.current;
        requestAnimationFrame(() => {
          if (seq !== requestSeqRef.current) return;
          const active = document.activeElement;
          if (!active || active === document.body) {
            clearButtonRef.current?.focus();
          }
        });
      }
    }
  };

  return (
    <div className="composer-usage-cache">
      <div className="composer-usage-cache-head">
        <span className="composer-usage-label shrink-0">
          {en ? "oMLX SSD cache" : "oMLX 硬盘缓存"}
        </span>
        <div className="composer-usage-cache-value-wrap">
          <span
            data-testid="composer-omlx-cache-usage"
            className="composer-usage-value truncate"
          >
            {usageLabel}
          </span>
          <button
            type="button"
            data-testid="composer-omlx-refresh-cache-button"
            aria-label={en ? "Refresh oMLX SSD cache status" : "刷新 oMLX 硬盘缓存状态"}
            title={en ? "Refresh" : "刷新"}
            disabled={isLoadingStats || isClearing}
            onClick={() => {
              onRequestPin();
              setFeedback(null);
              void loadStats();
            }}
            className="panel-tab-icon-button flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] p-0 transition-colors disabled:cursor-not-allowed disabled:opacity-45"
          >
            <IconRefresh
              className={`h-3 w-3 ${isLoadingStats ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {stats && !stats.unavailable && (
        <div>
          {usagePercent !== null && (
            <div className="composer-usage-bar is-thin">
              <div
                className={`composer-usage-bar__fill${barStateClass}`}
                style={{ width: `${usagePercent}%` }}
              />
            </div>
          )}
          <div
            data-testid="composer-omlx-cache-meta"
            className="composer-usage-cache-meta"
          >
            {stats.totalNumFiles > 0
              ? (en
                  ? `${stats.totalNumFiles.toLocaleString("en-US")} cache files`
                  : `${stats.totalNumFiles.toLocaleString("zh-CN")} 个缓存文件`)
              : stats.totalSizeBytes === 0
                ? (en ? "No disk cache stored" : "当前无硬盘缓存")
                : null}
          </div>
        </div>
      )}

      <div className="composer-usage-cache-actions">
        {!isConfirming ? (
          <>
            <button
              ref={clearButtonRef}
              type="button"
              data-testid="composer-omlx-clear-cache-button"
              disabled={clearDisabled}
              onClick={handleOpenConfirm}
              className="composer-usage-danger-btn"
            >
              <IconTrash className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {isClearing
                  ? (en ? "Clearing..." : "正在删除…")
                  : (en ? "Clear SSD cache" : "删除硬盘缓存")}
              </span>
            </button>
            {isBusy && !isClearing && (
              <p className="composer-usage-note">
                {en
                  ? "Wait for active requests to finish before clearing."
                  : "模型运行中，等待请求完成后可删除"}
              </p>
            )}
          </>
        ) : (
          <div
            data-testid="composer-omlx-clear-cache-confirm"
            className="composer-usage-confirm"
          >
            <p className="composer-usage-confirm-text">
              {en ? "Clear oMLX SSD cache?" : "确认删除 oMLX 硬盘缓存？"}
            </p>
            <div className="composer-usage-confirm-actions">
              <button
                ref={cancelButtonRef}
                type="button"
                data-testid="composer-omlx-clear-cache-cancel-button"
                disabled={isClearing}
                onClick={handleCancelConfirm}
                className="composer-usage-confirm-cancel"
              >
                {en ? "Cancel" : "取消"}
              </button>
              <button
                type="button"
                data-testid="composer-omlx-clear-cache-confirm-button"
                disabled={clearDisabled}
                onClick={() => void handleConfirmClear()}
                className="composer-usage-confirm-submit"
              >
                {en ? "Confirm" : "确认删除"}
              </button>
            </div>
          </div>
        )}
      </div>

      {feedback && (
        <div
          data-testid="composer-omlx-cache-feedback"
          role={feedback.type === "error" ? "alert" : "status"}
          aria-live={feedback.type === "error" ? "assertive" : "polite"}
          className={`composer-usage-feedback${feedback.type === "error" ? " is-error" : ""}`}
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
}
