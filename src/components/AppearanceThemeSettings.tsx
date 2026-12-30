import React, { useEffect, useMemo, useState } from "react";
import { IconChevronDown, IconChevronRight } from "./Icons";
import {
  CLASSIC_ACCENT_KEYS,
  CLASSIC_ACCENT_SWATCHES,
  deriveThemePalette,
  findMatchingClassicAccentKey,
  findThemePreset,
  getDefaultBlackThemeConfig,
  getThemePresetsForVariant,
  isValidHexColor,
  normalizeBlackThemeConfig,
  normalizeHexColor,
  normalizeThemeVariantConfig,
  resolveMatchingPresetId,
  type BlackThemeConfig,
  type ThemeVariantConfig,
  type ThemeVariantKind,
} from "../lib/themePresets";
import { MAX_SIDEBAR_FONT_SIZE, MIN_SIDEBAR_FONT_SIZE, normalizeSidebarFontSize } from "../lib/sidebarLayout";
import { useEffectiveThemeMode } from "./useThemePalette";
import { AUTO_CHAT_WIDTH_PERCENT, MIN_CHAT_WIDTH_PERCENT, normalizeChatWidth } from "../lib/chatLayout";

interface AppearanceThemeSettingsProps {
  config: any;
  setConfig: (patch: any) => void;
  language: "zh" | "en";
  t: any;
}

function ColorHexPill({
  value,
  label,
  testId,
  onChangeHex,
}: {
  value: string;
  label: string;
  testId: string;
  onChangeHex: (nextHex: string) => void;
}) {
  const normalizedValue = normalizeHexColor(value, CLASSIC_ACCENT_SWATCHES.purple.accent);
  const [draft, setDraft] = useState(normalizedValue);

  useEffect(() => {
    setDraft(normalizedValue);
  }, [normalizedValue]);

  const commitDraft = (raw: string) => {
    const candidate = raw.trim().startsWith("#") ? raw.trim() : `#${raw.trim()}`;
    if (isValidHexColor(candidate)) {
      const normalized = normalizeHexColor(candidate, normalizedValue);
      setDraft(normalized);
      onChangeHex(normalized);
    } else {
      setDraft(normalizedValue);
    }
  };

  return (
    <div className="inline-flex h-[34px] shrink-0 items-center gap-2 rounded-lg border border-[var(--surface-border)] bg-[var(--surface-0)] pl-1.5 pr-2 transition-colors focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent-subtle)]">
      <label
        className="relative flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-[5px] border border-[var(--surface-border)]"
        style={{ backgroundColor: normalizedValue }}
        title={label}
      >
        <input
          type="color"
          aria-label={`${label} picker`}
          value={normalizedValue}
          onChange={(e) => {
            const next = normalizeHexColor(e.target.value, normalizedValue);
            setDraft(next);
            onChangeHex(next);
          }}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
      </label>
      <input
        type="text"
        data-testid={testId}
        aria-label={label}
        value={draft}
        maxLength={7}
        spellCheck={false}
        onChange={(e) => {
          const nextRaw = e.target.value;
          setDraft(nextRaw);
          const trimmed = nextRaw.trim();
          const candidate = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
          if (/^#[0-9a-fA-F]{6}$/.test(candidate)) {
            onChangeHex(candidate.toUpperCase());
          }
        }}
        onBlur={() => commitDraft(draft)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitDraft(draft);
            (e.target as HTMLInputElement).blur();
          } else if (e.key === "Escape") {
            setDraft(normalizedValue);
            (e.target as HTMLInputElement).blur();
          }
        }}
        className="w-[62px] bg-transparent font-mono text-xs font-medium uppercase tracking-wide text-[var(--surface-text-strong)] outline-none"
      />
    </div>
  );
}

function ThemeColorRow({ variant, themeName, field, label, value, help, onChange }: {
  variant: "light" | "dark" | "black";
  themeName: string;
  field: "background" | "foreground" | "accent";
  label: string;
  value: string;
  help?: string;
  onChange: (hex: string) => void;
}) {
  const selected = field === "accent" ? findMatchingClassicAccentKey(value) : null;
  return (
    <div className="settings-row flex-wrap">
      <div className="min-w-0 flex-1 basis-[120px]">
        <span className="settings-label">{label}</span>
        {help && <p className="settings-help">{help}</p>}
      </div>
      {field === "accent" && (
        <div className="flex flex-wrap items-center justify-end gap-2.5 @max-[520px]/settings-content:order-last @max-[520px]/settings-content:w-full">
          {CLASSIC_ACCENT_KEYS.map((key) => {
            const swatch = CLASSIC_ACCENT_SWATCHES[key];
            return (
              <button
                key={key}
                type="button"
                title={swatch.name}
                aria-label={swatch.name}
                aria-pressed={selected === key}
                onClick={() => onChange(swatch.accent)}
                className="h-5 w-5 cursor-pointer rounded-full ring-offset-2 ring-offset-[var(--settings-card-bg)] hover:ring-2 hover:ring-[var(--surface-border)] aria-pressed:ring-2 aria-pressed:ring-[var(--surface-text-strong)]"
                style={{ backgroundColor: swatch.accent }}
              />
            );
          })}
        </div>
      )}
      <ColorHexPill
        value={value}
        label={`${themeName} ${label}`}
        testId={`theme-color-${variant}-${field}`}
        onChangeHex={onChange}
      />
    </div>
  );
}

function ThemeCardCodePreview({
  variant,
  lightTheme,
  darkTheme,
  blackTheme,
  legacyThemeKey,
  language,
  label,
}: {
  variant: "light" | "dark" | "black";
  lightTheme: ThemeVariantConfig;
  darkTheme: ThemeVariantConfig;
  blackTheme: BlackThemeConfig;
  legacyThemeKey?: string;
  language: "zh" | "en";
  label: string;
}) {
  const [open, setOpen] = useState(false);

  const previewPalette = useMemo(
    () =>
      deriveThemePalette({
        effectiveMode: variant,
        lightTheme,
        darkTheme,
        blackTheme,
        legacyThemeKey,
      }),
    [variant, lightTheme, darkTheme, blackTheme, legacyThemeKey],
  );

  const { magenta: keywordColor, green: stringColor, blue: fnColor } = previewPalette.terminalTheme;

  return (
    <>
      <button
        type="button"
        data-testid={`theme-code-preview-toggle-${variant}`}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="settings-row w-full cursor-pointer text-left text-xs font-medium text-[var(--settings-muted)] transition-colors last:rounded-b-xl hover:bg-[var(--surface-3)] hover:text-[var(--surface-text-strong)]"
      >
        <span>{label}</span>
        {open ? (
          <IconChevronDown className="h-3.5 w-3.5 opacity-75" />
        ) : (
          <IconChevronRight className="h-3.5 w-3.5 opacity-75" />
        )}
      </button>

      {open && (
        <div
          data-testid={`theme-code-preview-panel-${variant}`}
          className="settings-block rounded-b-xl"
          style={{
            backgroundColor: previewPalette.surfaces.surface0,
            color: previewPalette.surfaces.text,
          }}
        >
          <div
            className="overflow-hidden rounded-lg border font-mono text-[11.5px] leading-relaxed"
            style={{
              borderColor: previewPalette.codeSurface.border,
              backgroundColor: previewPalette.codeSurface.background,
              color: previewPalette.codeSurface.text,
            }}
          >
            <div
              className="flex items-center justify-between border-b px-3 py-1.5 text-[10.5px]"
              style={{
                borderColor: previewPalette.codeSurface.border,
                backgroundColor: previewPalette.codeSurface.headerBackground,
                color: previewPalette.surfaces.textSubtle,
              }}
            >
              <span>theme-preview.ts</span>
              <span
                className="rounded-full px-2 py-0.5 font-sans text-[10px] font-semibold"
                style={{
                  backgroundColor: previewPalette.accentTokens.accent,
                  color: previewPalette.accentTokens.contrast,
                }}
              >
                {language === "en" ? "Accent" : "强调色"}
              </span>
            </div>
            <pre className="m-0 overflow-x-auto px-3 py-2.5">
              <code>
                <span style={{ color: previewPalette.surfaces.textSubtle }}>
                  {"// "}
                  {language === "en" ? "Live surface & accent tokens" : "当前配色与强调色效果"}
                  {"\n"}
                </span>
                <span style={{ color: keywordColor }}>export function </span>
                <span style={{ color: fnColor }}>applyTheme</span>
                <span>(mode: </span>
                <span style={{ color: stringColor }}>{`"${variant}"`}</span>
                <span>) {"{\n"}</span>
                <span>{"  return { bg: "}</span>
                <span style={{ color: stringColor }}>{`"${previewPalette.background}"`}</span>
                <span>{", accent: "}</span>
                <span style={{ color: previewPalette.accentTokens.light }}>{`"${previewPalette.accentTokens.accent}"`}</span>
                <span>{" };\n}"}</span>
              </code>
            </pre>
          </div>
        </div>
      )}
    </>
  );
}

function VariantThemeCard({
  variant,
  title,
  isActiveBadge,
  variantConfig,
  lightTheme,
  darkTheme,
  blackTheme,
  legacyThemeKey,
  language,
  t,
  onUpdateVariant,
}: {
  variant: ThemeVariantKind;
  title: string;
  isActiveBadge: boolean;
  variantConfig: ThemeVariantConfig;
  lightTheme: ThemeVariantConfig;
  darkTheme: ThemeVariantConfig;
  blackTheme: BlackThemeConfig;
  legacyThemeKey?: string;
  language: "zh" | "en";
  t: any;
  onUpdateVariant: (next: ThemeVariantConfig) => void;
}) {
  const presets = getThemePresetsForVariant(variant);
  const currentPresetValue = resolveMatchingPresetId(variant, variantConfig);

  const handlePresetChange = (nextPresetId: string) => {
    const preset = findThemePreset(variant, nextPresetId);
    if (!preset) return;
    onUpdateVariant({
      preset: preset.id,
      background: preset.background,
      foreground: preset.foreground,
      accent: preset.accent,
    });
  };

  const handleFieldChange = (field: "background" | "foreground" | "accent", nextHex: string) => {
    const updated = {
      ...variantConfig,
      [field]: nextHex,
    };
    const matchedPreset = resolveMatchingPresetId(variant, updated);
    onUpdateVariant({
      ...updated,
      preset: matchedPreset,
    });
  };

  return (
    <section className="settings-group" data-testid={`theme-card-${variant}`}>
      <div className="flex items-center gap-2">
        <h4 className="settings-heading">{title}</h4>
        {isActiveBadge && <span className="settings-status is-success">{t.themeActiveBadge}</span>}
      </div>
      <div className="settings-card">
        <div className="settings-row is-responsive">
          <label htmlFor={`theme-preset-${variant}`} className="settings-label">{t.themePreset}</label>
          <div className="settings-inline-select flex items-center gap-2">
            {currentPresetValue === "custom" && (
              <button type="button" onClick={() => handlePresetChange("default")} className="settings-button">
                {t.themeResetPreset}
              </button>
            )}
            <select
              id={`theme-preset-${variant}`}
              data-testid={`theme-preset-select-${variant}`}
              value={currentPresetValue}
              onChange={(e) => handlePresetChange(e.target.value)}
              className="settings-field"
            >
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {language === "en" ? preset.nameEn : preset.nameZh}
                </option>
              ))}
              {currentPresetValue === "custom" && (
                <option value="custom">{t.themeCustomPreset}</option>
              )}
            </select>
          </div>
        </div>

        {([["background", t.themeBackground], ["foreground", t.themeForeground], ["accent", t.themeAccent]] as const).map(([field, label]) => (
          <ThemeColorRow
            key={field}
            variant={variant}
            themeName={title}
            field={field}
            label={label}
            value={variantConfig[field]}
            onChange={(hex) => handleFieldChange(field, hex)}
          />
        ))}
        <ThemeCardCodePreview
          variant={variant}
          lightTheme={lightTheme}
          darkTheme={darkTheme}
          blackTheme={blackTheme}
          legacyThemeKey={legacyThemeKey}
          language={language}
          label={t.themeCodePreview}
        />
      </div>
    </section>
  );
}

export default function AppearanceThemeSettings({
  config,
  setConfig,
  language,
  t,
}: AppearanceThemeSettingsProps) {
  const effectiveThemeMode = useEffectiveThemeMode();
  const currentMode = (config.themeMode || "dark") as "system" | "light" | "dark" | "black";

  const lightTheme = useMemo(
    () =>
      normalizeThemeVariantConfig(
        "light",
        config.lightTheme,
        config.theme && config.theme in CLASSIC_ACCENT_SWATCHES
          ? CLASSIC_ACCENT_SWATCHES[config.theme as keyof typeof CLASSIC_ACCENT_SWATCHES].accent
          : undefined,
      ),
    [config.lightTheme, config.theme],
  );

  const darkTheme = useMemo(
    () =>
      normalizeThemeVariantConfig(
        "dark",
        config.darkTheme,
        config.theme && config.theme in CLASSIC_ACCENT_SWATCHES
          ? CLASSIC_ACCENT_SWATCHES[config.theme as keyof typeof CLASSIC_ACCENT_SWATCHES].accent
          : undefined,
      ),
    [config.darkTheme, config.theme],
  );

  const blackTheme = useMemo(
    () =>
      normalizeBlackThemeConfig(
        config.blackTheme,
        config.theme && config.theme in CLASSIC_ACCENT_SWATCHES
          ? CLASSIC_ACCENT_SWATCHES[config.theme as keyof typeof CLASSIC_ACCENT_SWATCHES].accent
          : getDefaultBlackThemeConfig().accent,
      ),
    [config.blackTheme, config.theme],
  );

  const resolveNextLegacyThemeKey = (accentHex: string) => {
    const matched = findMatchingClassicAccentKey(accentHex);
    return matched ?? config.theme ?? "purple";
  };

  const modeOptions: Array<{
    id: "system" | "light" | "dark" | "black";
    label: string;
    icon: React.ReactNode;
  }> = [
    {
      id: "system",
      label: t.themeModeSystem,
      icon: (
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
          <line x1="8" y1="21" x2="16" y2="21" />
          <line x1="12" y1="17" x2="12" y2="21" />
        </svg>
      ),
    },
    {
      id: "light",
      label: t.themeModeLight,
      icon: (
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="5" />
          <line x1="12" y1="1" x2="12" y2="3" />
          <line x1="12" y1="21" x2="12" y2="23" />
          <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" />
          <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
          <line x1="1" y1="12" x2="3" y2="12" />
          <line x1="21" y1="12" x2="23" y2="12" />
          <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" />
          <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
        </svg>
      ),
    },
    {
      id: "dark",
      label: t.themeModeDark,
      icon: (
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
        </svg>
      ),
    },
    {
      id: "black",
      label: t.themeModeBlack,
      icon: (
        <span className="h-3.5 w-3.5 rounded-full border border-current bg-black shadow-[inset_0_0_0_2px_rgba(255,255,255,0.12)]" />
      ),
    },
  ];

  const showLightCard = currentMode === "light" || currentMode === "system";
  const showDarkCard = currentMode === "dark" || currentMode === "system";
  const showBlackCard = currentMode === "black";
  const chatWidth = normalizeChatWidth(config.chatWidth);
  const widthPercent = chatWidth === "auto" ? AUTO_CHAT_WIDTH_PERCENT : chatWidth;

  return (
    <>
      <section className="settings-group">
        <h4 className="settings-heading">{language === "en" ? "Display and typography" : "显示与排版"}</h4>
        <div className="settings-card">
          <div className="settings-row is-responsive">
            <span id="settings-theme-mode" className="settings-label">
              {language === "en" ? "Theme" : "主题模式"}
            </span>
            <div role="group" aria-labelledby="settings-theme-mode"
              className="grid grid-cols-2 gap-1 rounded-[10px] border border-[var(--surface-border)] bg-[var(--surface-0)] p-1 @min-[410px]/settings-content:grid-cols-4">
              {modeOptions.map((option) => {
                const isSelected = currentMode === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    data-testid={`theme-mode-${option.id}`}
                    aria-pressed={isSelected}
                    onClick={() => setConfig({ ...config, themeMode: option.id })}
                    className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                      isSelected
                        ? "bg-[var(--surface-3)] text-[var(--surface-text-strong)] shadow-sm ring-1 ring-[var(--surface-border)]"
                        : "text-[var(--surface-text-muted)] hover:text-[var(--surface-text-strong)]"
                    }`}
                  >
                    {option.icon}
                    <span>{option.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-row is-responsive">
            <div className="min-w-0">
              <label htmlFor="chat-width" className="settings-label">
                {t.chatWidth}
              </label>
              <p className="settings-help">{t.chatWidthDesc}</p>
            </div>
            <div className="settings-inline-select flex flex-col gap-2">
              <div className="flex items-center gap-1">
                {(["auto", 100] as const).map(value => (
                  <button
                    key={value}
                    type="button"
                    data-testid={value === "auto" ? "chat-width-auto" : "chat-width-full"}
                    aria-pressed={chatWidth === value}
                    onClick={() => setConfig({ chatWidth: value })}
                    className="rounded-md border border-transparent px-2.5 py-1 text-xs font-medium text-[var(--surface-text-muted)] hover:text-[var(--surface-text-strong)] aria-pressed:border-[var(--surface-border)] aria-pressed:bg-[var(--surface-3)] aria-pressed:text-[var(--surface-text-strong)]"
                  >
                    {value === "auto" ? t.chatWidthAuto : t.chatWidthFull}
                  </button>
                ))}
                {chatWidth !== "auto" && (
                  <output htmlFor="chat-width" className="ml-auto font-mono text-[12px] font-semibold text-[var(--surface-text-strong)]">
                    {chatWidth}%
                  </output>
                )}
              </div>
              <input
                type="range"
                id="chat-width"
                data-testid="chat-width-slider"
                min={MIN_CHAT_WIDTH_PERCENT}
                max={100}
                step={1}
                value={widthPercent}
                aria-valuetext={chatWidth === "auto" ? t.chatWidthAuto : `${chatWidth}%`}
                style={{ "--slider-progress": `${(widthPercent - MIN_CHAT_WIDTH_PERCENT) * 100 / (100 - MIN_CHAT_WIDTH_PERCENT)}%` } as React.CSSProperties}
                onChange={event => setConfig({ chatWidth: event.currentTarget.valueAsNumber })}
                className="theme-slider w-full cursor-pointer"
              />
            </div>
          </div>

          {[
            { key: "chatFontSize", id: "chat-font-size", label: t.chatFontSize, description: t.chatFontSizeDesc,
              value: Math.min(20, Math.max(10, Number(config.chatFontSize) || 13)), min: 10, max: 20 },
            { key: "sidebarFontSize", id: "sidebar-font-size", label: t.sidebarFontSize, description: t.sidebarFontSizeDesc,
              value: normalizeSidebarFontSize(config.sidebarFontSize), min: MIN_SIDEBAR_FONT_SIZE, max: MAX_SIDEBAR_FONT_SIZE },
          ].map(({ key, id, label, description, value, min, max }) => (
            <div key={id} className="settings-row is-responsive">
              <div className="min-w-0">
                <label htmlFor={id} className="settings-label">{label}</label>
                <p className="settings-help">{description}</p>
              </div>
              <div className="settings-inline-select flex items-center gap-3">
                <input
                  id={id}
                  data-testid={`${id}-slider`}
                  type="range"
                  min={min}
                  max={max}
                  step={1}
                  value={value}
                  aria-valuetext={`${value} px`}
                  style={{ "--slider-progress": `${(value - min) * 100 / (max - min)}%` } as React.CSSProperties}
                  onChange={event => setConfig({ [key]: event.currentTarget.valueAsNumber })}
                  className="theme-slider min-w-0 flex-1 cursor-pointer"
                />
                <span data-testid={`${id}-badge`} className="shrink-0 font-mono text-xs font-semibold text-[var(--surface-text-strong)]">
                  {value} px
                </span>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Light Theme Card */}
      {showLightCard && (
        <VariantThemeCard
          variant="light"
          title={t.lightThemeCard}
          isActiveBadge={currentMode === "system" && effectiveThemeMode === "light"}
          variantConfig={lightTheme}
          lightTheme={lightTheme}
          darkTheme={darkTheme}
          blackTheme={blackTheme}
          legacyThemeKey={config.theme}
          language={language}
          t={t}
          onUpdateVariant={(nextLight) =>
            setConfig({
              ...config,
              lightTheme: nextLight,
              theme: resolveNextLegacyThemeKey(nextLight.accent),
            })
          }
        />
      )}

      {/* Dark Theme Card */}
      {showDarkCard && (
        <VariantThemeCard
          variant="dark"
          title={t.darkThemeCard}
          isActiveBadge={currentMode === "system" && effectiveThemeMode === "dark"}
          variantConfig={darkTheme}
          lightTheme={lightTheme}
          darkTheme={darkTheme}
          blackTheme={blackTheme}
          legacyThemeKey={config.theme}
          language={language}
          t={t}
          onUpdateVariant={(nextDark) =>
            setConfig({
              ...config,
              darkTheme: nextDark,
              theme: resolveNextLegacyThemeKey(nextDark.accent),
            })
          }
        />
      )}

      {/* Black Theme Card (Pure Black locked surface, customizable Accent) */}
      {showBlackCard && (
        <section className="settings-group" data-testid="theme-card-black">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="settings-heading">{t.blackThemeCard}</h4>
            <span className="settings-help font-mono">
              {language === "en" ? "Pure Black #000000" : "纯黑底色 #000000"}
            </span>
          </div>
          <div className="settings-card">
            <ThemeColorRow
              variant="black"
              themeName={t.blackThemeCard}
              field="accent"
              label={t.themeAccent}
              help={language === "en"
                ? "Pure black keeps the OLED background and lets you customize the highlight color."
                : "黑色主题保留纯黑背景与高对比文字，仅自定义主题高亮色。"}
              value={blackTheme.accent}
              onChange={(hex) => setConfig({
                ...config,
                blackTheme: { accent: hex },
                theme: resolveNextLegacyThemeKey(hex),
              })}
            />
            <ThemeCardCodePreview
              variant="black"
              lightTheme={lightTheme}
              darkTheme={darkTheme}
              blackTheme={blackTheme}
              legacyThemeKey={config.theme}
              language={language}
              label={t.themeCodePreview}
            />
          </div>
        </section>
      )}
    </>
  );
}
