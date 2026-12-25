import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import type {
  LocalReasoningEffort,
  LocalReasoningMode,
  OpenAiReasoningEffort,
} from "../lib/cloudProtocol";
import { IconBrain, IconChevronRight } from "./Icons";
import "./ComposerReasoningMenu.css";

const copy = {
  zh: {
    title: "思考设置",
    triggerDefault: "思考",
    modeAuto: "跟随默认",
    modeOn: "开启",
    modeOff: "关闭",
    effortLabel: "思考等级",
    effortAuto: "默认",
    turnOff: "关闭思考",
    turnOn: "开启思考",
    alwaysOn: "当前模型始终开启思考",
    fastMode: "最低推理",
    resetAuto: "恢复默认",
    openSettings: "详细设置",
    locked: "本轮结束后可调整思考设置",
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
    modeAuto: "Auto",
    modeOn: "On",
    modeOff: "Off",
    effortLabel: "Reasoning Effort",
    effortAuto: "Auto",
    turnOff: "Turn off thinking",
    turnOn: "Turn on thinking",
    alwaysOn: "Thinking is always on for this model",
    fastMode: "Fastest",
    resetAuto: "Reset to default",
    openSettings: "Settings",
    locked: "Thinking settings can be changed after this turn ends",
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

type GradedLocalReasoningEffort = Exclude<LocalReasoningEffort, "auto">;

const LOCAL_GRADED_EFFORT_OPTIONS: readonly { value: GradedLocalReasoningEffort; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
];

function mapAdvertisedLevelToLocalEffort(level: string): GradedLocalReasoningEffort | null {
  switch (level.trim().toLowerCase()) {
    case "low":
      return "low";
    case "medium":
    case "moderate":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
    case "max":
    case "maximum":
    case "ultra":
      return "xhigh";
    default:
      return null;
  }
}

function resolveVisibleLocalEffortOptions(
  advertisedLevels: readonly string[],
): readonly { value: GradedLocalReasoningEffort; label: string }[] {
  const allowed = new Set<GradedLocalReasoningEffort>();
  for (const raw of advertisedLevels) {
    const mapped = mapAdvertisedLevelToLocalEffort(raw);
    if (mapped) allowed.add(mapped);
  }
  if (allowed.size === 0) return LOCAL_GRADED_EFFORT_OPTIONS;
  const filtered = LOCAL_GRADED_EFFORT_OPTIONS.filter((option) => allowed.has(option.value));
  return filtered.length > 0 ? filtered : LOCAL_GRADED_EFFORT_OPTIONS;
}

function resolveDisplayedLocalEffort(
  effort: LocalReasoningEffort,
  visibleOptions: readonly { value: GradedLocalReasoningEffort; label: string }[],
): GradedLocalReasoningEffort | null {
  if (effort === "auto") return null;
  if (visibleOptions.some((option) => option.value === effort)) return effort;
  if (effort === "medium" && visibleOptions.some((option) => option.value === "high")) return "high";
  return visibleOptions[0]?.value ?? null;
}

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

function IconAutoSparkle({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 3c.75 5.1 3.9 8.25 9 9-5.1.75-8.25 3.9-9 9-.75-5.1-3.9-8.25-9-9 5.1-.75 8.25-3.9 9-9Z" />
    </svg>
  );
}

function IconResetCcw({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  );
}

interface ReasoningCapsuleOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly desc: string;
  readonly advertised?: boolean;
}

function positionFromClientX(clientX: number, rect: DOMRect, count: number): number {
  if (count <= 1) return 0;
  const inset = rect.height / 2;
  const usable = rect.width - inset * 2;
  if (usable <= 0) return 0;
  const ratio = (clientX - (rect.left + inset)) / usable;
  return Math.max(0, Math.min(count - 1, ratio * (count - 1)));
}

function ReasoningEffortCapsule<T extends string>({
  options,
  value,
  dimmed = false,
  busy = false,
  commitOnRelease = false,
  ariaLabel,
  focusSelectedRef,
  onPreviewChange,
  onChange,
}: {
  options: readonly ReasoningCapsuleOption<T>[];
  value: T | null;
  dimmed?: boolean;
  busy?: boolean;
  commitOnRelease?: boolean;
  ariaLabel: string;
  focusSelectedRef?: RefObject<HTMLButtonElement | null>;
  onPreviewChange?: (value: T | null) => void;
  onChange: (value: T) => void;
}) {
  const selectedIndex = value === null ? -1 : options.findIndex((option) => option.value === value);
  const [dragPos, setDragPos] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const suppressClickRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    cleanupDragRef.current?.();
    cleanupDragRef.current = null;
  }, []);

  const isUnselected = !isDragging && selectedIndex < 0;
  const displayPos = dragPos ?? (selectedIndex >= 0 ? selectedIndex : 0);
  const isOffIdle = dimmed && !isDragging;
  const progress = options.length > 1 ? displayPos / (options.length - 1) : 0;

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || event.isPrimary === false || busy || !trackRef.current || options.length === 0) return;
    cleanupDragRef.current?.();
    const rect = trackRef.current.getBoundingClientRect();
    const startX = event.clientX;
    const pointerId = event.pointerId;
    const startedOnButton = Boolean((event.target as Element | null)?.closest("button"));
    let active = false;
    let lastSnapped = selectedIndex;

    const handleMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      if (!active && Math.abs(moveEvent.clientX - startX) < 4) return;
      if (!active) {
        active = true;
        setIsDragging(true);
      }
      const pos = positionFromClientX(moveEvent.clientX, rect, options.length);
      setDragPos(pos);
      const snapped = Math.round(pos);
      if (snapped !== lastSnapped || dimmed || selectedIndex < 0) {
        lastSnapped = snapped;
        if (commitOnRelease) {
          onPreviewChange?.(options[snapped]!.value);
        } else {
          onChange(options[snapped]!.value);
        }
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleEnd);
      window.removeEventListener("pointercancel", handleEnd);
      cleanupDragRef.current = null;
    };

    const handleEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      cleanup();
      onPreviewChange?.(null);
      if (active) {
        const snapped = Math.round(positionFromClientX(endEvent.clientX, rect, options.length));
        if (endEvent.type === "pointerup" && (commitOnRelease || snapped !== selectedIndex || dimmed)) {
          onChange(options[snapped]!.value);
        }
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
        setDragPos(null);
        setIsDragging(false);
        buttonRefs.current[snapped]?.focus({ preventScroll: true });
      } else if (!startedOnButton && endEvent.type === "pointerup") {
        const snapped = Math.round(positionFromClientX(endEvent.clientX, rect, options.length));
        onChange(options[snapped]!.value);
        buttonRefs.current[snapped]?.focus({ preventScroll: true });
      }
    };

    cleanupDragRef.current = cleanup;
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleEnd);
    window.addEventListener("pointercancel", handleEnd);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (busy) return;
    const baseIndex = selectedIndex >= 0
      ? selectedIndex
      : buttonRefs.current.indexOf(event.target as HTMLButtonElement);
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      nextIndex = baseIndex < 0 ? 0 : Math.max(0, baseIndex - 1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      nextIndex = baseIndex < 0 ? 0 : Math.min(options.length - 1, baseIndex + 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = options.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    onChange(options[nextIndex]!.value);
    buttonRefs.current[nextIndex]?.focus({ preventScroll: true });
  }

  return (
    <div
      ref={trackRef}
      data-testid="composer-reasoning-effort-capsule"
      role="group"
      aria-label={ariaLabel}
      className={`composer-reasoning-slider${isOffIdle ? " is-dimmed" : ""}${isUnselected ? " is-unselected" : ""}${isDragging ? " is-dragging" : ""}`}
      style={{ "--slider-progress": progress } as CSSProperties}
      onPointerDown={handlePointerDown}
      onClickCapture={(event) => {
        if (suppressClickRef.current) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="composer-reasoning-slider-track" aria-hidden="true">
        <div className="composer-reasoning-slider-fill" />
      </div>
      {options.map((option, index) => {
        const stopRatio = options.length > 1 ? index / (options.length - 1) : 0;
        const isFilledDot = !isOffIdle && !isUnselected && index < displayPos - 0.15;
        const isUnderThumb = !isUnselected && Math.abs(index - displayPos) < 0.35;
        return (
          <button
            key={option.value}
            ref={(node) => {
              buttonRefs.current[index] = node;
              if (focusSelectedRef && index === selectedIndex) {
                focusSelectedRef.current = node;
              }
            }}
            type="button"
            data-testid={`composer-reasoning-effort-${option.value}`}
            aria-label={option.label}
            aria-pressed={!dimmed && option.value === value}
            title={`${option.label} · ${option.desc}`}
            style={{ "--stop-ratio": stopRatio } as CSSProperties}
            onClick={() => {
              if (!busy) onChange(option.value);
            }}
            className={`composer-reasoning-stop-btn${isFilledDot ? " is-filled" : ""}${isUnderThumb ? " is-current" : ""}${option.advertised ? " is-advertised" : ""}`}
          >
            <span className="composer-reasoning-stop-dot" aria-hidden="true" />
          </button>
        );
      })}
      <span
        data-testid="composer-reasoning-capsule-thumb"
        className="composer-reasoning-slider-thumb"
        aria-hidden="true"
      />
    </div>
  );
}

export type ReasoningControlModelProps =
  | {
      kind: "local";
      model: string;
      reasoningMode: LocalReasoningMode;
      reasoningEffort: LocalReasoningEffort;
      advertisedLevels?: readonly string[];
      advertisedEfforts?: readonly string[];
      onSelectMode: (mode: LocalReasoningMode) => void;
      onSelectEffort: (effort: LocalReasoningEffort) => void;
    }
  | {
      kind: "openai_responses" | "kimi_reasoning_effort";
      model: string;
      reasoningEffort: OpenAiReasoningEffort;
      onSelectEffort: (effort: OpenAiReasoningEffort) => void;
    };

export interface ReasoningControlMenuProps {
  language: "zh" | "en";
  open: boolean;
  disabled?: boolean;
  busy?: boolean;
  commitOnRelease?: boolean;
  control: ReasoningControlModelProps;
  onOpenChange: (open: boolean) => void;
  onOpenSettings?: (tab: "local" | "cloud") => void;
}

export function ReasoningControlMenu({
  language,
  open,
  disabled,
  busy = false,
  commitOnRelease = false,
  control,
  onOpenChange,
  onOpenSettings,
}: ReasoningControlMenuProps) {
  const text = copy[language];
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selectedFocusRef = useRef<HTMLButtonElement>(null);
  const lastCloudOnEffortRef = useRef<OpenAiReasoningEffort>("high");
  const [previewEffort, setPreviewEffort] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (open) selectedFocusRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) setPreviewEffort(null);
  }, [open, control.kind]);

  useEffect(() => {
    if (!open) return;
    if (disabled) {
      onOpenChange(false);
      return;
    }
    function handleOutside(event: PointerEvent) {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        onOpenChange(false);
      }
    }
    function handleDocumentKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    }
    document.addEventListener("pointerdown", handleOutside);
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handleOutside);
      document.removeEventListener("keydown", handleDocumentKeyDown);
    };
  }, [open, disabled, onOpenChange]);

  function dismiss(restoreFocus: boolean) {
    onOpenChange(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function renderModelHeader(trimmedModel: string, tab: "local" | "cloud") {
    if (onOpenSettings) {
      return (
        <button
          type="button"
          data-testid="composer-reasoning-open-settings"
          className="composer-reasoning-model-btn"
          title={text.openSettings}
          onClick={() => {
            onOpenChange(false);
            onOpenSettings(tab);
          }}
        >
          <span>{trimmedModel || text.openSettings}</span>
          <IconChevronRight className="composer-reasoning-model-chevron" aria-hidden="true" />
        </button>
      );
    }
    if (!trimmedModel) return null;
    return (
      <div
        data-testid="composer-reasoning-model-label"
        className="composer-reasoning-model-label"
        title={trimmedModel}
      >
        <span>{trimmedModel}</span>
      </div>
    );
  }

  if (control.kind === "local") {
    const {
      model,
      reasoningMode: mode,
      reasoningEffort: effort,
      advertisedLevels = [],
      advertisedEfforts = [],
      onSelectMode,
      onSelectEffort,
    } = control;
    const trimmedLocalModel = String(model || "").trim();
    const advertisedEffortSet = new Set([...advertisedEfforts, ...advertisedLevels]);
    const visibleLocalOptions = resolveVisibleLocalEffortOptions(advertisedLevels);
    const displayedLocalEffort = resolveDisplayedLocalEffort(effort, visibleLocalOptions);
    const activeLevelLabel = previewEffort !== null
      ? formatLevelLabel(previewEffort)
      : mode === "off"
        ? text.modeOff
        : displayedLocalEffort === null
          ? text.effortAuto
          : formatLevelLabel(displayedLocalEffort);
    const activeLevelMuted = previewEffort === null && mode === "off";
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
            <div className="composer-reasoning-top">
              <span className="composer-reasoning-top-spacer" aria-hidden="true" />

              <div className="composer-reasoning-center">
                <div
                  data-testid="composer-reasoning-active-label"
                  className={`composer-reasoning-level${activeLevelMuted ? " is-muted" : ""}`}
                >
                  {activeLevelLabel}
                </div>
                {renderModelHeader(trimmedLocalModel, "local")}
              </div>

              <button
                ref={mode === "off" ? selectedFocusRef : undefined}
                type="button"
                data-testid="composer-reasoning-mode-off"
                aria-pressed={mode !== "off"}
                title={mode === "off" ? text.turnOn : text.turnOff}
                aria-label={mode === "off" ? text.turnOn : text.turnOff}
                onClick={() => {
                  if (!busy) onSelectMode(mode === "off" ? "on" : "off");
                }}
                className={`composer-reasoning-icon-btn composer-reasoning-brain-btn${mode !== "off" ? " is-on" : " is-off"}`}
              >
                <IconBrain className="composer-reasoning-btn-icon" aria-hidden="true" />
              </button>
            </div>

            <div className="composer-reasoning-control-row">
              <button
                ref={mode === "auto" || (mode === "on" && effort === "auto") ? selectedFocusRef : undefined}
                type="button"
                data-testid="composer-reasoning-mode-auto"
                aria-label={text.modeAuto}
                aria-pressed={mode !== "off" && effort === "auto"}
                title={`${text.modeAuto} · ${text.descAuto}`}
                onClick={() => {
                  if (!busy) onSelectMode("auto");
                }}
                className={`composer-reasoning-default-btn${mode !== "off" && effort === "auto" ? " is-active" : ""}${mode === "off" ? " is-dimmed" : ""}`}
              >
                <IconAutoSparkle className="composer-reasoning-auto-icon" />
              </button>

              <ReasoningEffortCapsule
                options={visibleLocalOptions.map((option) => ({
                  value: option.value,
                  label: option.label,
                  desc: text[EFFORT_DESC_KEYS[option.value]],
                  advertised: advertisedEffortSet.has(option.value),
                }))}
                value={displayedLocalEffort}
                dimmed={mode === "off"}
                busy={busy}
                commitOnRelease={commitOnRelease}
                ariaLabel={text.effortLabel}
                focusSelectedRef={mode === "on" && effort !== "auto" ? selectedFocusRef : undefined}
                onPreviewChange={setPreviewEffort}
                onChange={onSelectEffort}
              />
            </div>
          </div>
        )}
      </div>
    );
  }

  const cloudSupportsResponses = control.kind === "openai_responses";
  const cloudEffortOptions = cloudSupportsResponses ? RESPONSES_EFFORT_OPTIONS : KIMI_EFFORT_OPTIONS;
  const currentCloudEffort = !cloudSupportsResponses && control.reasoningEffort === "none"
    ? "low"
    : control.reasoningEffort;
  if (currentCloudEffort !== "none") {
    lastCloudOnEffortRef.current = currentCloudEffort;
  }
  const cloudThinkingOn = currentCloudEffort !== "none";
  const currentCloudOption = cloudEffortOptions.find((option) => option.value === currentCloudEffort) ?? cloudEffortOptions[0]!;
  const previewCloudOption = previewEffort !== null
    ? cloudEffortOptions.find((option) => option.value === previewEffort)
    : undefined;
  const activeCloudLabel = previewCloudOption?.label ?? currentCloudOption.label;
  const activeCloudMuted = previewCloudOption ? previewCloudOption.value === "none" : currentCloudEffort === "none";
  const trimmedCloudModel = String(control.model || "").trim();
  const cloudTriggerLabel = currentCloudEffort === "none" ? text.triggerDefault : currentCloudOption.label;
  const cloudAriaLabel = disabled ? text.locked : `${text.title} · ${currentCloudOption.label}`;
  const isCloudActive = open || currentCloudEffort !== "none";
  const defaultCloudEffort: OpenAiReasoningEffort = cloudSupportsResponses ? "medium" : "high";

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
          <div className="composer-reasoning-top">
            <button
              type="button"
              title={text.resetAuto}
              aria-label={text.resetAuto}
              onClick={() => {
                if (!busy) control.onSelectEffort(defaultCloudEffort);
              }}
              className="composer-reasoning-icon-btn composer-reasoning-reset-btn"
            >
              <IconResetCcw className="composer-reasoning-btn-icon" />
            </button>

            <div className="composer-reasoning-center">
              <div
                data-testid="composer-reasoning-active-label"
                className={`composer-reasoning-level${activeCloudMuted ? " is-muted" : ""}`}
              >
                {activeCloudLabel}
              </div>
              {renderModelHeader(trimmedCloudModel, "cloud")}
            </div>

            {cloudSupportsResponses ? (
              <button
                type="button"
                aria-pressed={cloudThinkingOn}
                title={cloudThinkingOn ? text.turnOff : text.turnOn}
                aria-label={cloudThinkingOn ? text.turnOff : text.turnOn}
                onClick={() => {
                  if (busy) return;
                  control.onSelectEffort(
                    cloudThinkingOn
                      ? "none"
                      : (lastCloudOnEffortRef.current !== "none" ? lastCloudOnEffortRef.current : "high"),
                  );
                }}
                className={`composer-reasoning-icon-btn composer-reasoning-brain-btn${cloudThinkingOn ? " is-on" : " is-off"}`}
              >
                <IconBrain className="composer-reasoning-btn-icon" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                aria-pressed={true}
                disabled
                title={text.alwaysOn}
                aria-label={text.alwaysOn}
                className="composer-reasoning-icon-btn composer-reasoning-brain-btn is-on"
              >
                <IconBrain className="composer-reasoning-btn-icon" aria-hidden="true" />
              </button>
            )}
          </div>

          <ReasoningEffortCapsule
            options={cloudEffortOptions.map((option) => ({
              value: option.value,
              label: option.label,
              desc: text[EFFORT_DESC_KEYS[option.value]],
            }))}
            value={currentCloudEffort}
            busy={busy}
            commitOnRelease={commitOnRelease}
            ariaLabel={text.effortLabel}
            focusSelectedRef={selectedFocusRef}
            onPreviewChange={setPreviewEffort}
            onChange={control.onSelectEffort}
          />
        </div>
      )}
    </div>
  );
}
