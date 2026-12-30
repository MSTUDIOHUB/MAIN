import { memo, useCallback, useEffect, useRef, useState } from "react";
import { IconCheck, IconCopy, IconInfo } from "./Icons";

function legacyExecCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  const previousFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

export const TurnCopyButton = memo(function TurnCopyButton({
  testId,
  title,
  label = title,
  text,
  language,
}: {
  testId: string;
  title: string;
  label?: string;
  text: string;
  language: "zh" | "en";
}) {
  const [feedback, setFeedback] = useState<"copied" | "failed" | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const timerRef = useRef<number | null>(null);
  const lastAnnouncedRef = useRef("");

  useEffect(() => () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const report = useCallback((ok: boolean) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const baseMessage = ok
      ? (language === "en" ? "Copied" : "已复制")
      : (language === "en" ? "Copy failed" : "复制失败");
    // Append a no-break space when repeating the same announcement so VoiceOver re-announces it.
    const nextMessage = baseMessage === lastAnnouncedRef.current ? `${baseMessage}\u00A0` : baseMessage;
    lastAnnouncedRef.current = nextMessage;
    setFeedback(ok ? "copied" : "failed");
    setStatusMessage("");
    window.requestAnimationFrame(() => setStatusMessage(nextMessage));
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setFeedback(null);
      setStatusMessage("");
    }, 1800);
  }, [language]);

  const handleCopy = useCallback(async () => {
    if (!text) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        report(true);
        return;
      }
      report(legacyExecCopyText(text));
    } catch {
      report(legacyExecCopyText(text));
    }
  }, [report, text]);

  const tooltip = feedback === "copied"
    ? (language === "en" ? "Copied" : "已复制")
    : feedback === "failed"
      ? (language === "en" ? "Copy failed" : "复制失败")
      : title;
  const Icon = feedback === "copied" ? IconCheck : feedback === "failed" ? IconInfo : IconCopy;

  return (
    <span className="inline-flex items-center">
      <button
        type="button"
        data-testid={testId}
        data-copied={feedback === "copied" ? "" : undefined}
        data-failed={feedback === "failed" ? "" : undefined}
        title={tooltip}
        aria-label={feedback ? tooltip : label}
        onClick={() => void handleCopy()}
        className="turn-action-icon-button inline-flex min-h-6 min-w-6 items-center justify-center rounded-md p-1"
      >
        <Icon aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
      <span role="status" className="sr-only">{statusMessage}</span>
    </span>
  );
});
