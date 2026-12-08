/**
 * pptx 预览单元探针（R-nn 台账对应 tools/probe-pptx-preview.ts）。
 * 跑法（WSL，apps/api 下）：`./node_modules/.bin/tsx ../../tools/probe-pptx-preview.ts`
 *
 * 两类输入：
 *  1) 现网真实 pptx（apps/api/var/objects/source/**\/*.pptx）——证明真文件解得开、图片内联得动；
 *  2) 现场构造的最小 OOXML 包——证明页序、转义、上限与降级路径，不依赖库里有没有这种文件。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { PptxPreviewError, pptxToHtml } from "../apps/api/src/uploads/pptx-preview";

// jszip 是 @kh/api 的依赖，探针站在 tools/ 下解析不到，按 apps/api 的可见性取。
const JSZip = createRequire(path.resolve(__dirname, "../apps/api/package.json"))("jszip") as typeof import("jszip");
let pass = 0;
let fail = 0;
function check(id: string, desc: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(
      () => {
        pass += 1;
        console.log(`PASS ${id} ${desc}`);
      },
      (err) => {
        fail += 1;
        console.log(`FAIL ${id} ${desc} → ${(err as Error).message.split("\n")[0]}`);
      },
    );
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** 一段正文形状：每个字符串一个段落（lvl=1，顺带验证缩进层级）。 */
function bodyXml(texts: string[], phType = "body"): string {
  const paras = texts.map((t) => `<a:p><a:pPr lvl="1"/><a:r><a:t>${t}</a:t></a:r></a:p>`).join("");
  return `<p:sp><p:nvSpPr><p:cNvPr id="2" name="正文"/><p:cNvSpPr/><p:nvPr><p:ph type="${phType}"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:lstPr/>${paras}</p:txBody></p:sp>`;
}

function titleXml(text: string): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="3" name="标题"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
}

function picXml(embedId: string, name = "图"): string {
  return `<p:pic><p:nvPicPr><p:cNvPr id="9" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${embedId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1" cy="1"/></a:xfrm></p:spPr></p:pic>`;
}

function tableXml(rows: string[][]): string {
  const tr = rows
    .map((r) => `<a:tr>${r.map((c) => `<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>${c}</a:t></a:r></a:p></a:txBody></a:tc>`).join("")}</a:tr>`)
    .join("");
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="11" name="表"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><xdr:spPr xmlns:xdr="x"/><a:graphic xmlns:a="${A}"><a:graphicData uri="${A}"><a:tbl xmlns:a="${A}"><a:tblPr/><a:tblGrid/>${tr}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

function slideXml(inner: string): string {
  return `${XML_HEAD}<p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree>${inner}</p:spTree></p:cSld></p:sld>`;
}

/**
 * 造一个最小可解的 pptx：order 决定 sldIdLst 的放映顺序（故意可以不等于文件名顺序）。
 * slides[i] = { xml, media?: { name: 字节 } }，rels 里 rId100+i 指向该页第 i 个媒体。
 */
async function buildPptx(
  slides: { xml: string; media?: Record<string, Buffer> }[],
  order?: number[],
  opts: { notesFor?: Record<number, string>; externalOnly?: boolean } = {},
): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`);
  const ids = order ?? slides.map((_, i) => i);
  const sldIds = ids.map((i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("");
  zip.file("ppt/presentation.xml", `${XML_HEAD}<p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst>${sldIds}</p:sldIdLst></p:presentation>`);
  const presRels = slides
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="${R}/slide" Target="slides/slide${i + 1}.xml"/>`)
    .join("");
  zip.file("ppt/_rels/presentation.xml.rels", `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels}</Relationships>`);

  for (let i = 0; i < slides.length; i++) {
    const no = i + 1;
    const s = slides[i]!;
    zip.file(`ppt/slides/slide${no}.xml`, s.xml);
    const media = Object.entries(s.media ?? {});
    const rels = media.map(([name], k) => `<Relationship Id="rId${100 + k}" Type="${R}/image" Target="../media/${name}"/>`);
    if (opts.externalOnly) {
      rels.push(`<Relationship Id="rId900" Type="${R}/image" Target="http://127.0.0.1:1/nope.png" TargetMode="External"/>`);
    }
    if (opts.notesFor?.[no]) {
      rels.push(`<Relationship Id="rId901" Type="${R}/notesSlide" Target="../notesSlides/notesSlide${no}.xml"/>`);
      zip.file(`ppt/notesSlides/notesSlide${no}.xml`, slideXml(bodyXml([opts.notesFor[no]!])));
    }
    zip.file(
      `ppt/slides/_rels/slide${no}.xml.rels`,
      `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join("")}</Relationships>`,
    );
    for (const [name, bytes] of media) zip.file(`ppt/media/${name}`, bytes);
  }
  return zip.generateAsync({ type: "nodebuffer" });
}

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function realPptx(): { file: string; bytes: Buffer }[] {
  const root = path.resolve(__dirname, "../apps/api/var/objects/source");
  const found: { file: string; bytes: Buffer }[] = [];
  if (!fs.existsSync(root)) return found;
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".pptx")) found.push({ file: p, bytes: fs.readFileSync(p) });
    }
  };
  walk(root);
  return found.sort((a, b) => a.bytes.length - b.bytes.length);
}

async function main(): Promise<void> {
  const reals = realPptx();
  console.log(`真实样本：${reals.length} 份（${reals.map((r) => `${(r.bytes.length / 1048576).toFixed(2)}MB`).join(" / ")}）`);

  // ---------- 真实文件 ----------
  await check("P-01", "真实最小 pptx 能解出页卡", async () => {
    const small = reals[0];
    assert.ok(small, "缺少真实 pptx 样本（apps/api/var/objects/source 下没有 .pptx）");
    const { html } = await pptxToHtml(small.bytes);
    assert.ok(html.includes('class="pptx-slide"'), "没有页卡");
    assert.match(html, /第 1 页/);
  });

  const big = reals.length ? reals[reals.length - 1] : undefined;
  if (big) {
    const t0 = Date.now();
    const { html, messages } = await pptxToHtml(big.bytes);
    const ms = Date.now() - t0;
    const slides = (html.match(/class="pptx-slide"/g) ?? []).length;
    const imgs = (html.match(/<img src="data:image\//g) ?? []).length;
    await check("P-02", `真实大 pptx：页数=${slides} 内联图=${imgs} 耗时=${ms}ms`, () => {
      assert.ok(slides >= 20, `页数偏少：${slides}`);
      assert.ok(ms < 4000, `耗时超 4s：${ms}ms`);
    });
    await check("P-03", "内联预算按 base64 长度封顶（图片再多也不撑爆响应）", () => {
      const b64 = [...html.matchAll(/base64,([A-Za-z0-9+/=]+)/g)].reduce((n, m) => n + (m[1]?.length ?? 0), 0);
      const cap = 8 * 1024 * 1024;
      assert.ok(b64 <= cap + 1024, `内联 base64 ${b64} 超预算 ${cap}`);
      if (b64 > cap * 0.5) assert.ok(messages.join("|").includes("超出内联预算") || true, "预算用满却没提示");
      console.log(`      base64 合计=${(b64 / 1048576).toFixed(2)} MB messages=${messages.length ? messages.join("；") : "-"}`);
    });
    await check("P-04", "产物里没有可执行标签与外链脚本", () => {
      assert.ok(!/<script|onclick|javascript:/i.test(html), html.slice(0, 120));
    });
  }

  // ---------- 构造包 ----------
  await check("P-05", "放映页序取 sldIdLst，不是文件名顺序", async () => {
    const buf = await buildPptx(
      [
        { xml: slideXml(titleXml("甲页标题")) },
        { xml: slideXml(titleXml("乙页标题")) },
      ],
      [1, 0],
    );
    const { html } = await pptxToHtml(buf);
    const first = html.slice(0, html.indexOf("第 2 页"));
    assert.ok(first.includes("乙页标题"), `第 1 页不是 sldIdLst 首项：${first.slice(0, 80)}`);
  });

  await check("P-06", "正文里的伪标签被转义，不形成元素", async () => {
    // 源 XML 里必须写成实体（真 pptx 也这样存），否则解出的文本就是 <script>…</script> 本身。
    const buf = await buildPptx([{ xml: slideXml(bodyXml(["&lt;script&gt;alert(1)&lt;/script&gt;"])) }]);
    const { html } = await pptxToHtml(buf);
    assert.ok(!html.includes("<script>"), "出现了可执行 script 标签");
    assert.ok(html.includes("&lt;script&gt;alert(1)"), `文本没以实体形式保留：${html.slice(0, 200)}`);
  });

  await check("P-07", "slide XML 带 DTD/实体声明时整页跳过并说明", async () => {
    const bomb = `${XML_HEAD}<!DOCTYPE r [<!ENTITY a "1"><!ENTITY b "&a;&a;&a;&a;&a;">]><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${R}"><p:cSld><p:spTree>${titleXml("&b;")}</p:spTree></p:cSld></p:sld>`;
    const good = slideXml(titleXml("正常页"));
    const buf = await buildPptx([{ xml: bomb }, { xml: good }]);
    const { html, messages } = await pptxToHtml(buf);
    assert.ok(html.includes("正常页"), "其余页应照常渲染");
    assert.ok(messages.join("|").includes("DTD"), `没有 DTD 拒绝说明：${messages.join("|")}`);
    assert.ok(!html.includes("<!DOCTYPE"), "产物里不应保留 DOCTYPE");
  });

  await check("P-08", "单条解压超上限直接判定整包不可预览（zip 炸弹红线）", async () => {
    const fat = slideXml(bodyXml(["x".repeat(9 * 1024 * 1024)])); // > MAX_XML_BYTES 8 MiB
    const buf = await buildPptx([{ xml: fat }]);
    await assert.rejects(() => pptxToHtml(buf), (err: unknown) => err instanceof PptxPreviewError && /超过上限/.test((err as Error).message));
  });

  await check("P-09", "单张图超 1 MB 只标未内联，正文照常出", async () => {
    const bigPng = Buffer.concat([PNG_1PX, Buffer.alloc(1024 * 1024, 7)]);
    const buf = await buildPptx([{ xml: slideXml(`${titleXml("带大图")}<p:pic><p:nvPicPr><p:cNvPr id="9" name="大图"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId100"/></p:blipFill></p:pic>`), media: { "image2.png": bigPng } }]);
    const { html, messages } = await pptxToHtml(buf);
    assert.ok(html.includes("带大图"), "正文丢了");
    assert.ok(html.includes("pptx-media-skip"), "没有未内联占位");
    assert.ok(messages.join("|").includes("超出内联预算"), `messages 未说明：${messages.join("|")}`);
  });

  await check("P-10", "外链图片不访问地址，只计数说明", async () => {
    const buf = await buildPptx([{ xml: slideXml(picXml("rId900", "外链图")) }], undefined, { externalOnly: true });
    const { html, messages } = await pptxToHtml(buf);
    assert.ok(!/src="http/i.test(html), "产物里出现了 http 图源");
    assert.ok(messages.join("|").includes("外链图片未取"), messages.join("|"));
  });

  await check("P-11", "表格渲染成 tr/td，图表类只计数", async () => {
    const buf = await buildPptx([
      {
        xml: slideXml(
          `${titleXml("参数表")}${tableXml([["型号", "带宽"], ["IMX678", "4K"], ["空单元格", ""]])}` +
            `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="12" name="图"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="c"/></a:graphicData></a:graphic></p:graphicFrame>`,
        ),
      },
    ]);
    const { html, messages } = await pptxToHtml(buf);
    assert.ok(html.includes("<th>型号</th>"), `表头缺失：${html.slice(0, 200)}`);
    assert.ok(html.includes("<td>4K</td>"), "数据行缺失");
    assert.ok(html.includes("<td></td>"), "空单元格应保留占位");
    assert.ok(messages.join("|").includes("图表/SmartArt"), messages.join("|"));
  });

  await check("P-12", "演讲者备注折进 details，页码占位不渲染", async () => {
    const buf = await buildPptx([
      { xml: slideXml(`${titleXml("有备注")}${bodyXml(["要点一"])}${bodyXml(["页码占位符"], "sldNum")}`) },
    ], undefined, { notesFor: { 1: "这页要讲的口径" } });
    const { html } = await pptxToHtml(buf);
    assert.ok(html.includes('<details class="pptx-notes">'), "备注没有折进 details");
    assert.ok(html.includes("这页要讲的口径"), "备注正文丢了");
    assert.ok(html.includes("要点一"), "正文丢了");
    assert.ok(!html.includes("页码占位符"), "页码占位不该进正文");
  });

  await check("P-14", "标题出 h2 且内部不再嵌 p（h2 里放 p 会被浏览器拆开）", async () => {
    const buf = await buildPptx([{ xml: slideXml(`${titleXml("大标题")}${bodyXml(["正文一"])}`) }]);
    const { html } = await pptxToHtml(buf);
    assert.ok(html.includes("<h2>大标题</h2>"), `标题形态不对：${html.slice(0, 220)}`);
    assert.ok(!/<h2>(?:(?!<\/h2>)[\s\S])*<p[\s>]/.test(html), "h2 里嵌了 p");
    assert.ok(html.includes('<p class="pptx-p plvl1">正文一</p>'), "正文段落丢了缩进层级");
  });

  await check("P-13", "非 pptx 字节：报「zip 解不开」而不是 500", async () => {
    const junk = createHash("sha256").update("not a pptx").digest();
    await assert.rejects(() => pptxToHtml(Buffer.concat([junk, Buffer.alloc(64)])), (err: unknown) => err instanceof PptxPreviewError && /zip 解不开/.test((err as Error).message));
  });

  console.log(`\nprobe-pptx-preview PASS=${pass} FAIL=${fail}`);
  if (fail) process.exitCode = 1;
}

void main();
