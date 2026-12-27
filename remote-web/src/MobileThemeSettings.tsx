import {
  CLASSIC_ACCENT_KEYS,
  CLASSIC_ACCENT_SWATCHES,
  DARK_THEME_PRESETS,
  LIGHT_THEME_PRESETS,
  findMatchingClassicAccentKey,
  type ClassicAccentKey,
  type ThemePresetDefinition,
} from "../../src/lib/themePresets";
import type { MobileThemeController, MobileThemeMode } from "./useTheme";
import "./mobile-theme.css";

function ModeIcon({ mode }: { mode: MobileThemeMode }) {
  if (mode === "system") {
    return (
      <svg className="theme-mode-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2" y="3" width="20" height="14" rx="2" ry="2" />
        <line x1="8" y1="21" x2="16" y2="21" />
        <line x1="12" y1="17" x2="12" y2="21" />
      </svg>
    );
  }
  if (mode === "light") {
    return (
      <svg className="theme-mode-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
    );
  }
  if (mode === "dark") {
    return (
      <svg className="theme-mode-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
      </svg>
    );
  }
  return <span className="theme-mode-black-dot" aria-hidden="true" />;
}

function CheckMark() {
  return (
    <svg className="theme-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="3.2 8.4 6.5 11.7 12.8 4.8" />
    </svg>
  );
}

export function ThemeModeSelect({
  preference,
  zh,
  compactLabel,
}: {
  preference: MobileThemeController;
  zh: boolean;
  compactLabel?: boolean;
}) {
  const systemLabel = compactLabel
    ? (zh ? "跟随系统" : "System")
    : zh
      ? (preference.systemPrefersLight ? "跟随系统（当前浅色）" : "跟随系统（当前深色）")
      : (preference.systemPrefersLight ? "System (Light)" : "System (Dark)");

  return (
    <select
      value={preference.theme}
      aria-label={zh ? "网页主题" : "Web theme"}
      onChange={e => preference.setTheme(e.target.value)}
    >
      <option value="system">{systemLabel}</option>
      <option value="light">{zh ? "浅色" : "Light"}</option>
      <option value="dark">{zh ? "深色" : "Dark"}</option>
      <option value="black">{zh ? "黑色" : "Black"}</option>
    </select>
  );
}

function PresetGrid({
  kind,
  presets,
  selectedId,
  zh,
  onSelect,
}: {
  kind: "light" | "dark";
  presets: readonly ThemePresetDefinition[];
  selectedId: string;
  zh: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="theme-preset-grid" role="group" aria-label={kind === "light" ? (zh ? "浅色预设配色" : "Light presets") : (zh ? "深色预设配色" : "Dark presets")}>
      {presets.map(preset => {
        const selected = preset.id === selectedId;
        const name = zh ? preset.nameZh : preset.nameEn;
        return (
          <button
            key={preset.id}
            type="button"
            className="theme-preset-btn"
            data-testid={`mobile-theme-preset-${kind}-${preset.id}`}
            aria-pressed={selected}
            onClick={() => onSelect(preset.id)}
          >
            <span
              className="theme-swatch"
              style={{ backgroundColor: preset.background, borderColor: preset.foreground + "33" }}
              aria-hidden="true"
            >
              <span className="theme-swatch-dot" style={{ backgroundColor: preset.foreground }} />
              <span className="theme-swatch-dot" style={{ backgroundColor: preset.accent }} />
            </span>
            <span className="theme-preset-name">{name}</span>
            {selected && <CheckMark />}
          </button>
        );
      })}
    </div>
  );
}

export function MobileThemeSettings({
  preference,
  zh,
  variant = "panel",
}: {
  preference: MobileThemeController;
  zh: boolean;
  variant?: "panel" | "dialog";
}) {
  const { theme, effectiveMode, systemPrefersLight } = preference;
  const activeBlackKey: ClassicAccentKey = findMatchingClassicAccentKey(preference.blackAccent) ?? "purple";
  const showLight = theme === "light" || theme === "system";
  const showDark = theme === "dark" || theme === "system";
  const showBlack = theme === "black";

  if (variant === "dialog") {
    return (
      <div className="mobile-theme-dialog" data-testid="mobile-theme-dialog">
        <label>
          {zh ? "网页主题" : "Web theme"}
          <ThemeModeSelect preference={preference} zh={zh} />
        </label>
        {showLight && (
          <label>
            {zh ? "浅色配色" : "Light preset"}
            <select
              data-testid="mobile-light-preset-select"
              aria-label={zh ? "浅色配色" : "Light preset"}
              value={preference.lightPreset}
              onChange={e => preference.setLightPreset(e.target.value)}
            >
              {LIGHT_THEME_PRESETS.map(preset => (
                <option key={preset.id} value={preset.id}>
                  {zh ? preset.nameZh : preset.nameEn}
                </option>
              ))}
            </select>
          </label>
        )}
        {showDark && (
          <label>
            {zh ? "深色配色" : "Dark preset"}
            <select
              data-testid="mobile-dark-preset-select"
              aria-label={zh ? "深色配色" : "Dark preset"}
              value={preference.darkPreset}
              onChange={e => preference.setDarkPreset(e.target.value)}
            >
              {DARK_THEME_PRESETS.map(preset => (
                <option key={preset.id} value={preset.id}>
                  {zh ? preset.nameZh : preset.nameEn}
                </option>
              ))}
            </select>
          </label>
        )}
        {showBlack && (
          <label>
            {zh ? "黑色强调色" : "Black accent"}
            <select
              data-testid="mobile-black-accent-select"
              aria-label={zh ? "黑色强调色" : "Black accent"}
              value={activeBlackKey}
              onChange={e => {
                const key = e.target.value as ClassicAccentKey;
                const swatch = CLASSIC_ACCENT_SWATCHES[key];
                if (swatch) preference.setBlackAccent(swatch.accent);
              }}
            >
              {CLASSIC_ACCENT_KEYS.map(key => (
                <option key={key} value={key}>
                  {CLASSIC_ACCENT_SWATCHES[key].name}
                </option>
              ))}
            </select>
          </label>
        )}
        <p className="muted mobile-theme-note">
          {zh ? "仅影响当前浏览器，不会同步到电脑" : "Applies to this browser only; never synced with the computer"}
        </p>
      </div>
    );
  }

  const modeOptions: Array<{ id: MobileThemeMode; label: string }> = [
    { id: "system", label: zh ? "跟随系统" : "System" },
    { id: "light", label: zh ? "浅色" : "Light" },
    { id: "dark", label: zh ? "深色" : "Dark" },
    { id: "black", label: zh ? "黑色" : "Black" },
  ];

  return (
    <section className="mobile-theme-panel" data-testid="mobile-theme-panel">
      <div className="mobile-theme-head">
        <strong>{zh ? "手机端主题" : "Mobile theme"}</strong>
        <p className="muted">
          {zh
            ? "仅控制当前手机网页端，不会同步或修改电脑端主题"
            : "Controls this mobile web view only. Never syncs with or changes the computer theme."}
        </p>
      </div>

      <div className="theme-mode-grid" role="group" aria-label={zh ? "外观模式" : "Appearance"}>
        {modeOptions.map(option => {
          const selected = theme === option.id;
          return (
            <button
              key={option.id}
              type="button"
              className="theme-mode-btn"
              data-testid={`mobile-theme-mode-${option.id}`}
              aria-pressed={selected}
              onClick={() => preference.setTheme(option.id)}
            >
              <ModeIcon mode={option.id} />
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>

      {theme === "system" && (
        <p className="muted mobile-theme-system-status">
          {zh
            ? `当前跟随设备系统：${systemPrefersLight ? "浅色" : "深色"}`
            : `Following device system: ${systemPrefersLight ? "Light" : "Dark"}`}
        </p>
      )}

      {showLight && (
        <div className="mobile-theme-card" data-testid="mobile-theme-card-light">
          <div className="mobile-theme-card-head">
            <span>{zh ? "浅色主题 · 预设配色" : "Light Theme · Presets"}</span>
            {theme === "system" && effectiveMode === "light" && (
              <span className="mobile-theme-active-pill">{zh ? "当前生效" : "Active"}</span>
            )}
          </div>
          <PresetGrid
            kind="light"
            presets={LIGHT_THEME_PRESETS}
            selectedId={preference.lightPreset}
            zh={zh}
            onSelect={preference.setLightPreset}
          />
        </div>
      )}

      {showDark && (
        <div className="mobile-theme-card" data-testid="mobile-theme-card-dark">
          <div className="mobile-theme-card-head">
            <span>{zh ? "深色主题 · 预设配色" : "Dark Theme · Presets"}</span>
            {theme === "system" && effectiveMode === "dark" && (
              <span className="mobile-theme-active-pill">{zh ? "当前生效" : "Active"}</span>
            )}
          </div>
          <PresetGrid
            kind="dark"
            presets={DARK_THEME_PRESETS}
            selectedId={preference.darkPreset}
            zh={zh}
            onSelect={preference.setDarkPreset}
          />
        </div>
      )}

      {showBlack && (
        <div className="mobile-theme-card" data-testid="mobile-theme-card-black">
          <div className="mobile-theme-card-head">
            <span>{zh ? "黑色主题 · 强调色" : "Black Theme · Accent"}</span>
            <span className="mobile-theme-hex-label">{zh ? "纯黑底色 #000000" : "Pure Black #000000"}</span>
          </div>
          <div className="theme-accent-grid" role="group" aria-label={zh ? "黑色强调色" : "Black accent"}>
            {CLASSIC_ACCENT_KEYS.map(key => {
              const swatch = CLASSIC_ACCENT_SWATCHES[key];
              const selected = activeBlackKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  className="theme-accent-btn"
                  data-testid={`mobile-theme-black-accent-${key}`}
                  aria-pressed={selected}
                  onClick={() => preference.setBlackAccent(swatch.accent)}
                >
                  <span
                    className="theme-accent-dot"
                    style={{ backgroundColor: swatch.accent }}
                    aria-hidden="true"
                  />
                  <span className="theme-preset-name">{swatch.name}</span>
                  {selected && <CheckMark />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
