import { useSyncExternalStore } from "react";

export type Viewport = "desktop" | "mobile";

const KEY = "kh.viewport";
/** 窄窗口也算手机版式：桌面拖窄时同样应该走单栏。 */
const NARROW = "(max-width: 760px)";
/** 只有「触屏且没有鼠标悬停」再叠加手机 UA 才判定为手机，避免触屏平板和带触摸屏的笔记本被误判。 */
const COARSE = "(hover: none) and (pointer: coarse)";
const PHONE_UA = /Android|HarmonyOS|iPhone|iPad|iPod|Mobile|Silk/i;

function detect(): Viewport {
  const forced = localStorage.getItem(KEY);
  if (forced === "mobile" || forced === "desktop") return forced;
  if (window.matchMedia(NARROW).matches) return "mobile";
  return window.matchMedia(COARSE).matches && PHONE_UA.test(navigator.userAgent) ? "mobile" : "desktop";
}

let current: Viewport = typeof window === "undefined" ? "desktop" : detect();
const listeners = new Set<() => void>();

function update() {
  const next = detect();
  if (next !== current) {
    current = next;
    document.documentElement.dataset.khViewport = next;
    listeners.forEach((l) => l());
  }
}

/** 首屏前先算一次，避免 JS 挂载后版式跳一下。 */
export function initViewport(): Viewport {
  current = detect();
  document.documentElement.dataset.khViewport = current;
  window.matchMedia(NARROW).addEventListener("change", update);
  window.matchMedia(COARSE).addEventListener("change", update);
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) update();
  });
  return current;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useViewport(): Viewport {
  return useSyncExternalStore(subscribe, () => current);
}
