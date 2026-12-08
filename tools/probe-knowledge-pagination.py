#!/usr/bin/env python3
import json
import os
import subprocess
import sys
import time
import uuid

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:4000"
TOKEN = f"{int(time.time())}-{os.getpid()}-{uuid.uuid4().hex[:6]}"
SPACE_NAME = f"KG 分页探针 {TOKEN}"
EMAIL = f"kg-page-{TOKEN}@probe.kh.local"
PASSWORD = "ProbePage12345!"
space_id = None
user_id = None
passed = 0
failed = 0


def check(name, ok, detail=""):
    global passed, failed
    print(f"{'PASS' if ok else 'FAIL'}  {name}{'' if ok else '  ' + detail}")
    if ok:
        passed += 1
    else:
        failed += 1


def sql(query):
    result = subprocess.run(
        ["docker", "exec", "kh-pg", "psql", "-q", "-tA", "-U", "kh", "-d", "kh", "-v", "ON_ERROR_STOP=1", "-c", query],
        text=True,
        capture_output=True,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip())
    return result.stdout.strip()


class Client:
    def __init__(self):
        self.session = requests.Session()
        retry = Retry(total=3, status_forcelist=[429], respect_retry_after_header=True, allowed_methods=False)
        self.session.mount("http://", HTTPAdapter(max_retries=retry))
        self.session.mount("https://", HTTPAdapter(max_retries=retry))

    def login(self, email, password):
        response = self.session.post(f"{BASE}/auth/login", json={"email": email, "password": password}, timeout=15)
        response.raise_for_status()
        self.csrf = self.session.cookies.get("kh_csrf")

    def request(self, method, path, body=None):
        headers = {"x-csrf-token": self.csrf} if method.upper() not in {"GET", "HEAD"} else {}
        return self.session.request(method, f"{BASE}{path}", json=body, headers=headers, timeout=60)


admin = Client()
try:
    admin.login("admin@kh.local", "change_me_admin")
    response = admin.request("POST", "/admin/users", {"email": EMAIL, "name": SPACE_NAME, "password": PASSWORD})
    response.raise_for_status()
    user_id = response.json()["id"]
    response = admin.request("POST", "/spaces", {"name": SPACE_NAME})
    response.raise_for_status()
    space_id = response.json()["id"]
    response = admin.request("POST", "/pages", {"spaceId": space_id, "title": SPACE_NAME, "content": {"markdown": "源节点 使用 目标节点。"}})
    response.raise_for_status()
    page_id = response.json()["id"]

    run_id = str(uuid.uuid4())
    sql(f"""
      BEGIN;
      INSERT INTO knowledge_graph_runs (id, space_id, status, trigger, base_generation, extractor_version, prompt_version, schema_version, stats, started_at, finished_at)
      VALUES ('{run_id}', '{space_id}', 'published', 'manual', 0, 'pagination-probe', 'pagination-probe', 'pagination-probe', '{{}}', now(), now());
      INSERT INTO knowledge_nodes (id, space_id, type, name, normalized_name, sense, description, created_in_run_id)
      VALUES (gen_random_uuid(), '{space_id}', 'component', '源节点', '源节点', '探针', '', '{run_id}'),
             (gen_random_uuid(), '{space_id}', 'component', '目标节点', '目标节点', '探针', '', '{run_id}');
      INSERT INTO knowledge_evidence (id, run_id, node_id, page_id, page_revision, index_version, content_hash, quote, quote_hash, start_offset, end_offset, confidence)
      SELECT gen_random_uuid(), '{run_id}', n.id, '{page_id}', 1, 0, repeat('0', 64), n.name || ' 使用 目标节点。', encode(sha256(convert_to(n.name || ' 使用 目标节点。', 'UTF8')), 'hex'), 0, length(n.name || ' 使用 目标节点。'), 0.99
      FROM knowledge_nodes n WHERE n.space_id='{space_id}';
      INSERT INTO knowledge_relations (id, run_id, space_id, src_node_id, dst_node_id, type, relation_key, confidence, value)
      SELECT gen_random_uuid(), '{run_id}', '{space_id}', s.id, d.id, 'uses', repeat(lpad(i::text, 4, '0'), 16), 0.75 + (i % 25) / 100.0, i::text
      FROM generate_series(1, 601) i
      CROSS JOIN (SELECT id FROM knowledge_nodes WHERE space_id='{space_id}' AND normalized_name='源节点') s
      CROSS JOIN (SELECT id FROM knowledge_nodes WHERE space_id='{space_id}' AND normalized_name='目标节点') d;
      INSERT INTO knowledge_relation_evidence (id, relation_id, src_evidence_id, dst_evidence_id, quote, quote_hash, start_offset, end_offset)
      SELECT gen_random_uuid(), r.id, se.id, de.id, '源节点 使用 目标节点。', encode(sha256(convert_to('源节点 使用 目标节点。', 'UTF8')), 'hex'), 0, 12
      FROM knowledge_relations r
      JOIN knowledge_evidence se ON se.run_id=r.run_id AND se.node_id=r.src_node_id
      JOIN knowledge_evidence de ON de.run_id=r.run_id AND de.node_id=r.dst_node_id
      WHERE r.run_id='{run_id}';
      INSERT INTO knowledge_graph_publications (space_id, active_run_id) VALUES ('{space_id}', '{run_id}')
      ON CONFLICT (space_id) DO UPDATE SET active_run_id=EXCLUDED.active_run_id, updated_at=now();
      DELETE FROM knowledge_dirty_pages WHERE space_id='{space_id}';
      UPDATE knowledge_graph_runs SET status='failed', error_message='pagination probe fixture', finished_at=now(), lease_token=NULL, lease_until=NULL
       WHERE space_id='{space_id}' AND status IN ('queued','running');
      COMMIT;
    """)

    response = admin.request("GET", f"/knowledge/spaces/{space_id}/graph?limit=120")
    response.raise_for_status()
    graph = response.json()
    check("KG-PAGE-01 图谱边上限与截断标记", len(graph["edges"]) == 600 and graph["totalEdges"] == 601 and graph["edgesTruncated"], json.dumps({k: graph[k] for k in ("totalEdges", "edgesTruncated")}, ensure_ascii=False))

    items = []
    cursor = None
    pages = 0
    while True:
        query = f"/knowledge/spaces/{space_id}/relations?limit=500"
        if cursor:
            query += f"&cursor={cursor}"
        response = admin.request("GET", query)
        response.raise_for_status()
        payload = response.json()
        pages += 1
        items.extend(payload["items"])
        cursor = payload["nextCursor"]
        if not cursor:
            break
        if pages > 5:
            raise RuntimeError("关系分页未终止")
    keys = [item["key"] for item in items]
    duplicates = [{"key": key, "count": keys.count(key), "confidence": [item["confidence"] for item in items if item["key"] == key]} for key in sorted(set(keys)) if keys.count(key) > 1]
    check("KG-PAGE-02 独立关系分页完整无重复", len(items) == 601 and len(set(keys)) == 601 and pages == 2, f"items={len(items)} unique={len(set(keys))} pages={pages} duplicates={duplicates[:3]} boundary={items[498:503]}")
    order = [(-item["confidence"], item["key"]) for item in items]
    check("KG-PAGE-03 分页顺序稳定", order == sorted(order))
    stale = None
    import base64
    stale = base64.urlsafe_b64encode(json.dumps({"runId": "00000000-0000-0000-0000-000000000000", "confidence": str(items[0]["confidence"]), "key": items[0]["key"]}).encode()).decode().rstrip("=")
    check("KG-PAGE-04 关系游标绑定发布版本", admin.request("GET", f"/knowledge/spaces/{space_id}/relations?limit=500&cursor={stale}").status_code == 409)
    malformed = base64.urlsafe_b64encode(json.dumps({"runId": run_id, "confidence": "0.9", "key": "bad"}).encode()).decode().rstrip("=")
    check("KG-PAGE-04b 关系游标字段格式校验", admin.request("GET", f"/knowledge/spaces/{space_id}/relations?limit=500&cursor={malformed}").status_code == 409)
    import statistics
    for label, path in [("graph", f"/knowledge/spaces/{space_id}/graph?limit=120"), ("relations", f"/knowledge/spaces/{space_id}/relations?limit=500")]:
        timings = []
        for _ in range(10):
            started = time.perf_counter()
            response = admin.request("GET", path)
            response.raise_for_status()
            timings.append(time.perf_counter() - started)
        timings.sort()
        print(f"INFO KG-PERF {label} requests=10 p50={statistics.median(timings):.4f}s p95={timings[9]:.4f}s max={max(timings):.4f}s", flush=True)
finally:
    print(f"INFO space={space_id} user={user_id}", flush=True)
    if space_id and os.getenv("KEEP_KG_PROBE") != "1":
        try:
            sql(f"DELETE FROM spaces WHERE id='{space_id}' AND name LIKE 'KG 分页探针 %'")
        except Exception as error:
            check("KG-PAGE-99 探针空间清理", False, str(error))
    if user_id:
        try:
            response = admin.request("DELETE", f"/admin/users/{user_id}")
            if response.status_code not in (200, 204):
                raise RuntimeError(f"{response.status_code} {response.text}")
        except Exception as error:
            check("KG-PAGE-99 探针用户清理", False, str(error))
    if space_id and user_id and os.getenv("KEEP_KG_PROBE") != "1":
        remaining = sql(f"SELECT (SELECT count(*) FROM spaces WHERE id='{space_id}') + (SELECT count(*) FROM users WHERE id='{user_id}')")
        check("KG-PAGE-05 精确清理且系统管理员保留", remaining == "0" and admin.request("GET", "/auth/me").json()["user"]["isSystemAdmin"], f"remaining={remaining}")

print(f"\nPASS={passed} FAIL={failed}")
sys.exit(1 if failed else 0)
