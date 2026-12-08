import type { PageNode } from "./api";

export type CategoryId =
  | "text"
  | "markdown"
  | "webclip"
  | "office"
  | "code"
  | "image"
  | "audio"
  | "model3d"
  | "exec"
  | "apk"
  | "other";

export const CATEGORIES: Array<{ id: CategoryId; label: string }> = [
  { id: "text", label: "普通文本" },
  { id: "markdown", label: "Markdown" },
  { id: "webclip", label: "网页剪藏" },
  { id: "office", label: "办公文档" },
  { id: "code", label: "代码" },
  { id: "image", label: "图片" },
  { id: "audio", label: "音频" },
  { id: "model3d", label: "三维模型" },
  { id: "exec", label: "可执行程序" },
  { id: "apk", label: "安卓程序 APK" },
  { id: "other", label: "其他" },
];

const EXT_CATEGORY: Record<string, CategoryId> = {};
const register = (id: CategoryId, exts: string) => {
  for (const ext of exts.split(" ")) EXT_CATEGORY[ext] = id;
};

register("markdown", "md markdown mdx mdown");
register("text", "txt text log csv tsv");
register("office", "doc docx ppt pptx xls xlsx xlsm odt ods odp rtf pdf pages key numbers wps et dps");
register(
  "code",
  "c h cpp cc cxx hpp hh hxx c# cs java py pyw js jsx ts tsx mjs cjs go rs rb php swift kt kts scala sh bash zsh bat cmd ps1 sql html htm css scss sass less vue svelte lua r pl m mm asm s json jsonc yaml yml toml ini cfg conf xml gradle cmake mk",
);
register("image", "bmp jpg jpeg png gif webp svg ico avif tif tiff heic heif");
register("audio", "wav mp3 m4a aac flac ogg opus webm amr m4b");
register("model3d", "ply stl step stp 3ds dxf dwg obj fbx gltf glb 3mf dae blend skp iges igs");
register("exec", "exe dll msi so dylib bin com scr sys jar war");
register("apk", "apk aab xapk apks");

const MIME_CATEGORY: Array<[RegExp, CategoryId]> = [
  [/^audio\//i, "audio"],
  [/^image\//i, "image"],
  [/^text\/markdown$/i, "markdown"],
  [/pdf/i, "office"],
  [/wordprocessingml|presentationml|spreadsheetml|msword|ms-powerpoint|ms-excel|opendocument/i, "office"],
  [/android\.package-archive/i, "apk"],
  [/^model\//i, "model3d"],
  [/x-msdownload|x-msdos-program|portable-executable|x-elf|x-mach-binary/i, "exec"],
  [/^text\/|json|xml|yaml/i, "text"],
];

export function fileExt(name: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name.trim());
  return m ? m[1]!.toLowerCase() : "";
}

export function categoryOf(node: Pick<PageNode, "type" | "title" | "filename" | "mime">): CategoryId {
  if (node.type === "folder") return "other";
  if (node.type === "webclip") return "webclip";
  const name = node.filename || node.title;
  const byExt = EXT_CATEGORY[fileExt(name)];
  if (byExt) return byExt;
  const mime = node.mime ?? "";
  for (const [re, id] of MIME_CATEGORY) if (re.test(mime)) return id;
  if (node.type === "note") return "markdown";
  return "other";
}