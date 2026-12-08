import { useState } from "react";
import { MoonIcon, SunIcon } from "./Icons";
import { themeMode, toggleTheme } from "../theme";

export function ThemeToggle() {
  const [mode, setMode] = useState(themeMode);
  const dark = mode === "dark";
  return (
    <button
      className="btn btn-ghost btn-sm icon-btn"
      onClick={() => setMode(toggleTheme())}
      title={dark ? "当前深色，点击切到浅色" : "当前浅色，点击切到深色"}
      aria-label={dark ? "切换到浅色主题" : "切换到深色主题"}
      aria-pressed={dark}
    >
      {dark ? <MoonIcon /> : <SunIcon />}
    </button>
  );
}
