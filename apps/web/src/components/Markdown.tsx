import React, { Suspense, lazy, type ReactNode } from "react";

/** 引擎只在真遇到 mermaid 围栏时才落进页面：主包因此不含任何绘图代码。 */
const LazyMermaid = lazy(() => import("./MermaidDiagram"));

/** 安全的最小 Markdown 渲染：只生成 React 元素，不注入 HTML。 */
export function Markdown({ text }: { text: string }) {
  return <div className="md">{parseBlocks(text)}</div>;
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

function parseBlocks(src: string): ReactNode[] {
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
        out.push(<MermaidSource key={key++} code={body} />);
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
      if (!cur || /^(#{1,4}\s|```|>|[-*]\s|\d+[.)]\s)/.test(cur)) break;
      para.push(cur);
      i += 1;
    }
    out.push(<p key={key++}>{inline(para.join(" "))}</p>);
  }
  return out;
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

function inline(text: string): ReactNode[] {
  const parts = text.split(
    /(!\[[^\]]*\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`|\[c\d+\]|\[[^\]]+\]\([^)]+\))/g,
  );
  return parts.filter(Boolean).map((part, i) => {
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