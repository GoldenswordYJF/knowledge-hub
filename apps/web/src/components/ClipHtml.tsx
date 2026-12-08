import { useLayoutEffect, useRef } from "react";

type Rgb = { r: number; g: number; b: number; a: number };

const parse = (s: string): Rgb | null => {
  const nums = /rgba?\(([^)]+)\)/.exec(s)?.[1];
  if (!nums) return null;
  const [r = 0, g = 0, b = 0, a = 1] = nums.split(",").map(Number);
  return { r, g, b, a };
};
const lum = ({ r, g, b }: Rgb) => {
  const f = (v: number) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const over = (top: Rgb, bottom: Rgb): Rgb => ({
  r: top.a * top.r + (1 - top.a) * bottom.r,
  g: top.a * top.g + (1 - top.a) * bottom.g,
  b: top.a * top.b + (1 - top.a) * bottom.b,
  a: 1,
});
const contrast = (a: Rgb, b: Rgb) => {
  const x = lum(a);
  const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const hasOwnText = (el: Element) =>
  Array.from(el.childNodes).some((n) => n.nodeType === 3 && !!n.textContent?.trim());

function effectiveBg(root: HTMLElement, el: Element): Rgb {
  for (let e: Element | null = el; e && e !== root.parentElement; e = e.parentElement) {
    const c = parse(getComputedStyle(e).backgroundColor);
    if (c && c.a > 0.5) return c;
  }
  return { r: 255, g: 255, b: 255, a: 1 };
}

/** 把颜色换到指定亮度（保色相、限饱和度）：深底提亮、浅底压暗，语法颜色仍有区分。 */
const withLightness = ({ r, g, b }: Rgb, L: number) => {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const d = max - min;
  if (d < 1e-4) {
    const v = Math.round(L * 255);
    return `rgb(${v},${v},${v})`;
  }
  const l0 = (max + min) / 2;
  let h: number;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  h = (h * 60 + 360) % 360;
  const s = Math.min(d / (1 - Math.abs(2 * l0 - 1)), 0.6);
  const c = (1 - Math.abs(2 * L - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = L - c / 2;
  const rgb = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return `rgb(${rgb.map((v) => Math.round((v + m) * 255)).join(",")})`;
};

/**
 * 剪藏 HTML 只带内联样式，原站写在页面 CSS 里的配色在抓取时丢了：
 * 白字没了深底（表头、深色标题条），深字也没了浅底。白纸上一律是浅底，
 * 于是按文字亮度补齐配对——浅色字给深底、深色字维持白纸；原文自带底色的不动。
 * 代码块例外：`.md pre` 是深底，而原文深灰字（如 rgb(47,58,64)）丢了浅底后正好压上，按对比度提亮。
 */
function fixTextContrast(root: HTMLElement) {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
    if (!hasOwnText(el) || el.closest("pre")) continue;
    const color = getComputedStyle(el).color;
    const fg = parse(color);
    if (!fg || lum(fg) < 0.6) continue;
    const bg = effectiveBg(root, el);
    if (lum(bg) < 0.6) continue;
    // 取「同色的最外层」：整段白字横幅该整块加深，而不是给每个 span 套小色块。
    let target: HTMLElement = el;
    for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
      if (getComputedStyle(p).color !== color) break;
      target = p;
    }
    if (target.style.backgroundColor) continue;
    target.style.backgroundColor = "#23262e";
  }

  // 原文自带的配对也可能只丢了一半（蓝底徽标保住了底色，白字却回落到父级深灰）。
  // 对比不足 3:1 的按底色调字色。
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
    if (!hasOwnText(el) || el.closest("pre")) continue;
    const fg = parse(getComputedStyle(el).color);
    if (!fg) continue;
    const bg = effectiveBg(root, el);
    const fgv = fg.a < 0.999 ? over(fg, bg) : fg;
    if (contrast(fgv, bg) >= 3) continue;
    el.style.color = lum(bg) < 0.45 ? "#fff" : "#1f2328";
  }

  // 代码块要么丢了深底（深灰字压在 .md pre 深底上），要么保留浅底但语法字还是深色主题的浅色
  // （浅蓝/浅灰压在近白底上）。按底色亮度把字色移到可读端：深底提亮到 0.8，浅底压暗到 0.28，色相不动。
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("pre, pre *"))) {
    if (!hasOwnText(el)) continue;
    const fg = parse(getComputedStyle(el).color);
    if (!fg) continue;
    const bg = effectiveBg(root, el);
    const fgv = fg.a < 0.999 ? over(fg, bg) : fg;
    if (contrast(fgv, bg) >= 3) continue;
    el.style.color = withLightness(fgv, lum(bg) >= 0.6 ? 0.28 : 0.8);
  }
}

/** 剪藏插图常以行内/浮动方式排版，白纸上贴左；宽度够大的内容图统一块级居中，行内小图标不动。 */
function centerMedia(root: HTMLElement) {
  const place = (img: HTMLImageElement) => {
    if (Math.max(img.naturalWidth, Number(img.getAttribute("width")) || 0) < 120) return;
    img.style.display = "block";
    img.style.float = "none";
    img.style.margin = "12px auto";
  };
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>("img"))) {
    if (img.complete) place(img);
    else img.addEventListener("load", () => place(img), { once: true });
  }
}

/** 网页剪藏正文：按原版 HTML 渲染，挂载后补配色、居中插图。 */
export function ClipHtml({ html }: { html: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    fixTextContrast(ref.current);
    centerMedia(ref.current);
  }, [html]);
  return <div ref={ref} className="md md-html" dangerouslySetInnerHTML={{ __html: html }} />;
}
