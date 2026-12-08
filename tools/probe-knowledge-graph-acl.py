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
SPACE_NAME = f"KG ACL 探针 {TOKEN}"
EMAIL_A = f"kg-acl-a-{TOKEN}@probe.kh.local"
EMAIL_B = f"kg-acl-b-{TOKEN}@probe.kh.local"
PASSWORD = "ProbeAcl12345!"
space_id = None
user_ids = []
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
        return self.session.request(method, f"{BASE}{path}", json=body, headers=headers, timeout=30)

    def graph(self):
        response = self.request("GET", f"/knowledge/spaces/{space_id}/graph?limit=200")
        response.raise_for_status()
        return response.json()


def run_diagnostics(wanted):
    print("INFO status=" + json.dumps(admin.request("GET", f"/knowledge/spaces/{space_id}/status").json(), ensure_ascii=False), flush=True)
    print("INFO run=" + sql(f"SELECT json_build_object('status',status,'stats',stats,'error',error_message,'createdAt',created_at,'finishedAt',finished_at)::text FROM knowledge_graph_runs WHERE id='{wanted}'"), flush=True)
    print("INFO pages=" + sql(f"SELECT coalesce(json_agg(json_build_object('status',status,'error',error_message)),'[]')::text FROM knowledge_run_pages WHERE run_id='{wanted}'"), flush=True)


admin = Client()
try:
    admin.login("admin@kh.local", "change_me_admin")
    for email, name in [(EMAIL_A, f"KG ACL 探针 A {TOKEN}"), (EMAIL_B, f"KG ACL 探针 B {TOKEN}")]:
        response = admin.request("POST", "/admin/users", {"email": email, "name": name, "password": PASSWORD})
        response.raise_for_status()
        user_ids.append(response.json()["id"])
    user_a, user_b = user_ids

    response = admin.request("POST", "/spaces", {"name": SPACE_NAME})
    response.raise_for_status()
    space_id = response.json()["id"]
    response = admin.request("POST", f"/spaces/{space_id}/members", {"userId": user_a, "role": "viewer"})
    response.raise_for_status()

    pages = []
    texts = [
        "# Zynq 系统架构\n\nZynq-7000 是一种 SoC。它包含 ARM Cortex-A9 双核处理器和 FPGA 可编程逻辑。PS 通过 AXI 总线访问 PL。Zynq-7000 使用 AXI 总线。PL 时钟频率为 100 MHz。",
        "# Zynq 处理系统\n\nZynq-7000 的 PS 包含 ARM Cortex-A9 双核处理器。PS 使用 AXI 总线连接 PL。AXI 总线连接 PS 与 PL。PL 时钟频率为 100 MHz。",
    ]
    for index, text in enumerate(texts, 1):
        response = admin.request("POST", "/pages", {"spaceId": space_id, "title": f"KG ACL 探针页面 {index}", "content": {"markdown": text}})
        response.raise_for_status()
        pages.append(response.json()["id"])
    page_a, page_b = pages

    for _ in range(90):
        indexed = int(sql(f"SELECT count(*) FROM pages p JOIN chunks c ON c.page_id=p.id WHERE p.space_id='{space_id}' AND p.indexed_revision=p.revision"))
        if indexed >= 2:
            break
        time.sleep(2)
    if indexed < 2:
        raise RuntimeError("探针页面索引超时")

    response = admin.request("POST", f"/knowledge/spaces/{space_id}/build", {"full": True})
    response.raise_for_status()
    run_id = response.json()["runId"]
    for _ in range(450):
        status = admin.request("GET", f"/knowledge/spaces/{space_id}/status").json()
        active = status.get("active") or {}
        running = status.get("running") or {}
        if active.get("id") == run_id and active.get("status") == "published":
            break
        if running.get("status") == "failed":
            run_diagnostics(run_id)
            raise RuntimeError("探针图谱构建失败")
        time.sleep(2)
    else:
        run_diagnostics(run_id)
        raise RuntimeError("探针图谱发布超时")
    check("KG-ACL-01 探针构建发布", True, f"run={run_id}")

    baseline = admin.graph()
    check("KG-ACL-02 管理员基线", len(baseline["nodes"]) >= 4 and len(baseline["edges"]) >= 2, json.dumps({
        "nodes": [{key: node.get(key) for key in ("name", "type", "sense", "pageCount")} for node in baseline["nodes"]],
        "edges": baseline["edges"],
        "dbRelations": sql(f"SELECT count(*) FROM knowledge_relations WHERE run_id='{run_id}'"),
        "relationEvidence": sql(f"SELECT count(*) FROM knowledge_relation_evidence re JOIN knowledge_relations r ON r.id=re.relation_id WHERE r.run_id='{run_id}'"),
        "stats": sql(f"SELECT stats::text FROM knowledge_graph_runs WHERE id='{run_id}'"),
        "pages": sql(f"SELECT string_agg(status || ':' || coalesce(error_message, ''), ' | ') FROM knowledge_run_pages WHERE run_id='{run_id}'"),
    }, ensure_ascii=False)[:2000])

    for page_id, level in [(page_a, "none"), (page_b, "viewer")]:
        response = admin.request("PUT", f"/pages/{page_id}/acl", {"userId": user_a, "level": level})
        response.raise_for_status()
    response = admin.request("PUT", f"/pages/{page_a}/acl", {"userId": user_b, "level": "viewer"})
    response.raise_for_status()

    client_a = Client()
    client_b = Client()
    client_a.login(EMAIL_A, PASSWORD)
    client_b.login(EMAIL_B, PASSWORD)
    graph_a = client_a.graph()
    graph_b = client_b.graph()

    expected_a = set(sql(f"SELECT DISTINCT node_id FROM knowledge_evidence WHERE run_id='{run_id}' AND page_id='{page_b}'").splitlines())
    expected_b = set(sql(f"SELECT DISTINCT node_id FROM knowledge_evidence WHERE run_id='{run_id}' AND page_id='{page_a}'").splitlines())
    actual_a = {node["id"] for node in graph_a["nodes"]}
    actual_b = {node["id"] for node in graph_b["nodes"]}
    check("KG-ACL-03 成员页面例外精确过滤", actual_a == expected_a and len(actual_a) > 0, f"expected={len(expected_a)} actual={len(actual_a)}")
    check("KG-ACL-04 非成员页面授权精确过滤", actual_b == expected_b and len(actual_b) > 0, f"expected={len(expected_b)} actual={len(actual_b)}")

    expected_edges = {}
    for label, page_id in [("A", page_b), ("B", page_a)]:
        expected_edges[label] = set(sql(
            f"SELECT DISTINCT r.relation_key FROM knowledge_relations r "
            f"JOIN knowledge_relation_evidence re ON re.relation_id=r.id "
            f"JOIN knowledge_evidence se ON se.id=re.src_evidence_id "
            f"JOIN knowledge_evidence de ON de.id=re.dst_evidence_id "
            f"WHERE r.run_id='{run_id}' AND se.page_id='{page_id}' AND de.page_id='{page_id}'"
        ).splitlines())
    actual_edges_a = {edge["key"] for edge in graph_a["edges"]}
    actual_edges_b = {edge["key"] for edge in graph_b["edges"]}
    check("KG-ACL-05 关系证据同页 ACL 过滤", bool(expected_edges["A"]) and bool(expected_edges["B"]) and actual_edges_a == expected_edges["A"] and actual_edges_b == expected_edges["B"], f"A={len(actual_edges_a)}/{len(expected_edges['A'])} B={len(actual_edges_b)}/{len(expected_edges['B'])}")

    evidence_ok = True
    for client, graph, allowed_page in [(client_a, graph_a, page_b), (client_b, graph_b, page_a)]:
        for node in graph["nodes"]:
            detail = client.request("GET", f"/knowledge/nodes/{node['id']}").json()
            if not detail.get("evidence") or any(item["pageId"] != allowed_page for item in detail["evidence"]):
                evidence_ok = False
                break
    check("KG-ACL-06 节点证据不跨授权页面", evidence_ok)
    check("KG-ACL-07 过滤后 pageCount 不泄露跨页来源", all(node["pageCount"] == 1 for node in graph_a["nodes"] + graph_b["nodes"]))

    hidden_ids = {node["id"] for node in baseline["nodes"]} - expected_a
    direct_denied = []
    for hidden_id in hidden_ids:
        direct_denied.append(client_a.request("GET", f"/knowledge/nodes/{hidden_id}").status_code == 404)
        direct_denied.append(client_a.request("GET", f"/knowledge/nodes/{hidden_id}/relations").status_code == 404)
    check("KG-ACL-07b 隐藏节点元数据与关系端点统一 404", bool(hidden_ids) and all(direct_denied), f"hidden={len(hidden_ids)} statuses={direct_denied}")
    check("KG-ACL-07c 非成员页面授权空间出现在 /auth/me", any(space["id"] == space_id and space["myRole"] == "viewer" for space in client_b.request("GET", "/auth/me").json()["spaces"]))

    import base64
    paged = client_b.request("GET", f"/knowledge/spaces/{space_id}/graph?limit=1").json()
    stale = paged.get("nextCursor")
    if stale:
        payload = json.loads(base64.urlsafe_b64decode(stale + "=" * (-len(stale) % 4)))
        payload["runId"] = "00000000-0000-0000-0000-000000000000"
        stale = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    check("KG-ACL-07d 图谱游标绑定发布版本", bool(stale) and client_b.request("GET", f"/knowledge/spaces/{space_id}/graph?limit=1&cursor={stale}").status_code == 409)
    malformed = base64.urlsafe_b64encode(json.dumps({"runId": run_id, "count": 1, "id": "not-a-uuid"}).encode()).decode().rstrip("=")
    check("KG-ACL-07d2 图谱游标字段格式校验", client_b.request("GET", f"/knowledge/spaces/{space_id}/graph?limit=1&cursor={malformed}").status_code == 409)
    relation_page = client_b.request("GET", f"/knowledge/spaces/{space_id}/relations?limit=1").json()
    check("KG-ACL-07e 独立关系分页端点", relation_page.get("runId") == run_id and len(relation_page.get("items", [])) == 1 and (relation_page.get("nextCursor") is None or isinstance(relation_page.get("nextCursor"), str)), json.dumps(relation_page, ensure_ascii=False)[:200])

    node_id = graph_a["nodes"][0]["id"] if graph_a["nodes"] else "00000000-0000-0000-0000-000000000000"
    relation_key = graph_a["edges"][0]["key"] if graph_a["edges"] else "0" * 64
    denied = []
    relation_denied = []
    for client in [client_a, client_b]:
        denied.append(client.request("POST", f"/knowledge/spaces/{space_id}/build", {}).status_code == 403)
        denied.append(client.request("POST", f"/knowledge/nodes/{node_id}/review", {"status": "confirmed"}).status_code == 403)
        if graph_a["edges"]:
            relation_denied.append(client.request("POST", f"/knowledge/relations/{relation_key}/review", {"status": "confirmed"}).status_code == 403)
    check("KG-ACL-08 非编辑角色禁止构建与审核", all(denied) and bool(graph_a["edges"]) and all(relation_denied), f"statuses={denied} relation={relation_denied}")
    invalid = [
        client_a.request("GET", "/knowledge/nodes/not-a-uuid").status_code == 400,
        client_a.request("POST", f"/knowledge/nodes/{node_id}/review", {"status": "invalid"}).status_code == 400,
        client_a.request("POST", f"/knowledge/nodes/{node_id}/review", {"status": "confirmed", "note": {}}).status_code == 400,
        client_a.request("POST", "/knowledge/relations/not-a-key/review", {"status": "confirmed"}).status_code == 400,
        client_a.request("POST", f"/knowledge/relations/{'0' * 64}/review", {"status": "confirmed"}).status_code in (403, 404),
    ]
    check("KG-ACL-08b 审核入参非法输入返回 400", all(invalid), f"checks={invalid}")

    response = admin.request("PATCH", f"/spaces/{space_id}/members/{user_a}", {"role": "editor"})
    response.raise_for_status()
    response = admin.request("PUT", f"/pages/{page_b}/acl", {"userId": user_a, "level": "editor"})
    response.raise_for_status()
    visible_node = graph_a["nodes"][0]["id"]
    hidden_node = next(iter(hidden_ids))
    page_a_relations = set(sql(
        f"SELECT DISTINCT r.relation_key FROM knowledge_relations r JOIN knowledge_relation_evidence re ON re.relation_id=r.id "
        f"JOIN knowledge_evidence se ON se.id=re.src_evidence_id JOIN knowledge_evidence de ON de.id=re.dst_evidence_id "
        f"WHERE r.run_id='{run_id}' AND se.page_id='{page_a}' AND de.page_id='{page_a}'"
    ).splitlines())
    allowed_response = client_a.request("POST", f"/knowledge/nodes/{visible_node}/review", {"status": "confirmed"})
    allowed = allowed_response.status_code in (200, 201)
    denied_node = client_a.request("POST", f"/knowledge/nodes/{hidden_node}/review", {"status": "confirmed"}).status_code == 403
    denied_relation = bool(page_a_relations) and client_a.request("POST", f"/knowledge/relations/{next(iter(page_a_relations))}/review", {"status": "confirmed"}).status_code == 403
    unchanged = sql(f"SELECT count(*) FROM knowledge_node_reviews WHERE node_id='{hidden_node}'") == "0"
    if page_a_relations:
        unchanged = unchanged and sql(f"SELECT count(*) FROM knowledge_relation_reviews WHERE relation_key='{next(iter(page_a_relations))}'") == "0"
    check("KG-ACL-08c 空间编辑者仅可审核具备可编辑证据页的知识点/关系", allowed and denied_node and denied_relation and unchanged, f"allowed={allowed} response={allowed_response.status_code}:{allowed_response.text[:300]} node={denied_node} relation={denied_relation} unchanged={unchanged}")
finally:
    if space_id:
        try:
            sql(f"DELETE FROM spaces WHERE id='{space_id}' AND name LIKE 'KG ACL 探针 %'")
        except Exception as error:
            check("KG-ACL-99 探针空间清理", False, str(error))
    for user_id in user_ids:
        try:
            response = admin.request("DELETE", f"/admin/users/{user_id}")
            if response.status_code not in (200, 204):
                raise RuntimeError(f"{response.status_code} {response.text}")
        except Exception as error:
            check("KG-ACL-99 探针用户清理", False, str(error))
    if space_id and user_ids:
        remaining = sql(
            f"SELECT (SELECT count(*) FROM spaces WHERE id='{space_id}') + "
            f"(SELECT count(*) FROM users WHERE id IN ('{user_ids[0]}','{user_ids[1]}'))"
        )
        check("KG-ACL-09 精确清理且系统管理员保留", remaining == "0" and admin.request("GET", "/auth/me").json()["user"]["isSystemAdmin"], f"remaining={remaining}")

print(f"\nPASS={passed} FAIL={failed}")
sys.exit(1 if failed else 0)
