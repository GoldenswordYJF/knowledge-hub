import React, { Suspense, lazy, type ReactNode } from "react";
import { MathTex } from "./Math";

/** 引擎只在真遇到 mermaid 围栏时才落进页面：主包因此不含任何绘图代码。 */
const LazyMermaid = lazy(() => import("./MermaidDiagram"));

/**
 * 安全的最小 Markdown 渲染：只生成 React 元素，不注入 HTML。
 * `streaming` 为真时 mermaid 围栏先显示源码，等答复结束再渲染，避免逐字重绘引擎。
 */
export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return <div className="md">{parseBlocks(text, streaming)}</div>;
}

function CodeBlock(code: string, key: number): ReactNode {
  return (
    <pre key={key}>
      <code>{code}</code>
    </pre>
  );
}

/** `.mmd` 文件页与正文围栏共用同一渲染器，也就共用同一套门禁（64 KB / 8 秒 / strict）。 */
export function MermaidSource({ code }: { code: string }) {
  return (
    <Suspense fallback={<pre>
      <code>{code}</code>
    </pre>}>
      <LazyMermaid code={code} />
    </Suspense>
  );
}

function parseBlocks(src: string, streaming: boolean): ReactNode[] {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    const mathBlock = takeDisplayMath(lines, i);
    if (mathBlock) {
      out.push(<MathTex key={key++} tex={mathBlock.tex} display />);
      i = mathBlock.next;
      continue;
    }
    if (trimmed.startsWith("```")) {
      const info = trimmed.slice(3).trim();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      const body = code.join("\n");
      if (/^mermaid\b/i.test(info)) {
        out.push(streaming ? CodeBlock(body, key++) : <MermaidSource key={key++} code={body} />);
        continue;
      }
      out.push(CodeBlock(body, key++));
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const level = heading[1]!.length;
      const content = inline(heading[2]!);
      out.push(
        level === 1 ? <h1 key={key++}>{content}</h1>
        : level === 2 ? <h2 key={key++}>{content}</h2>
        : level === 3 ? <h3 key={key++}>{content}</h3>
        : <h4 key={key++}>{content}</h4>,
      );
      i += 1;
      continue;
    }
    if (/^>\s?/.test(trimmed)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? "").trim())) {
        quote.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(<blockquote key={key++}>{inline(quote.join(" "))}</blockquote>);
      continue;
    }
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1] ?? "")) {
      const headers = splitRow(trimmed);
      const aligns = splitRow(lines[i + 1] ?? "").map((c) => {
        const t = c.trim();
        if (t.startsWith(":") && t.endsWith(":")) return "center" as const;
        if (t.endsWith(":")) return "right" as const;
        return "left" as const;
      });
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const cur = (lines[i] ?? "").trim();
        if (!cur || !cur.includes("|")) break;
        rows.push(splitRow(cur));
        i += 1;
      }
      const columnCount = Math.max(headers.length, ...rows.map((row) => row.length));
      out.push(
        <div className="md-table-wrap" key={key++}>
          <table>
            <thead>
              <tr>
                {Array.from({ length: columnCount }, (_, j) => (
                  <th key={j} style={{ textAlign: aligns[j] ?? "left" }}>{inline(headers[j] ?? "")}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {Array.from({ length: columnCount }, (_, ci) => (
                    <td key={ci} style={{ textAlign: aligns[ci] ?? "left" }}>{inline(row[ci] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? "").trim())) {
        items.push(<li key={key++}>{inline((lines[i] ?? "").trim().replace(/^[-*]\s+/, ""))}</li>);
        i += 1;
      }
      out.push(<ul key={key++}>{items}</ul>);
      continue;
    }
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test((lines[i] ?? "").trim())) {
        items.push(<li key={key++}>{inline((lines[i] ?? "").trim().replace(/^\d+[.)]\s+/, ""))}</li>);
        i += 1;
      }
      out.push(<ol key={key++}>{items}</ol>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? "").trim();
      if (!cur || /^(#{1,4}\s|```|>|[-*]\s|\d+[.)]\s|\$\$|\\\[)/.test(cur)) break;
      para.push(cur);
      i += 1;
    }
    out.push(<p key={key++}>{inline(para.join(" "))}</p>);
  }
  return out;
}

/** 块级公式：`$$…$$` / `\[…\]`，可跨行；未闭合返回 null 交给普通段落。 */
function takeDisplayMath(lines: string[], i: number): { tex: string; next: number } | null {
  const first = (lines[i] ?? "").trim();
  for (const [open, close] of [["$$", "$$"], ["\\[", "\\]"]] as const) {
    if (!first.startsWith(open)) continue;
    const rest = first.slice(open.length);
    if (rest.endsWith(close)) {
      const tex = rest.slice(0, -close.length).trim();
      return tex ? { tex, next: i + 1 } : null;
    }
    const body = [rest];
    let j = i + 1;
    while (j < lines.length) {
      const cur = (lines[j] ?? "").trim();
      if (cur.endsWith(close)) {
        body.push(cur.slice(0, -close.length));
        const tex = body.join("\n").trim();
        return tex ? { tex, next: j + 1 } : null;
      }
      body.push(lines[j] ?? "");
      j += 1;
    }
    return null;
  }
  return null;
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSep(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function safeUrl(raw: string): string | null {
  const url = raw.trim();
  return /^(https?:\/\/|\/|\.{1,2}\/)/i.test(url) ? url : null;
}

/** 行内公式的“像公式”判定：排除价格/美元等普通 `$…$` 片段。与安卓阅读页同一启发式。 */
function looksLikeMath(body: string): boolean {
  if (!body || body.length > 300) return false;
  if (body.includes("\n")) return false;
  if (/^\s|\s$/.test(body)) return false;
  return (
    /[\\^_{}=<>]/.test(body) ||
    /[A-Za-z]/.test(body) ||
    (/[0-9]/.test(body) && /[+\-*/]/.test(body))
  );
}

function inline(text: string): ReactNode[] {
  const parts = text.split(
    /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?=\S)[^$\n]{1,300}?(?<=\S)\$|!\[[^\]]*\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`|\[c\d+\]|\[[^\]]+\]\([^)]+\))/g,
  );
  return parts.filter(Boolean).map((part, i) => {
    if (part.startsWith("$$") && part.endsWith("$$") && part.length > 4) {
      return <MathTex key={i} tex={part.slice(2, -2)} display />;
    }
    if (part.startsWith("\\[") && part.endsWith("\\]") && part.length > 4) {
      return <MathTex key={i} tex={part.slice(2, -2)} display />;
    }
    if (part.startsWith("\\(") && part.endsWith("\\)") && part.length > 4) {
      return <MathTex key={i} tex={part.slice(2, -2)} display={false} />;
    }
    if (part.startsWith("$") && part.endsWith("$") && part.length > 2) {
      const body = part.slice(1, -1);
      return looksLikeMath(body) ? <MathTex key={i} tex={body} display={false} /> : <span key={i}>{part}</span>;
    }
    const img = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(part);
    if (img) {
      const src = safeUrl(img[2]!);
      return src ? <img key={i} className="md-img" src={src} alt={img[1]!} loading="lazy" /> : <span key={i}>{img[1]}</span>;
    }
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    if (/^\[c\d+\]$/.test(part)) return <span className="cite-ref" key={i}>{part}</span>;
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
    if (link) {
      const href = safeUrl(link[2]!);
      if (!href) return <span key={i}>{link[1]}</span>;
      return (
        <a key={i} href={href} target="_blank" rel="noreferrer">
          {link[1]}
        </a>
      );
    }
    return <span key={i}>{part}</span>;
  });
}