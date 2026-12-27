import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import {
  deriveThemePalette,
  findThemePreset,
  getDefaultBlackThemeConfig,
  getDefaultThemeVariantConfig,
  normalizeHexColor,
  resolveEffectiveThemeMode,
  type DerivedThemePalette,
  type ResolvedThemeMode,
  type ThemeVariantConfig,
  type ThemeVariantKind,
} from "../../src/lib/themePresets";

export type MobileThemeMode = "system" | "light" | "dark" | "black";

export interface MobileThemeState {
  mode: MobileThemeMode;
  lightPreset: string;
  darkPreset: string;
  blackAccent: string;
}

export interface MobileThemeController {
  theme: MobileThemeMode;
  effectiveMode: ResolvedThemeMode;
  systemPrefersLight: boolean;
  lightPreset: string;
  darkPreset: string;
  blackAccent: string;
  palette: DerivedThemePalette;
  setTheme: (mode: string) => void;
  setLightPreset: (presetId: string) => void;
  setDarkPreset: (presetId: string) => void;
  setBlackAccent: (hex: string) => void;
}

const STORAGE_KEY = "main.remote.theme.v3";
const LEGACY_V2_KEY = "main.remote.theme.v2";
const LEGACY_V1_KEY = "main.remote.theme";
const COLOR_SCHEME_QUERY = "(prefers-color-scheme: light)";

function readSystemPrefersLight(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(COLOR_SCHEME_QUERY).matches;
}

function normalizeMobileThemeMode(raw: unknown): MobileThemeMode {
  if (raw === "light" || raw === "dark" || raw === "black" || raw === "system") {
    return raw;
  }
  return "system";
}

function normalizePresetId(kind: ThemeVariantKind, raw: unknown): string {
  if (typeof raw === "string" && findThemePreset(kind, raw)) {
    return raw;
  }
  return "default";
}

function defaultMobileThemeState(): MobileThemeState {
  return {
    mode: "system",
    lightPreset: "default",
    darkPreset: "default",
    blackAccent: getDefaultBlackThemeConfig().accent,
  };
}

function normalizeMobileThemeState(raw: unknown): MobileThemeState {
  if (!raw || typeof raw !== "object") return defaultMobileThemeState();
  const obj = raw as Record<string, unknown>;
  return {
    mode: normalizeMobileThemeMode(obj.mode),
    lightPreset: normalizePresetId("light", obj.lightPreset),
    darkPreset: normalizePresetId("dark", obj.darkPreset),
    blackAccent: normalizeHexColor(obj.blackAccent, getDefaultBlackThemeConfig().accent),
  };
}

function sameState(a: MobileThemeState, b: MobileThemeState): boolean {
  return a.mode === b.mode &&
    a.lightPreset === b.lightPreset &&
    a.darkPreset === b.darkPreset &&
    a.blackAccent === b.blackAccent;
}

function readStoredMobileTheme(): MobileThemeState {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed: unknown = JSON.parse(saved);
      if (parsed && typeof parsed === "object") {
        return normalizeMobileThemeState(parsed);
      }
    }
    const legacy = localStorage.getItem(LEGACY_V2_KEY) ?? localStorage.getItem(LEGACY_V1_KEY);
    return {
      ...defaultMobileThemeState(),
      mode: normalizeMobileThemeMode(legacy),
    };
  } catch {
    return defaultMobileThemeState();
  }
}

function buildVariantConfig(kind: ThemeVariantKind, presetId: string): ThemeVariantConfig {
  const preset = findThemePreset(kind, presetId);
  if (preset) {
    return {
      preset: preset.id,
      background: preset.background,
      foreground: preset.foreground,
      accent: preset.accent,
    };
  }
  return getDefaultThemeVariantConfig(kind);
}

function deriveMobilePalette(state: MobileThemeState, systemPrefersLight: boolean): DerivedThemePalette {
  const effectiveMode = resolveEffectiveThemeMode(state.mode, systemPrefersLight);
  return deriveThemePalette({
    effectiveMode,
    lightTheme: buildVariantConfig("light", state.lightPreset),
    darkTheme: buildVariantConfig("dark", state.darkPreset),
    blackTheme: { accent: state.blackAccent },
  });
}

function setMetaContent(name: string, content: string): void {
  if (typeof document === "undefined") return;
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (meta && meta.content !== content) meta.content = content;
}

function applyMobileThemeToDom(state: MobileThemeState, systemPrefersLight: boolean): DerivedThemePalette {
  const palette = deriveMobilePalette(state, systemPrefersLight);
  if (typeof document === "undefined") return palette;
  const { effectiveMode, preset, surfaces: s, accentTokens: a } = palette;
  const root = document.documentElement;
  root.dataset.theme = effectiveMode;
  root.dataset.themePreset = preset;
  const tokens: Record<string, string> = {
    "surface-0": s.surface0,
    "surface-1": s.surface1,
    "surface-2": s.surface2,
    "surface-3": s.surface3,
    "surface-4": s.surface4,
    "surface-elevated": s.surface2,
    "surface-border": s.surfaceBorder,
    "surface-border-soft": s.surfaceBorderSoft,
    "surface-text": s.text,
    "surface-text-strong": s.textStrong,
    "surface-text-muted": s.textMuted,
    "surface-text-subtle": s.textSubtle,
    "surface-scrollbar": s.scrollbar,
    "surface-scrollbar-hover": s.scrollbarHover,
    accent: a.accent,
    "accent-light": a.light,
    "accent-hover": a.hover,
    "accent-subtle": a.subtle,
    "accent-subtle-border": a.subtleBorder,
    "accent-contrast": a.contrast,
  };
  for (const [name, color] of Object.entries(tokens)) {
    root.style.setProperty("--" + name, color);
  }
  const colorScheme = state.mode === "system"
    ? "light dark"
    : effectiveMode === "light" ? "light" : "dark";
  setMetaContent("color-scheme", colorScheme);
  setMetaContent("theme-color", s.surface0);
  return palette;
}

export function applyInitialMobileTheme(): void {
  applyMobileThemeToDom(readStoredMobileTheme(), readSystemPrefersLight());
}

export function useTheme(): MobileThemeController {
  const [state, setState] = useState<MobileThemeState>(() => readStoredMobileTheme());
  const [systemPrefersLight, setSystemPrefersLight] = useState<boolean>(() => readSystemPrefersLight());

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(COLOR_SCHEME_QUERY);
    setSystemPrefersLight(media.matches);
    const onChange = (event: MediaQueryListEvent) => setSystemPrefersLight(event.matches);
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY && event.key !== null) return;
      const next = readStoredMobileTheme();
      setState(prev => (sameState(prev, next) ? prev : next));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const palette = useMemo(
    () => deriveMobilePalette(state, systemPrefersLight),
    [state, systemPrefersLight],
  );

  useLayoutEffect(() => {
    applyMobileThemeToDom(state, systemPrefersLight);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Per-tab fallback when storage is restricted.
    }
  }, [state, systemPrefersLight]);

  const setTheme = useCallback((mode: string) => {
    const nextMode = normalizeMobileThemeMode(mode);
    setState(prev => (prev.mode === nextMode ? prev : { ...prev, mode: nextMode }));
  }, []);

  const setLightPreset = useCallback((presetId: string) => {
    const nextPreset = normalizePresetId("light", presetId);
    setState(prev => (prev.lightPreset === nextPreset ? prev : { ...prev, lightPreset: nextPreset }));
  }, []);

  const setDarkPreset = useCallback((presetId: string) => {
    const nextPreset = normalizePresetId("dark", presetId);
    setState(prev => (prev.darkPreset === nextPreset ? prev : { ...prev, darkPreset: nextPreset }));
  }, []);

  const setBlackAccent = useCallback((hex: string) => {
    const nextAccent = normalizeHexColor(hex, getDefaultBlackThemeConfig().accent);
    setState(prev => (prev.blackAccent === nextAccent ? prev : { ...prev, blackAccent: nextAccent }));
  }, []);

  return {
    theme: state.mode,
    effectiveMode: palette.effectiveMode,
    systemPrefersLight,
    lightPreset: state.lightPreset,
    darkPreset: state.darkPreset,
    blackAccent: state.blackAccent,
    palette,
    setTheme,
    setLightPreset,
    setDarkPreset,
    setBlackAccent,
  };
}
