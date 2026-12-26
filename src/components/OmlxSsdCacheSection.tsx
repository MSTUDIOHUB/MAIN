import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconTrash } from "./Icons";
import { UsageMeter } from "./ComposerUsagePopover";
import {
  clearOmlxSsdCache,
  fetchOmlxSsdCacheStats,
  formatOmlxCacheBytes,
  type OmlxSsdCacheErrorKind,
  type OmlxSsdCacheStats,
} from "../lib/omlxSsdCache";

const CACHE_REFRESH_MS = 5_000;

interface OmlxSsdCacheSectionProps {
  endpoint: string;
  apiKey: string;
  language: "zh" | "en";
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
  type: "success" | "error" | "busy";
  text: string;
}

function cacheAmount(stats: OmlxSsdCacheStats) {
  const used = formatOmlxCacheBytes(stats.totalSizeBytes);
  if (!stats.diskMaxBytes) return <b>{used}</b>;
  const limit = formatOmlxCacheBytes(stats.diskMaxBytes);
  const unit = limit.slice(limit.lastIndexOf(" "));
  return <><b>{used.endsWith(unit) ? used.slice(0, -unit.length) : used}</b> / {limit}</>;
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
  const [feedback, setFeedback] = useState<CacheFeedback | null>(null);

  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const confirmedDir = useRef<string | null>(null);
  const statsRequest = useRef<{
    controller: AbortController;
    result: ReturnType<typeof fetchOmlxSsdCacheStats>;
  } | null>(null);
  const clearRef = useRef<AbortController | null>(null);
  const runActive = useRef(composerRunActive);
  useLayoutEffect(() => { runActive.current = composerRunActive; }, [composerRunActive]);

  const loadStats = useCallback(async () => {
    const controller = new AbortController();
    const result = fetchOmlxSsdCacheStats({ endpoint, apiKey }, { signal: controller.signal });
    statsRequest.current = { controller, result };
    const response = await result;
    // The native proxy can finish after a connection switch or dismissal.
    if (controller.signal.aborted) return null;
    statsRequest.current = null;
    if (!response.ok) {
      setStats(null);
      setStatsError(response.kind);
      return null;
    }
    setStats(response.stats);
    setStatsError(null);
    if (!response.stats.activeRequests && !response.stats.waitingRequests && !runActive.current) {
      setFeedback(previous => previous?.type === "busy" ? null : previous);
    }
    return response.stats;
  }, [endpoint, apiKey]);

  // The section is mounted only for an open local oMLX popover. Keep the
  // previous reading visible during a poll and never interrupt a clear.
  useLayoutEffect(() => {
    setStats(null);
    setStatsError(null);
    setFeedback(null);
    let closed = false;
    const poll = () => {
      if (!closed && !statsRequest.current && !clearRef.current) void loadStats();
    };
    // Defer past React's development-only mount/cleanup probe.
    queueMicrotask(poll);
    const timer = window.setInterval(poll, CACHE_REFRESH_MS);
    return () => {
      closed = true;
      window.clearInterval(timer);
      statsRequest.current?.controller.abort();
      statsRequest.current = null;
      clearRef.current?.abort();
      clearRef.current = null;
      confirmedDir.current = null;
    };
  }, [loadStats]);

  useEffect(() => {
    if (isConfirming) cancelButtonRef.current?.focus();
  }, [isConfirming]);

  const isBusy = composerRunActive || Boolean(stats?.activeRequests || stats?.waitingRequests);
  const isEmpty = stats?.totalSizeBytes === 0 && stats.totalNumFiles === 0;
  const clearDisabled = isClearing || isBusy || !stats || stats.unavailable || isEmpty;
  const directoryChanged = isConfirming && stats && stats.ssdCacheDir !== confirmedDir.current;
  const usagePercent = stats?.diskMaxBytes && !stats.unavailable
    ? Math.min(100, (stats.totalSizeBytes / stats.diskMaxBytes) * 100)
    : null;
  const clearLabel = en ? "Clear oMLX SSD cache" : "清空 oMLX 硬盘缓存";
  const busyLabel = en ? "Model busy" : "模型忙碌";
  const filesLabel = stats && !stats.unavailable
    ? (isEmpty ? (en ? "No cached files" : "无缓存文件")
      : stats.totalNumFiles ? `${stats.totalNumFiles.toLocaleString(en ? "en-US" : "zh-CN")} ${en ? "cache files" : "个缓存文件"}` : "")
    : "";

  const status = isClearing ? (en ? "Clearing…" : "清空中…")
    : stats?.unavailable ? (en ? "Disabled" : "未启用")
    : statsError === "unauthorized" ? (en ? "API key required" : "需主 API Key")
    : statsError ? (en ? "Unavailable" : "未获取")
    : !stats ? (en ? "Loading…" : "读取中…") : null;

  const handleOpenConfirm = () => {
    if (clearDisabled) return;
    // A poll may replace stats while the confirmation stays open.
    confirmedDir.current = stats.ssdCacheDir;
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
    if (clearDisabled || !isConfirming || directoryChanged || clearRef.current) return;
    const controller = new AbortController();
    clearRef.current = controller;
    const current = () => clearRef.current === controller && !controller.signal.aborted;
    onRequestPin();
    onFocusTransitionStart();
    onConfirmingChange(false);
    onClearingChange(true);
    setFeedback(null);

    try {
      // Finish any pending poll, then verify the target again after consent.
      if (statsRequest.current) await statsRequest.current.result;
      if (!current()) return;
      const before = await loadStats();
      if (!current()) return;
      if (!before || before.unavailable || before.ssdCacheDir !== confirmedDir.current) {
        setFeedback({ type: "error", text: en
          ? "Cache status changed or could not be verified. Confirm again."
          : "缓存状态已变化或无法确认，请重新确认。" });
        return;
      }
      if (runActive.current || before.activeRequests || before.waitingRequests) {
        setFeedback({ type: "busy", text: formatActionError("busy", undefined, en) });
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
          type: result.kind === "busy" ? "busy" : "error",
          text: formatActionError(result.kind, result.detail, en),
        });
      }
    } finally {
      if (current()) {
        clearRef.current = null;
        onClearingChange(false);
        requestAnimationFrame(() => {
          if (controller.signal.aborted) return;
          const active = document.activeElement;
          if (!active || active === document.body) {
            clearButtonRef.current?.focus();
          }
        });
      }
    }
  };

  const actionHint = status ?? (isBusy ? busyLabel : isEmpty ? filesLabel : clearLabel);
  const question = directoryChanged ? (en ? "Cache changed" : "缓存目录已变化")
    : clearDisabled ? actionHint : (en ? "Clear oMLX cache?" : "清空 oMLX 缓存？");

  return (
    <>
      {isConfirming ? (
        <div className="composer-usage-column is-confirming" role="group" aria-label={question}
          data-testid="composer-omlx-clear-cache-confirm">
          <span>{question}</span>
          <div className="composer-usage-confirm-actions">
            <button type="button" className="composer-usage-confirm-submit"
              data-testid="composer-omlx-clear-cache-confirm-button"
              disabled={clearDisabled || !!directoryChanged} onClick={() => void handleConfirmClear()}>
              {en ? "Clear" : "清空"}
            </button>
            <button type="button" ref={cancelButtonRef} onClick={handleCancelConfirm}
              data-testid="composer-omlx-clear-cache-cancel-button">
              {en ? "Cancel" : "取消"}
            </button>
          </div>
        </div>
      ) : (
        <UsageMeter
          label={en ? "oMLX cache" : "oMLX 缓存"}
          percent={usagePercent}
          percentTestId="composer-omlx-cache-percent"
        >
          <span data-testid="composer-omlx-cache-usage" title={filesLabel || undefined}>
            {status ?? (stats && cacheAmount(stats))}
          </span>
          <button
            ref={clearButtonRef}
            type="button"
            className="composer-usage-clear"
            data-testid="composer-omlx-clear-cache-button"
            aria-label={clearDisabled ? `${clearLabel} · ${actionHint}` : clearLabel}
            aria-disabled={clearDisabled}
            title={actionHint}
            onClick={handleOpenConfirm}
          >
            <IconTrash className="size-[15px]" aria-hidden="true" />
          </button>
        </UsageMeter>
      )}
      {feedback && (
        <div
          data-testid="composer-omlx-cache-feedback"
          role={feedback.type === "success" ? "status" : "alert"}
          className={`composer-usage-feedback${feedback.type === "success" ? "" : " is-error"}`}
        >
          {feedback.text}
        </div>
      )}
    </>
  );
}
