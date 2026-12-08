/** 搜索结果片段：服务端用 <b> 标命中词，这里只识别 <b>，其余一律按纯文本渲染。 */
export function Highlight({ text }: { text: string }) {
  const parts = text.split(/(<b>[\s\S]*?<\/b>)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("<b>") && p.endsWith("</b>") ? <b key={i}>{p.slice(3, -4)}</b> : <span key={i}>{p}</span>,
      )}
    </>
  );
}