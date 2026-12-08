import mammoth from "mammoth";
import sanitizeHtml from "sanitize-html";

/**
 * docx → 安全 HTML：mammoth 保留标题/列表/表格/内嵌图片，
 * 再由 sanitize-html 按白名单收敛（含 data: 图片），避免原文档注入脚本。
 */
export async function docxToHtml(buffer: Buffer): Promise<{ html: string; messages: string[] }> {
  const { value, messages } = await mammoth.convertToHtml({ buffer });
  const html = sanitizeHtml(value, {
    allowedTags: [...new Set([...sanitizeHtml.defaults.allowedTags, "img", "del", "sup", "sub"])],
    allowedAttributes: {
      a: ["href"],
      img: ["src", "alt", "width", "height"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    },
    allowedSchemes: ["http", "https"],
    allowedSchemesByTag: { img: ["data"] },
    transformTags: {
      a: sanitizeHtml.simpleTransform("a", { target: "_blank", rel: "noopener noreferrer" }),
    },
  });
  return { html, messages: messages.map((m) => m.message) };
}