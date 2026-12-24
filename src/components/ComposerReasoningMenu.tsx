import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  normalizeCloudProtocol,
  normalizeLocalReasoningEffort,
  normalizeLocalReasoningMode,
  normalizeOpenAiReasoningEffort,
  resolveEffectiveCloudApiFormat,
  type LocalReasoningEffort,
  type LocalReasoningMode,
  type OpenAiReasoningEffort,
} from "../lib/cloudProtocol";
import { resolveOpenAiCloudCapabilities } from "../lib/openAiChatReplay";
import {
  parseOmlxModelReasoningCapabilities,
  type OmlxModelReasoningCapability,
} from "../lib/runtimeContextBudget";
import { useAppStore } from "../store/useAppStore";
import { IconBrain, IconCheck, IconChevronRight } from "./Icons";
import "./ComposerReasoningMenu.css";

const copy = {
  zh: {
    title: "思考设置",
    triggerDefault: "思考",
    modeLabel: "思考模式",
    modeAuto: "跟随默认",
    modeOn: "开启",
    modeOff: "关闭",
    effortLabel: "思考等级",
    effortAuto: "默认",
    effortNone: "None",
    openSettings: "详细设置",
    locked: "本轮结束后可调整思考设置",
    hintAuto: "沿用服务端或模型自身的默认思考策略。",
    hintOn: "已显式请求开启思考；可继续选择思考等级。",
    hintOff: "已关闭思考；点击任意等级可立即重新开启。",
    hintOffBudget: "未提供原生 off 挡位，关闭时将发送 thinking_budget=0。",
    hintCloud: "调整云端模型的推理强度。",
    noLevels: "未声明推理分级",
    descAuto: "沿用模型或服务端默认",
    descNone: "不进行额外推理",
    descMinimal: "极少推理，响应最快",
    descLow: "轻量推理，响应更快",
    descMedium: "均衡速度与质量",
    descHigh: "深入推理，适合复杂任务",
    descXhigh: "最大推理深度，耗时最长",
  },
  en: {
    title: "Thinking",
    triggerDefault: "Think",
    modeLabel: "Thinking Mode",
    modeAuto: "Auto",
    modeOn: "On",
    modeOff: "Off",
    effortLabel: "Reasoning Effort",
    effortAuto: "Auto",
    effortNone: "None",
    openSettings: "Settings",
    locked: "Thinking settings can be changed after this turn ends",
    hintAuto: "Uses the server or model default thinking behavior.",
    hintOn: "Explicitly requests thinking on; pick an effort level below.",
    hintOff: "Thinking is off; click any effort level to re-enable immediately.",
    hintOffBudget: "No native off level reported; sends thinking_budget=0.",
    hintCloud: "Adjust reasoning effort for the active cloud model.",
    noLevels: "No reasoning levels reported",
    descAuto: "Model or server default",
    descNone: "No extra reasoning",
    descMinimal: "Minimal reasoning, fastest",
    descLow: "Light reasoning, faster replies",
    descMedium: "Balanced speed and quality",
    descHigh: "Deeper reasoning for complex tasks",
    descXhigh: "Maximum depth, slowest",
  },
} as const;

const EFFORT_DESC_KEYS = {
  auto: "descAuto",
  none: "descNone",
  minimal: "descMinimal",
  low: "descLow",
  medium: "descMedium",
  high: "descHigh",
  xhigh: "descXhigh",
} as const;

const EFFORT_BAR_LEVELS = {
  auto: "auto",
  none: "0",
  minimal: "1",
  low: "1",
  medium: "2",
  high: "3",
  xhigh: "4",
} as const;

function EffortBars({ value }: { value: keyof typeof EFFORT_BAR_LEVELS }) {
  return (
    <span className="composer-reasoning-bars" data-level={EFFORT_BAR_LEVELS[value]} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

const LOCAL_EFFORT_OPTIONS: readonly { value: LocalReasoningEffort; labelKey?: "effortAuto"; label?: string }[] = [
  { value: "auto", labelKey: "effortAuto" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
];

const RESPONSES_EFFORT_OPTIONS: readonly { value: OpenAiReasoningEffort; label: string }[] = [
  { value: "none", label: "None" },
  { value: "minimal", label: "Minimal" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
];

const KIMI_EFFORT_OPTIONS: readonly { value: OpenAiReasoningEffort; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
];

function formatLevelLabel(level: string): string {
  return level === "xhigh" ? "XHigh" : level.charAt(0).toUpperCase() + level.slice(1);
}

export default function ComposerReasoningMenu({
  language,
  open,
  disabled,
  onOpenChange,
  onOpenSettings,
}: {
  language: "zh" | "en";
  open: boolean;
  disabled?: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenSettings: (tab: "local" | "cloud") => void;
}) {
  const text = copy[language];
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selectedFocusRef = useRef<HTMLButtonElement>(null);
  const capabilityCacheRef = useRef(new Map<string, Record<string, OmlxModelReasoningCapability>>());
  const [omlxCapabilities, setOmlxCapabilities] = useState<Record<string, OmlxModelReasoningCapability>>({});

  const activeProfile = useAppStore((s) => s.config.activeProfile);
  const localProvider = useAppStore((s) => s.config.local.provider);
  const localEndpoint = useAppStore((s) => s.config.local.endpoint);
  const localModel = useAppStore((s) => s.config.local.model);
  const localApiKey = useAppStore((s) => s.config.local.apiKey);
  const rawLocalMode = useAppStore((s) => s.config.local.reasoningMode);
  const rawLocalEffort = useAppStore((s) => s.config.local.reasoningEffort);
  const cloud = useAppStore((s) => s.config.cloud);
  const cloudServers = useAppStore((s) => s.config.cloudServers);
  const activeCloudServerId = useAppStore((s) => s.config.activeCloudServerId);
  const cloudExperimentalLoginEnabled = useAppStore((s) => s.config.cloudExperimentalLoginEnabled);
  const setConfig = useAppStore((s) => s.setConfig);

  const isLocal = activeProfile === "local";
  const isOmlxLocal = isLocal && localProvider === "OMLX";
  const activeCloudServer = !isLocal
    ? cloudServers?.find((server) => server.id === activeCloudServerId) ?? cloud
    : null;
  const cloudAuthMode = cloudExperimentalLoginEnabled === true && activeCloudServer?.auth?.mode
    ? activeCloudServer.auth.mode
    : "api_key";
  const cloudProtocol = activeCloudServer ? normalizeCloudProtocol(activeCloudServer.protocol) : "openai";
  const cloudApiFormat = activeCloudServer
    ? resolveEffectiveCloudApiFormat({
        protocol: activeCloudServer.protocol,
        apiFormat: activeCloudServer.apiFormat,
        authMode: cloudAuthMode,
      })
    : "chat_completions";
  const cloudSupportsResponses = !!activeCloudServer && cloudProtocol === "openai" && cloudApiFormat === "responses";
  const cloudCapabilities = activeCloudServer
    ? resolveOpenAiCloudCapabilities({
        baseUrl: activeCloudServer.endpoint || "",
        apiProtocol: cloudProtocol,
        apiFormat: cloudApiFormat,
        authMode: cloudAuthMode,
        tokenRef: activeCloudServer.auth?.tokenRef,
        apiKey: activeCloudServer.apiKey || "",
        customHeaders: activeCloudServer.customHeaders || "",
        provider: activeCloudServer.provider || "",
        model: activeCloudServer.model || "",
      })
    : null;
  const cloudSupportsKimi = !!activeCloudServer && cloudCapabilities?.reasoningControl === "kimi_reasoning_effort";
  const showMenu = isLocal || cloudSupportsResponses || cloudSupportsKimi;

  useLayoutEffect(() => {
    if (open && showMenu) selectedFocusRef.current?.focus({ preventScroll: true });
  }, [open, showMenu]);

  useEffect(() => {
    if (!open) return;
    if (disabled || !showMenu) {
      onOpenChange(false);
      return;
    }
    function handleOutside(event: PointerEvent) {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        onOpenChange(false);
      }
    }
    document.addEventListener("pointerdown", handleOutside);
    return () => document.removeEventListener("pointerdown", handleOutside);
  }, [open, disabled, showMenu, onOpenChange]);

  useEffect(() => {
    if (!open || !isOmlxLocal) return;
    const ep = String(localEndpoint || "").trim().replace(/\/+$/, "");
    if (!ep) {
      setOmlxCapabilities({});
      return;
    }
    const cacheKey = `${ep}|${localApiKey || ""}`;
    const cached = capabilityCacheRef.current.get(cacheKey);
    if (cached) {
      setOmlxCapabilities(cached);
      return;
    }
    let cancelled = false;
    const statusUrl = `${ep.endsWith("/v1") ? ep : `${ep}/v1`}/models/status`;
    const headers = localApiKey ? { Authorization: `Bearer ${localApiKey}` } : null;
    invoke<string>("proxy_request", {
      url: statusUrl,
      method: "GET",
      headers,
      body: null,
    }).then((raw) => {
      if (cancelled) return;
      const parsed = parseOmlxModelReasoningCapabilities(JSON.parse(raw));
      capabilityCacheRef.current.set(cacheKey, parsed);
      setOmlxCapabilities(parsed);
    }).catch(() => {
      if (!cancelled) setOmlxCapabilities({});
    });
    return () => {
      cancelled = true;
    };
  }, [open, isOmlxLocal, localEndpoint, localApiKey]);

  if (!showMenu) return null;

  function dismiss(restoreFocus: boolean) {
    onOpenChange(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function setLocalMode(nextMode: LocalReasoningMode) {
    setConfig((prev) => ({
      ...prev,
      local: {
        ...prev.local,
        reasoningMode: nextMode,
        ...(nextMode === "auto" ? { reasoningEffort: "auto" } : {}),
      },
    }));
  }

  function setLocalEffort(nextEffort: LocalReasoningEffort) {
    setConfig((prev) => {
      const currentMode = normalizeLocalReasoningMode(prev.local.reasoningMode);
      return {
        ...prev,
        local: {
          ...prev.local,
          reasoningEffort: nextEffort,
          reasoningMode: nextEffort === "auto"
            ? (currentMode === "off" ? "auto" : currentMode)
            : "on",
        },
      };
    });
  }

  function setCloudEffort(nextEffort: OpenAiReasoningEffort) {
    setConfig((prev) => ({
      ...prev,
      cloud: {
        ...prev.cloud,
        reasoningEffort: nextEffort,
      },
      cloudServers: Array.isArray(prev.cloudServers)
        ? prev.cloudServers.map((server) =>
            server.id === prev.activeCloudServerId
              ? { ...server, reasoningEffort: nextEffort }
              : server,
          )
        : prev.cloudServers,
    }));
  }

  if (isLocal) {
    const mode = normalizeLocalReasoningMode(rawLocalMode);
    const effort = normalizeLocalReasoningEffort(rawLocalEffort);
    const selectedCapability = isOmlxLocal ? omlxCapabilities[String(localModel || "").trim()] : undefined;
    const advertisedLevels = selectedCapability
      ? (selectedCapability.reasoningLevels.length > 0
          ? selectedCapability.reasoningLevels
          : selectedCapability.reasoningEfforts)
      : [];
    const advertisedEffortSet = new Set(
      selectedCapability
        ? [...selectedCapability.reasoningEfforts, ...selectedCapability.reasoningLevels]
        : [],
    );
    const modelSupportsNativeOff = !selectedCapability || advertisedLevels.length === 0 || advertisedLevels.includes("off");
    const badgeText = selectedCapability
      ? advertisedLevels.length > 0
        ? advertisedLevels.map(formatLevelLabel).join(" / ")
        : text.noLevels
      : null;

    const triggerLabel = mode === "off"
      ? text.modeOff
      : effort !== "auto"
        ? formatLevelLabel(effort)
        : mode === "on"
          ? text.modeOn
          : text.triggerDefault;
    const isActive = open || mode === "on" || (mode !== "off" && effort !== "auto");
    const isOff = !open && mode === "off";
    const ariaLabel = disabled
      ? text.locked
      : `${text.title} · ${mode === "off" ? text.modeOff : effort !== "auto" ? formatLevelLabel(effort) : mode === "on" ? text.modeOn : text.modeAuto}`;
    const hint = mode === "on"
      ? text.hintOn
      : mode === "off"
        ? (isOmlxLocal && !modelSupportsNativeOff ? text.hintOffBudget : text.hintOff)
        : text.hintAuto;

    return (
      <div
        ref={rootRef}
        data-testid="composer-reasoning"
        className="composer-reasoning"
        onBlur={(event) => {
          if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
            onOpenChange(false);
          }
        }}
        onKeyDown={(event) => {
          if (open && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            dismiss(true);
          }
        }}
      >
        <button
          ref={triggerRef}
          type="button"
          data-testid="composer-reasoning-trigger"
          className={`composer-reasoning-trigger${isActive ? " is-active" : ""}${isOff ? " is-off" : ""}`}
          title={ariaLabel}
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          disabled={disabled}
          onClick={() => onOpenChange(!open)}
        >
          <IconBrain className="icon" aria-hidden="true" />
          <span>{triggerLabel}</span>
        </button>

        {open && !disabled && (
          <div
            id={panelId}
            role="dialog"
            aria-label={text.title}
            data-testid="composer-reasoning-panel"
            className="composer-reasoning-panel"
          >
            <div className="composer-reasoning-header">
              <span className="composer-reasoning-heading">
                <IconBrain className="composer-reasoning-heading-icon" aria-hidden="true" />
                <span className="composer-reasoning-title">{text.title}</span>
              </span>
              {badgeText && (
                <span
                  data-testid="composer-reasoning-capability-badge"
                  className={`composer-reasoning-badge${advertisedLevels.length === 0 ? " is-neutral" : ""}`}
                >
                  {badgeText}
                </span>
              )}
            </div>

            <div className="composer-reasoning-mode-wrap" role="group" aria-label={text.modeLabel}>
              <div className="composer-reasoning-mode">
                {([
                  { value: "auto", label: text.modeAuto },
                  { value: "on", label: text.modeOn },
                  { value: "off", label: text.modeOff },
                ] as const).map((option) => {
                  const selected = mode === option.value;
                  return (
                    <button
                      key={option.value}
                      ref={selected ? selectedFocusRef : undefined}
                      type="button"
                      data-testid={`composer-reasoning-mode-${option.value}`}
                      aria-pressed={selected}
                      onClick={() => setLocalMode(option.value)}
                      className="composer-reasoning-mode-btn"
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="composer-reasoning-section-label">{text.effortLabel}</div>
            <div
              className={`composer-reasoning-list${mode === "off" ? " is-dimmed" : ""}`}
              role="group"
              aria-label={text.effortLabel}
            >
              {LOCAL_EFFORT_OPTIONS.map((option) => {
                const selected = mode !== "off" && effort === option.value;
                const isAdvertised = option.value !== "auto" && advertisedEffortSet.has(option.value);
                const label = option.labelKey ? text[option.labelKey] : option.label!;
                return (
                  <button
                    key={option.value}
                    type="button"
                    data-testid={`composer-reasoning-effort-${option.value}`}
                    aria-pressed={selected}
                    onClick={() => setLocalEffort(option.value)}
                    className="composer-reasoning-item"
                  >
                    <EffortBars value={option.value} />
                    <span className="composer-reasoning-item-copy">
                      <span className="composer-reasoning-item-title">
                        <span>{label}</span>
                        {isAdvertised && <span className="composer-reasoning-dot" aria-hidden="true" />}
                      </span>
                      <span className="composer-reasoning-item-desc">{text[EFFORT_DESC_KEYS[option.value]]}</span>
                    </span>
                    <span className="composer-reasoning-check-slot" aria-hidden="true">
                      {selected && <IconCheck className="composer-reasoning-check" />}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="composer-reasoning-footer">
              <p className="composer-reasoning-hint">{hint}</p>
              <button
                type="button"
                data-testid="composer-reasoning-open-settings"
                onClick={() => {
                  onOpenChange(false);
                  onOpenSettings("local");
                }}
                className="composer-reasoning-settings-link"
              >
                <span>{text.openSettings}</span>
                <IconChevronRight className="composer-reasoning-settings-icon" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const cloudEffortOptions = cloudSupportsResponses ? RESPONSES_EFFORT_OPTIONS : KIMI_EFFORT_OPTIONS;
  const rawCloudEffort = normalizeOpenAiReasoningEffort(activeCloudServer?.reasoningEffort);
  const currentCloudEffort = cloudSupportsKimi && rawCloudEffort === "none" ? "low" : rawCloudEffort;
  const currentCloudOption = cloudEffortOptions.find((option) => option.value === currentCloudEffort) ?? cloudEffortOptions[0];
  const cloudTriggerLabel = currentCloudEffort === "none" ? text.triggerDefault : currentCloudOption.label;
  const cloudAriaLabel = disabled ? text.locked : `${text.title} · ${currentCloudOption.label}`;
  const isCloudActive = open || currentCloudEffort !== "none";

  return (
    <div
      ref={rootRef}
      data-testid="composer-reasoning"
      className="composer-reasoning"
      onBlur={(event) => {
        if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          onOpenChange(false);
        }
      }}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          dismiss(true);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        data-testid="composer-reasoning-trigger"
        className={`composer-reasoning-trigger${isCloudActive ? " is-active" : ""}`}
        title={cloudAriaLabel}
        aria-label={cloudAriaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
      >
        <IconBrain className="icon" aria-hidden="true" />
        <span>{cloudTriggerLabel}</span>
      </button>

      {open && !disabled && (
        <div
          id={panelId}
          role="dialog"
          aria-label={text.title}
          data-testid="composer-reasoning-panel"
          className="composer-reasoning-panel"
        >
          <div className="composer-reasoning-header">
            <span className="composer-reasoning-heading">
              <IconBrain className="composer-reasoning-heading-icon" aria-hidden="true" />
              <span className="composer-reasoning-title">{text.title}</span>
            </span>
          </div>

          <div className="composer-reasoning-section-label">{text.effortLabel}</div>
          <div className="composer-reasoning-list" role="group" aria-label={text.effortLabel}>
            {cloudEffortOptions.map((option) => {
              const selected = option.value === currentCloudEffort;
              return (
                <button
                  key={option.value}
                  ref={selected ? selectedFocusRef : undefined}
                  type="button"
                  data-testid={`composer-reasoning-effort-${option.value}`}
                  aria-pressed={selected}
                  onClick={() => setCloudEffort(option.value)}
                  className="composer-reasoning-item"
                >
                  <EffortBars value={option.value} />
                  <span className="composer-reasoning-item-copy">
                    <span className="composer-reasoning-item-title">
                      <span>{option.label}</span>
                    </span>
                    <span className="composer-reasoning-item-desc">{text[EFFORT_DESC_KEYS[option.value]]}</span>
                  </span>
                  <span className="composer-reasoning-check-slot" aria-hidden="true">
                    {selected && <IconCheck className="composer-reasoning-check" />}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="composer-reasoning-footer">
            <p className="composer-reasoning-hint">{text.hintCloud}</p>
            <button
              type="button"
              data-testid="composer-reasoning-open-settings"
              onClick={() => {
                onOpenChange(false);
                onOpenSettings("cloud");
              }}
              className="composer-reasoning-settings-link"
            >
              <span>{text.openSettings}</span>
              <IconChevronRight className="composer-reasoning-settings-icon" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
