/**
 * CSV/TSV → 表格片段：字节级判定换行（CRLF/LF/CR）与分隔符，再按引号状态切记录，
 * 因此字段内的换行与逗号不会把行切断。前端只渲染返回的字符串矩阵，不参与解析。
 */

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_RECORDS = 500;
const MAX_COLUMNS = 300;

const DELIMITERS: Array<{ char: string; label: string }> = [
  { char: ",", label: "逗号" },
  { char: ";", label: "分号" },
  { char: "\t", label: "制表符" },
  { char: "|", label: "竖线" },
];

export type CsvPreview = {
  header: string[];
  rows: string[][];
  columns: number;
  records: number;
  returned: number;
  ragged: number;
  delimiter: string;
  delimiterLabel: string;
  lineEnding: string;
  lineEndingLabel: string;
  lineEndings: { crlf: number; lf: number; cr: number };
  encoding: string;
  byteTruncated: boolean;
  messages: string[];
};

/** UTF-8 起始字节能否组成完整序列；不合法返回 0 表示此处不是合法 UTF-8。 */
function utf8SeqLength(b: Buffer, i: number): number {
  const c = b[i]!;
  if (c < 0x80) return 1;
  const len = c >= 0xf0 && c <= 0xf4 ? 4 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xc2 && c <= 0xdf ? 2 : 0;
  if (len === 0 || i + len > b.length) return 0;
  for (let k = 1; k < len; k++) {
    const x = b[i + k]!;
    if (x < 0x80 || x > 0xbf) return 0;
  }
  return len;
}

/**
 * 解码：整体严格 UTF-8 优先；失败时按字节段混修（HWiNFO 等导出会把中文表头写成 UTF-8、
 * 把「是/否」写成 GBK）。非 ASCII 字节多数落在非法段时判定整份 GB18030，避免纯 GBK 文件被
 * 零星巧合的合法 UTF-8 双字节对拆坏。
 */
function decode(buffer: Buffer): { text: string; encoding: string } {
  const bom = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  const body = bom ? buffer.subarray(3) : buffer;
  const bomLabel = bom ? " (BOM)" : "";
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), encoding: `UTF-8${bomLabel}` };
  } catch {
    /* 继续按混合编码修复 */
  }

  const gb = new TextDecoder("gb18030");
  const parts: string[] = [];
  let i = 0;
  let runStart = 0;
  let utf8Sequences = 0;
  let badBytes = 0;
  while (i < body.length) {
    const len = utf8SeqLength(body, i);
    if (len > 0) {
      if (len > 1) utf8Sequences++;
      i += len;
      continue;
    }
    let j = i;
    while (j < body.length && utf8SeqLength(body, j) === 0) j++;
    parts.push(body.toString("utf8", runStart, i));
    parts.push(gb.decode(body.subarray(i, j)));
    badBytes += j - i;
    i = j;
    runStart = i;
  }
  parts.push(body.toString("utf8", runStart));

  // 纯 GBK 文件里偶有字节对恰好组成合法 UTF-8；只有当合法 UTF-8 多字节序列成规模出现，
  // 才认定「主体 UTF-8、局部 GBK」，否则整份按 GB18030 解，避免把中文表头拆坏。
  if (utf8Sequences < 50) {
    return { text: gb.decode(body), encoding: `GB18030${bomLabel}` };
  }
  const label = badBytes > 0 ? `UTF-8 + GBK${bomLabel}` : `UTF-8${bomLabel}`;
  return { text: parts.join(""), encoding: label };
}

/** 引号外计数：字段里写着的分号不能用来判分隔符。 */
function countOutsideQuotes(sample: string, char: string): number {
  let count = 0;
  let quoted = false;
  for (let i = 0; i < sample.length; i++) {
    const c = sample[i];
    if (c === '"') {
      if (quoted && sample[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (!quoted && c === char) count++;
  }
  return count;
}

function pickDelimiter(text: string): { char: string; label: string } {
  const lines = text.split("\n", 50);
  const sample = lines.map((ln) => (ln.length > 2000 ? ln.slice(0, 2000) : ln)).join("\n");
  let best = DELIMITERS[0]!;
  let bestCount = 0;
  for (const d of DELIMITERS) {
    const c = countOutsideQuotes(sample, d.char);
    if (c > bestCount) {
      best = d;
      bestCount = c;
    }
  }
  return bestCount > 0 ? best : { char: "\t", label: "制表符" };
}

function parse(text: string, delimiter: string, maxRecords: number) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let total = 0;
  let maxCols = 0;
  let unclosedQuote = false;

  const pushRow = () => {
    row.push(field);
    rows.push(row);
    total++;
    if (row.length > maxCols) maxCols = row.length;
    row = [];
    field = "";
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === "") {
      quoted = true;
      continue;
    }
    if (c === delimiter) {
      row.push(field);
      field = "";
      continue;
    }
    if (c === "\n") {
      pushRow();
      if (rows.length >= maxRecords) {
        // 已经够前端渲染了，剩下只累计条数，不再存字符串。
        const rest = text.slice(i + 1);
        let extra = 0;
        let q = false;
        for (let j = 0; j < rest.length; j++) {
          const r = rest[j]!;
          if (r === '"') {
            if (q && rest[j + 1] === '"') j++;
            else q = !q;
          } else if (!q && r === "\n") extra++;
        }
        if (rest.length > 0) total += extra + (q || !rest.endsWith("\n") ? 1 : 0);
        unclosedQuote = q;
        return { rows, total, maxCols, truncated: true, unclosedQuote };
      }
      continue;
    }
    field += c;
  }
  if (field !== "" || row.length > 0) pushRow();
  unclosedQuote = quoted;
  return { rows, total, maxCols, truncated: false, unclosedQuote };
}

export function csvToTable(input: Buffer): CsvPreview {
  const byteTruncated = input.byteLength > MAX_BYTES;
  const buffer = byteTruncated ? input.subarray(0, MAX_BYTES) : input;
  const { text: raw, encoding } = decode(buffer);

  const crlf = (raw.match(/\r\n/g) ?? []).length;
  const stripped = raw.replace(/\r\n/g, "");
  const lf = (stripped.match(/\n/g) ?? []).length;
  const cr = (stripped.match(/\r/g) ?? []).length;
  const seen: Array<[keyof CsvPreview["lineEndings"], string, string]> = [
    ["crlf", "CRLF", "CRLF (Windows)"],
    ["lf", "LF", "LF (Unix)"],
    ["cr", "CR", "CR (classic Mac)"],
  ];
  const present = seen.filter(([k]) => raw.length > 0 && (k === "crlf" ? crlf : k === "lf" ? lf : cr) > 0);
  const lineEnding = present.length === 0 ? "none" : present.length === 1 ? present[0]![1] : "mixed";
  const lineEndingLabel =
    present.length === 0 ? "无换行" : present.length === 1 ? present[0]![2] : present.map(([, , l]) => l).join(" + ");

  // 换行统计基于原始字节，切分前统一成 \n，字段内的换行原样保留。
  const text = raw.replace(/\r\n?/g, "\n");
  const delimiter = pickDelimiter(text);
  const parsed = parse(text, delimiter.char, MAX_RECORDS);

  const messages: string[] = [];
  if (byteTruncated) messages.push(`文件超过 ${Math.floor(MAX_BYTES / 1024 / 1024)} MB，只解析前部分字节`);
  if (parsed.truncated) messages.push(`共 ${parsed.total} 条记录，只返回前 ${MAX_RECORDS} 条`);
  if (parsed.unclosedQuote) messages.push("存在未闭合的引号，末尾记录可能不完整");

  const natural = Math.max(parsed.maxCols, 1);
  const columns = Math.min(natural, MAX_COLUMNS);
  const header = (parsed.rows[0] ?? []).slice(0, columns);
  const rows = parsed.rows.slice(1).map((r) => {
    if (r.length > columns) return r.slice(0, columns);
    if (r.length === columns) return r;
    return [...r, ...Array<string>(columns - r.length).fill("")];
  });
  const ragged = parsed.rows.slice(1).filter((r) => r.length !== natural).length;
  if (natural > columns) messages.push(`共 ${natural} 列，只显示前 ${columns} 列`);
  if (ragged) messages.push(`${ragged} 条记录列数不齐（最多 ${natural} 列），已补齐对齐`);
  if (header.length === 1) messages.push("未检出多列分隔符，按单列展示");

  return {
    header,
    rows,
    columns,
    records: parsed.total,
    returned: rows.length,
    ragged,
    delimiter: delimiter.char,
    delimiterLabel: delimiter.label,
    lineEnding,
    lineEndingLabel,
    lineEndings: { crlf, lf, cr },
    encoding,
    byteTruncated,
    messages,
  };
}
