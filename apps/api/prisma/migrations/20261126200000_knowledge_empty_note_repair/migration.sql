UPDATE pages p
   SET indexed_revision = p.revision,
       indexed_content_hash = encode(sha256(convert_to(p.content::text, 'UTF8')), 'hex')
 WHERE p.indexed_revision IS NULL
   AND p.content->>'schema' IS DISTINCT FROM 'file-v1'
   AND trim(coalesce(p.content->>'markdown', '')) = ''
   AND NOT EXISTS (
     SELECT 1 FROM chunks c WHERE c.page_id = p.id AND c.index_version = p.index_version
   );

DELETE FROM knowledge_dirty_pages d
 USING pages p
 WHERE p.id = d.page_id
   AND p.indexed_revision = p.revision
   AND p.content->>'schema' IS DISTINCT FROM 'file-v1'
   AND trim(coalesce(p.content->>'markdown', '')) = ''
   AND d.page_revision = p.revision
   AND d.index_version = p.index_version
   AND d.reason = 'index_failed';
