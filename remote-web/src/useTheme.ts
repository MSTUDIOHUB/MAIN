import { useLayoutEffect, useState } from "react";
import { deriveThemePalette, resolveEffectiveThemeMode, type DerivedThemePalette } from "../../src/lib/themePresets";

type Appearance = Pick<DerivedThemePalette, "effectiveMode" | "surfaces" | "accentTokens">;

export function useTheme(appearance?: Appearance) {
  const [theme, setTheme] = useState(() => {
    try {
      // The previous web app wrote "system" on first visit, even when the
      // user never opened the theme menu. Preserve explicit color overrides.
      const old = localStorage.getItem("main.remote.theme");
      return localStorage.getItem("main.remote.theme.v2") || (old && old !== "system" ? old : "host");
    } catch { return "host"; }
  });
  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const { effectiveMode, surfaces: s, accentTokens: a } = theme === "host" && appearance
        ? appearance : deriveThemePalette({ effectiveMode: resolveEffectiveThemeMode(theme === "host" ? "system" : theme, media.matches) });
      const root = document.documentElement;
      root.dataset.theme = effectiveMode;
      const tokens = {
        "surface-0": s.surface0, "surface-1": s.surface1, "surface-2": s.surface2, "surface-3": s.surface3,
        "surface-4": s.surface4, "surface-border": s.surfaceBorder, "surface-border-soft": s.surfaceBorderSoft,
        "surface-text": s.text, "surface-text-strong": s.textStrong, "surface-text-muted": s.textMuted,
        "surface-text-subtle": s.textSubtle, "surface-scrollbar": s.scrollbar, "surface-scrollbar-hover": s.scrollbarHover,
        accent: a.accent, "accent-light": a.light, "accent-hover": a.hover, "accent-subtle": a.subtle,
        "accent-subtle-border": a.subtleBorder, "accent-contrast": a.contrast,
      };
      for (const [name, color] of Object.entries(tokens)) root.style.setProperty("--" + name, color);
    };
    apply();
    try { localStorage.setItem("main.remote.theme.v2", theme); } catch { /* Per-tab preference */ }
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme, appearance]);
  return { theme, setTheme };
}
