export type ThemeMode = "light" | "dark";

const KEY = "kh.theme";
const QUERY = "(prefers-color-scheme: dark)";

/** 用户点过图标就以本地选择为准；没点过时按系统配色给初始值。 */
export function themeMode(): ThemeMode {
  const v = localStorage.getItem(KEY);
  if (v === "light" || v === "dark") return v;
  return window.matchMedia(QUERY).matches ? "dark" : "light";
}

export function applyTheme(mode: ThemeMode): void {
  document.documentElement.dataset.theme = mode;
  document.documentElement.style.colorScheme = mode;
}

export function toggleTheme(): ThemeMode {
  const next: ThemeMode = themeMode() === "dark" ? "light" : "dark";
  localStorage.setItem(KEY, next);
  applyTheme(next);
  return next;
}
