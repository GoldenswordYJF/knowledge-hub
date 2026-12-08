#!/usr/bin/env python3
import argparse
import csv
import io
import json
import math
import os
import re
import statistics
import subprocess
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

DEFAULT_SPACE_ID = "01a1fd42-0644-729c-8214-0c413e4ceea7"
SEARCH_CASES = [
    {"name": "filename", "query": "中等负载", "expected": ["01a1fe48-4714-78d9-a42f-812bfca75c77"]},
    {"name": "ethernet-phy", "query": "Zynq7000 的 GP 口怎么接 DP83867", "expected": ["01a1fddf-a64e-733e-9327-76bd5b7990f2"]},
    {"name": "machine-vision", "query": "机器视觉指南里提到了哪些产品", "expected": ["01a1fde2-62a5-7a90-a6b4-f938b0d55453"]},
    {"name": "dam-monitoring", "query": "水库大坝的监测数据怎么看", "expected": ["01a1fe4b-1790-7f3e-ae06-9e7bf72b7062"]},
    {"name": "lidar-slam", "query": "LiDAR SLAM 文档讲了什么", "expected": ["01a207dd-6f7d-7cae-acc5-b453929b2022"]},
]
NEGATIVE_QUERY = "辛迪加量子陀螺仪校准规程"


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default=os.getenv("KH_BASE", "http://127.0.0.1:4000"))
    parser.add_argument("--space-id", default=os.getenv("KG_OBSERVE_SPACE", DEFAULT_SPACE_ID))
    parser.add_argument("--out", default="var/regression-kg-20261126/knowledge-observation.json")
    parser.add_argument("--runs", type=int, default=30)
    return parser.parse_args()


def sql_rows(query, database):
    result = subprocess.run(
        [
            "docker", "exec", "-e", "PGOPTIONS=-c default_transaction_read_only=on",
            "-i", "kh-pg", "psql", "--csv", "-q", "-U", "kh", "-d", database,
            "-v", "ON_ERROR_STOP=1", "-c", query,
        ],
        text=True,
        capture_output=True,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip())
    return list(csv.DictReader(io.StringIO(result.stdout)))


def number(value):
    return int(value or 0)


def percentile(values, fraction):
    ordered = sorted(values)
    rank = max(1, math.ceil(len(ordered) * fraction))
    return ordered[rank - 1]


def main():
    args = parse_args()
    parsed = urlparse(args.base)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise SystemExit("API 地址必须是完整的 http(s) URL")
    space_id = str(uuid.UUID(args.space_id))
    database = os.getenv("KG_OBSERVE_DB", "kh")
    if not re.fullmatch(r"[a-z][a-z0-9_]*", database):
        raise SystemExit("非法数据库名")
    if args.runs < 5:
        raise SystemExit("--runs 至少为 5")

    session = requests.Session()
    retry = Retry(total=3, status_forcelist=[429], respect_retry_after_header=True, allowed_methods=False)
    session.mount("http://", HTTPAdapter(max_retries=retry))
    session.mount("https://", HTTPAdapter(max_retries=retry))
    login = session.post(
        f"{args.base}/auth/login",
        json={"email": os.getenv("KH_EMAIL", "admin@kh.local"), "password": os.getenv("KH_PASSWORD", "change_me_admin")},
        timeout=15,
    )
    login.raise_for_status()
    csrf = session.cookies.get("kh_csrf")
    if not csrf:
        raise RuntimeError("登录响应缺少 kh_csrf")

    def get(path, params=None, timeout=60):
        return session.get(f"{args.base}{path}", params=params, headers={"x-csrf-token": csrf}, timeout=timeout)

    checks = []

    def check(name, ok, detail):
        checks.append({"name": name, "ok": bool(ok), "detail": detail})
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}", flush=True)

    health = get("/health", timeout=10)
    health.raise_for_status()
    health_payload = health.json()
    check("KG-OBS-01 API 健康", all(item.get("ok") for item in health_payload.get("checks", {}).values()), json.dumps(health_payload.get("checks", {}), ensure_ascii=False))

    space_rows = sql_rows(
        f"""
        SELECT s.id, s.name, s.archived_at IS NOT NULL AS archived,
               (SELECT count(*) FROM pages p WHERE p.space_id=s.id AND p.deleted_at IS NULL) AS live_pages,
               (SELECT count(*) FROM pages p WHERE p.space_id=s.id AND p.deleted_at IS NOT NULL) AS trashed_pages,
               (SELECT count(*) FROM pages p WHERE p.space_id=s.id AND p.deleted_at IS NULL AND p.indexed_revision IS NOT NULL) AS indexed_pages,
               (SELECT count(*) FROM knowledge_dirty_pages d WHERE d.space_id=s.id) AS dirty_pages
          FROM spaces s WHERE s.id='{space_id}'::uuid
        """,
        database,
    )
    if len(space_rows) != 1:
        raise RuntimeError("目标空间不存在")
    space = {key: int(value) if key.endswith("_pages") else value for key, value in space_rows[0].items()}

    run_rows = sql_rows(
        f"""
        SELECT status, count(*) AS count,
               count(*) FILTER (WHERE created_at >= now()-interval '7 days') AS recent_count,
               coalesce(round(avg(extract(epoch FROM (finished_at-started_at)))::numeric,3)::text,'') AS avg_seconds
          FROM knowledge_graph_runs WHERE space_id='{space_id}'::uuid GROUP BY status ORDER BY status
        """,
        database,
    )
    failed_rows = sql_rows(
        f"""
        SELECT id, status, trigger, created_at, finished_at, stats, coalesce(error_message,'') AS error_message
          FROM knowledge_graph_runs WHERE space_id='{space_id}'::uuid ORDER BY created_at DESC
        """,
        database,
    )

    active_rows = sql_rows(
        f"""
        SELECT pub.active_run_id, r.status, r.trigger, r.created_at, r.finished_at, r.stats,
               (SELECT count(DISTINCT e.node_id) FROM knowledge_evidence e WHERE e.run_id=pub.active_run_id) AS nodes,
               (SELECT count(*) FROM knowledge_relations rel WHERE rel.run_id=pub.active_run_id) AS relations,
               (SELECT count(*) FROM knowledge_evidence e WHERE e.run_id=pub.active_run_id) AS evidence,
               (SELECT count(DISTINCT e.page_id) FROM knowledge_evidence e WHERE e.run_id=pub.active_run_id) AS evidence_pages
          FROM knowledge_graph_publications pub JOIN knowledge_graph_runs r ON r.id=pub.active_run_id
         WHERE pub.space_id='{space_id}'::uuid
        """,
        database,
    )
    active = active_rows[0] if active_rows else None
    if active is None:
        raise RuntimeError("目标空间没有活跃知识图谱发布版本")
    run_id = active["active_run_id"]

    integrity_rows = sql_rows(
        f"""
        SELECT
          (SELECT count(*) FROM knowledge_evidence e WHERE e.run_id='{run_id}'::uuid
             AND e.quote_hash<>encode(sha256(convert_to(e.quote,'UTF8')),'hex')) AS bad_evidence_hash,
          (SELECT count(*) FROM knowledge_evidence e LEFT JOIN chunks c ON c.id=e.chunk_id
             WHERE e.run_id='{run_id}'::uuid AND c.id IS NULL) AS missing_evidence_chunk,
          (SELECT count(*) FROM knowledge_evidence e LEFT JOIN chunks c ON c.id=e.chunk_id
             WHERE e.run_id='{run_id}'::uuid AND c.id IS NOT NULL
               AND substring(c.text from e.start_offset+1 for e.end_offset-e.start_offset) IS DISTINCT FROM e.quote) AS bad_evidence_span,
          (SELECT count(*) FROM knowledge_nodes n WHERE n.space_id='{space_id}'::uuid
             AND NOT EXISTS (SELECT 1 FROM knowledge_evidence e WHERE e.node_id=n.id AND e.run_id='{run_id}'::uuid)) AS nodes_without_active_evidence,
          (SELECT count(*) FROM knowledge_relations rel WHERE rel.run_id='{run_id}'::uuid
             AND NOT EXISTS (SELECT 1 FROM knowledge_relation_evidence re WHERE re.relation_id=rel.id)) AS relations_without_evidence,
          (SELECT count(*) FROM knowledge_relation_evidence re
             JOIN knowledge_relations rel ON rel.id=re.relation_id
             WHERE rel.run_id='{run_id}'::uuid
               AND re.quote_hash<>encode(sha256(convert_to(re.quote,'UTF8')),'hex')) AS bad_relation_hash,
          (SELECT count(*) FROM knowledge_relation_evidence re
             JOIN knowledge_relations rel ON rel.id=re.relation_id
             JOIN knowledge_evidence se ON se.id=re.src_evidence_id
             LEFT JOIN chunks c ON c.id=se.chunk_id
             WHERE rel.run_id='{run_id}'::uuid AND c.id IS NULL) AS missing_relation_chunk,
          (SELECT count(*) FROM knowledge_relation_evidence re
             JOIN knowledge_relations rel ON rel.id=re.relation_id
             JOIN knowledge_evidence se ON se.id=re.src_evidence_id
             LEFT JOIN chunks c ON c.id=se.chunk_id
             WHERE rel.run_id='{run_id}'::uuid AND c.id IS NOT NULL
               AND substring(c.text from re.start_offset+1 for re.end_offset-re.start_offset)
                   IS DISTINCT FROM re.quote) AS bad_relation_span,
          (SELECT count(*) FROM knowledge_relation_evidence re JOIN knowledge_relations rel ON rel.id=re.relation_id
             JOIN knowledge_evidence se ON se.id=re.src_evidence_id JOIN knowledge_evidence de ON de.id=re.dst_evidence_id
             WHERE rel.run_id='{run_id}'::uuid
               AND (se.node_id<>rel.src_node_id OR de.node_id<>rel.dst_node_id OR se.page_id<>de.page_id)) AS bad_relation_binding
        """,
        database,
    )[0]
    integrity = {key: number(value) for key, value in integrity_rows.items()}
    check(
        "KG-OBS-02 活跃证据完整",
        all(value == 0 for value in integrity.values()),
        json.dumps(integrity, ensure_ascii=False),
    )

    stale_rows = sql_rows(
        f"""
        SELECT count(*) AS stale_evidence FROM knowledge_evidence e JOIN pages p ON p.id=e.page_id
         WHERE e.run_id='{run_id}'::uuid
           AND (p.deleted_at IS NOT NULL OR e.page_revision<>p.revision OR e.index_version<>p.index_version)
        """,
        database,
    )
    stale_evidence = number(stale_rows[0]["stale_evidence"])
    check("KG-OBS-07 活跃证据版本一致", stale_evidence == 0, f"stale_evidence={stale_evidence}")

    coverage_rows = sql_rows(
        f"""
        WITH counts AS (
          SELECT n.id, count(DISTINCT e.page_id) AS page_count
          FROM knowledge_nodes n JOIN knowledge_evidence e ON e.node_id=n.id
          WHERE n.space_id='{space_id}'::uuid AND e.run_id='{run_id}'::uuid
          GROUP BY n.id
        )
        SELECT count(*) AS active_nodes,
               count(*) FILTER (WHERE page_count=1) AS single_page_nodes,
               count(*) FILTER (WHERE page_count>1) AS multi_page_nodes,
               coalesce(max(page_count),0) AS max_evidence_pages
          FROM counts
        """,
        database,
    )[0]
    coverage = {key: number(value) for key, value in coverage_rows.items()}
    relation_coverage_rows = sql_rows(
        f"""
        SELECT count(DISTINCT rel.id) AS active_relations,
               count(DISTINCT rel.id) FILTER (WHERE se.page_id<>de.page_id) AS cross_page_relations
          FROM knowledge_relations rel
          JOIN knowledge_relation_evidence re ON re.relation_id=rel.id
          JOIN knowledge_evidence se ON se.id=re.src_evidence_id
          JOIN knowledge_evidence de ON de.id=re.dst_evidence_id
         WHERE rel.run_id='{run_id}'::uuid
        """,
        database,
    )[0]
    coverage.update({key: number(value) for key, value in relation_coverage_rows.items()})

    distribution_rows = sql_rows(
        f"""
        SELECT evidence_count, count(*) AS nodes FROM (
          SELECT n.id, count(e.id) AS evidence_count FROM knowledge_nodes n
          LEFT JOIN knowledge_evidence e ON e.node_id=n.id AND e.run_id='{run_id}'::uuid
          WHERE n.space_id='{space_id}'::uuid GROUP BY n.id
        ) x GROUP BY evidence_count ORDER BY evidence_count
        """,
        database,
    )

    node_sample_rows = sql_rows(
        f"""
        WITH counts AS (
          SELECT n.id, n.type, n.name, n.sense, count(DISTINCT e.page_id) AS page_count, count(e.id) AS evidence_count
          FROM knowledge_nodes n JOIN knowledge_evidence e ON e.node_id=n.id AND e.run_id='{run_id}'::uuid
          WHERE n.space_id='{space_id}'::uuid GROUP BY n.id
        )
        SELECT c.*, q.quote, q.page_title, q.chunk_text FROM counts c
        CROSS JOIN LATERAL (
          SELECT e.quote, p.title AS page_title, coalesce(ch.text,'') AS chunk_text
          FROM knowledge_evidence e JOIN pages p ON p.id=e.page_id LEFT JOIN chunks ch ON ch.id=e.chunk_id
          WHERE e.node_id=c.id AND e.run_id='{run_id}'::uuid
          ORDER BY md5(e.id::text) LIMIT 1
        ) q ORDER BY md5(c.id::text) LIMIT 12
        """,
        database,
    )

    relation_rows = sql_rows(
        f"""
        SELECT DISTINCT ON (rel.id) rel.id, rel.type, rel.confidence, rtrim(rel.relation_key) AS relation_key,
               sn.name AS src_name, dn.name AS dst_name, coalesce(rel.value,'') AS value,
               coalesce(rel.unit,'') AS unit, coalesce(rel.condition,'') AS condition,
               re.quote, p.title AS page_title, coalesce(c.text,'') AS chunk_text
          FROM knowledge_relations rel JOIN knowledge_nodes sn ON sn.id=rel.src_node_id JOIN knowledge_nodes dn ON dn.id=rel.dst_node_id
          JOIN knowledge_relation_evidence re ON re.relation_id=rel.id JOIN knowledge_evidence se ON se.id=re.src_evidence_id
          JOIN pages p ON p.id=se.page_id LEFT JOIN chunks c ON c.id=se.chunk_id
         WHERE rel.run_id='{run_id}'::uuid
         ORDER BY rel.id, re.id
        """,
        database,
    )

    status = get(f"/knowledge/spaces/{space_id}/status")
    status.raise_for_status()
    runs = get(f"/knowledge/spaces/{space_id}/runs", params={"limit": 100})
    runs.raise_for_status()
    graph_timings = []
    relations_timings = []
    graph = None
    relations = None
    for index in range(args.runs):
        started = time.perf_counter()
        graph = get(f"/knowledge/spaces/{space_id}/graph", params={"limit": 120})
        graph.raise_for_status()
        graph_timings.append(time.perf_counter() - started)
        started = time.perf_counter()
        relations = get(f"/knowledge/spaces/{space_id}/relations", params={"limit": 200})
        relations.raise_for_status()
        relations_timings.append(time.perf_counter() - started)
    graph_payload = graph.json()
    relations_payload = relations.json()
    graph_p95 = percentile(graph_timings, 0.95)
    relations_p95 = percentile(relations_timings, 0.95)
    check(
        "KG-OBS-03 图谱 API 与发布版本一致",
        graph_payload.get("runId") == run_id and relations_payload.get("runId") == run_id
        and graph_payload.get("totalNodes") == number(active["nodes"] if active else 0)
        and graph_payload.get("totalEdges") == number(active["relations"] if active else 0),
        f"runId={run_id} nodes={graph_payload.get('totalNodes')} edges={graph_payload.get('totalEdges')}",
    )
    check(
        "KG-OBS-04 图谱 API P95",
        graph_p95 < 1.0 and relations_p95 < 1.0,
        f"graph={graph_p95:.4f}s relations={relations_p95:.4f}s samples={args.runs}",
    )

    node_api_checks = []
    for node in node_sample_rows:
        response = get(f"/knowledge/nodes/{node['id']}", params={"limit": 50, "expectedRunId": run_id})
        ok = response.status_code == 200 and bool(response.json().get("evidence"))
        node_api_checks.append(ok)
    check("KG-OBS-05 节点样本证据可读", bool(node_sample_rows) and all(node_api_checks), f"passed={sum(node_api_checks)}/{len(node_api_checks)}")

    search_results = []
    reciprocal_ranks = []
    case_recalls = []
    top1 = 0
    search_timings = []
    for case in SEARCH_CASES:
        started = time.perf_counter()
        response = get("/search", params={"q": case["query"], "spaceIds": space_id, "limit": 10})
        response.raise_for_status()
        search_timings.append(time.perf_counter() - started)
        payload = response.json()
        items = payload.get("items", [])
        returned_ids = {item.get("pageId") for item in items[:10]}
        expected_ids = set(case["expected"])
        ranks = [index + 1 for index, item in enumerate(items) if item.get("pageId") in expected_ids]
        first_rank = ranks[0] if ranks else None
        reciprocal_ranks.append(1 / first_rank if first_rank else 0)
        top1 += int(first_rank == 1)
        case_recalls.append(len(returned_ids & expected_ids) / len(expected_ids))
        search_results.append({
            "name": case["name"], "query": case["query"], "expected": case["expected"], "firstRank": first_rank,
            "recallAt10": case_recalls[-1], "degraded": payload.get("degraded"), "items": [
                {"rank": index + 1, "pageId": item.get("pageId"), "title": item.get("title"), "score": item.get("score"), "badges": item.get("badges")}
                for index, item in enumerate(items)
            ],
        })
    recall_at_10 = statistics.mean(case_recalls) if case_recalls else 0
    top1_rate = top1 / len(SEARCH_CASES) if SEARCH_CASES else 0
    mrr = statistics.mean(reciprocal_ranks) if reciprocal_ranks else 0
    check("KG-OBS-06 检索金标 Recall@10", recall_at_10 == 1.0, f"recall={recall_at_10:.3f} top1_rate={top1_rate:.3f} MRR={mrr:.3f}")
    negative = get("/search", params={"q": NEGATIVE_QUERY, "spaceIds": space_id, "limit": 10})
    negative.raise_for_status()
    negative_payload = negative.json()

    report = {
        "observedAt": datetime.now(timezone.utc).isoformat(),
        "base": args.base,
        "space": space,
        "runsByStatus": run_rows,
        "runHistory": failed_rows,
        "active": active,
        "integrity": integrity,
        "staleEvidence": stale_evidence,
        "graphCoverage": coverage,
        "nodeEvidenceDistribution": distribution_rows,
        "nodeSample": node_sample_rows,
        "activeRelations": relation_rows,
        "api": {
            "status": status.json(),
            "runs": runs.json(),
            "graph": {"totalNodes": graph_payload.get("totalNodes"), "totalEdges": graph_payload.get("totalEdges"), "edgesTruncated": graph_payload.get("edgesTruncated")},
            "latency": {
                "graph": {"p50": statistics.median(graph_timings), "p95": graph_p95, "max": max(graph_timings)},
                "relations": {"p50": statistics.median(relations_timings), "p95": relations_p95, "max": max(relations_timings)},
            },
        },
        "retrieval": {
            "cases": search_results,
            "recallAt10": recall_at_10,
            "top1": top1,
            "top1Rate": top1_rate,
            "mrr": mrr,
            "latency": {"p50": statistics.median(search_timings), "p95": percentile(search_timings, 0.95), "max": max(search_timings)},
            "negativeControl": {"query": NEGATIVE_QUERY, "degraded": negative_payload.get("degraded"), "items": negative_payload.get("items", [])},
        },
        "checks": checks,
    }
    output = Path(args.out)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    failures = sum(not item["ok"] for item in checks)
    print(f"PASS={len(checks) - failures} FAIL={failures} artifact={output}")
    print(f"OBSERVED space={space['name']} live_pages={space['live_pages']} dirty={space['dirty_pages']} active_nodes={number(active['nodes'] if active else 0)} active_relations={number(active['relations'] if active else 0)} stale_evidence={stale_evidence}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
