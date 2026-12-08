#!/usr/bin/env python3
import argparse
import hashlib
import http.cookiejar
import json
import math
import os
import secrets
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

KINDS = {"fact", "relation", "multi_hop", "no_answer"}


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def nearest_rank_percentile(values, fraction):
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(len(ordered) * fraction))
    return ordered[rank - 1]


def load_manifest(path):
    with open(path, encoding="utf-8") as handle:
        manifest = json.load(handle)
    titles = {page["pageId"]: page["title"] for page in manifest.get("corpus", {}).get("pages", [])}
    for case in manifest.get("cases", []):
        for evidence in case.get("evidence", []):
            if evidence.get("basis") == "title" and not evidence.get("quote"):
                evidence["quote"] = titles.get(evidence.get("pageId"), "")
    errors = validate_manifest(manifest)
    if errors:
        raise ValueError("gold manifest 校验失败: " + "; ".join(errors))
    return manifest


def validate_manifest(manifest):
    errors = []
    if manifest.get("schemaVersion") != 1:
        errors.append("schemaVersion 必须为 1")
    if manifest.get("status") not in {"provisional", "verified"}:
        errors.append("status 必须为 provisional 或 verified")
    annotation = manifest.get("annotation") or {}
    if manifest.get("status") == "verified":
        if annotation.get("annotatorCount", 0) < 2:
            errors.append("verified 金标至少需要 2 名标注者")
        agreement = annotation.get("agreement")
        if not isinstance(agreement, (int, float)) or agreement < 0.85:
            errors.append("verified 金标一致率必须 >= 0.85")
    corpus = manifest.get("corpus") or {}
    pages = corpus.get("pages") or []
    page_ids = [page.get("pageId") for page in pages]
    if not page_ids or len(page_ids) != len(set(page_ids)):
        errors.append("corpus.pages 必须非空且 pageId 唯一")
    page_set = set(page_ids)
    for page in pages:
        if not isinstance(page.get("revision"), int) or page["revision"] < 1:
            errors.append(f"page revision 非法: {page.get('pageId')}")
        if not isinstance(page.get("indexVersion"), int) or page["indexVersion"] < 1:
            errors.append(f"page indexVersion 非法: {page.get('pageId')}")
    cases = manifest.get("cases") or []
    acl_cases = manifest.get("aclCases") or []
    ids = [case.get("id") for case in cases + acl_cases]
    if not ids or len(ids) != len(set(ids)):
        errors.append("case id 必须非空且全局唯一")
    for case in cases:
        cid = case.get("id", "?")
        kind = case.get("kind")
        query = case.get("query")
        relevant = case.get("relevantPages")
        evidence = case.get("evidence")
        if kind not in KINDS:
            errors.append(f"{cid}: kind 非法")
        if not isinstance(query, str) or not query.strip() or len(query) > 200:
            errors.append(f"{cid}: query 非法")
        if not isinstance(relevant, list) or len(relevant) != len(set(relevant)):
            errors.append(f"{cid}: relevantPages 必须唯一")
        if not set(relevant or []) <= page_set:
            errors.append(f"{cid}: relevantPages 超出冻结语料")
        if kind == "no_answer":
            if relevant:
                errors.append(f"{cid}: no_answer 不应有相关页")
            if evidence:
                errors.append(f"{cid}: no_answer 不应有证据")
        else:
            if not relevant:
                errors.append(f"{cid}: 正例必须有相关页")
            if not isinstance(evidence, list) or not evidence:
                errors.append(f"{cid}: 正例必须有证据")
            if evidence and not {item.get("pageId") for item in evidence} <= set(relevant):
                errors.append(f"{cid}: 证据页必须属于相关页")
            for item in evidence or []:
                if item.get("basis") not in {"title", "manual_excerpt", "title_and_excerpt"}:
                    errors.append(f"{cid}: evidence.basis 非法")
                if not isinstance(item.get("quote"), str) or not item["quote"].strip():
                    errors.append(f"{cid}: evidence.quote 不能为空")
        if kind in {"relation", "multi_hop"}:
            path = case.get("path")
            if not isinstance(path, list) or len(path) < 2 or set(path) != set(relevant):
                errors.append(f"{cid}: path 必须覆盖全部相关页且至少 2 页")
    for case in acl_cases:
        cid = case.get("id", "?")
        allowed = case.get("allowedSpaceIds") or []
        denied = case.get("deniedSpaceIds") or []
        relevant = case.get("relevantPages") or []
        if not isinstance(case.get("query"), str) or not case["query"].strip():
            errors.append(f"{cid}: query 非法")
        if not allowed or not denied:
            errors.append(f"{cid}: allowedSpaceIds/deniedSpaceIds 必须非空")
        if not set(relevant) <= page_set:
            errors.append(f"{cid}: relevantPages 超出冻结语料")
    gates = manifest.get("qualityGates") or {}
    for key in ("minRecallAt10", "minMrr", "minTop1Rate", "maxNegativeControlFalsePositiveRate"):
        value = gates.get(key)
        if not isinstance(value, (int, float)) or not 0 <= value <= 1:
            errors.append(f"qualityGates.{key} 必须在 [0,1]")
    p95 = gates.get("maxP95Seconds")
    if not isinstance(p95, (int, float)) or p95 <= 0:
        errors.append("qualityGates.maxP95Seconds 必须 > 0")
    return errors


def evaluate_ranking(case, items, k=10):
    relevant = set(case.get("relevantPages") or [])
    top = items[:k]
    returned = [item.get("pageId") for item in top]
    ranks = [index + 1 for index, page_id in enumerate(returned) if page_id in relevant]
    if case.get("kind") == "no_answer":
        return {
            "id": case["id"],
            "kind": case["kind"],
            "query": case["query"],
            "relevantPages": [],
            "returnedPages": returned,
            "firstRelevantRank": None,
            "recallAtK": None,
            "reciprocalRank": None,
            "top1": None,
            "falsePositive": bool(top),
        }
    recall = len(relevant & set(returned)) / len(relevant) if relevant else 0
    first = ranks[0] if ranks else None
    return {
        "id": case["id"],
        "kind": case["kind"],
        "query": case["query"],
        "relevantPages": sorted(relevant),
        "returnedPages": returned,
        "firstRelevantRank": first,
        "recallAtK": recall,
        "reciprocalRank": (1 / first) if first else 0,
        "top1": first == 1,
        "falsePositive": None,
    }


def summarize(results):
    positive = [item for item in results if item["kind"] != "no_answer"]
    negative = [item for item in results if item["kind"] == "no_answer"]
    by_kind = {}
    for kind in sorted({item["kind"] for item in results}):
        rows = [item for item in results if item["kind"] == kind]
        if kind == "no_answer":
            by_kind[kind] = {
                "count": len(rows),
                "falsePositiveRate": sum(bool(item["falsePositive"]) for item in rows) / len(rows),
            }
        else:
            by_kind[kind] = {
                "count": len(rows),
                "recallAt10": statistics.mean(item["recallAtK"] for item in rows),
                "mrr": statistics.mean(item["reciprocalRank"] for item in rows),
                "top1Rate": statistics.mean(bool(item["top1"]) for item in rows),
            }
    return {
        "positiveCount": len(positive),
        "noAnswerCount": len(negative),
        "recallAt10": statistics.mean(item["recallAtK"] for item in positive) if positive else None,
        "mrr": statistics.mean(item["reciprocalRank"] for item in positive) if positive else None,
        "top1Rate": statistics.mean(bool(item["top1"]) for item in positive) if positive else None,
        "negativeControlFalsePositiveRate": (
            sum(bool(item["falsePositive"]) for item in negative) / len(negative) if negative else None
        ),
        "byKind": by_kind,
    }


class Client:
    def __init__(self, base, timeout=60):
        self.base = base.rstrip("/")
        self.timeout = timeout
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.csrf = None

    def request(self, method, path, params=None, body=None):
        url = self.base + path
        if params:
            url += "?" + urllib.parse.urlencode(params, doseq=True)
        headers = {"accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["content-type"] = "application/json"
        if method.upper() not in {"GET", "HEAD"} and self.csrf:
            headers["x-csrf-token"] = self.csrf
        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                raw = response.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", "replace")
            raise RuntimeError(f"{method} {path} -> HTTP {error.code}: {raw[:500]}") from error

    def login(self, email, password):
        self.request("POST", "/auth/login", body={"email": email, "password": password})
        self.csrf = next((cookie.value for cookie in self.jar if cookie.name == "kh_csrf"), None)
        if not self.csrf:
            raise RuntimeError("登录响应缺少 kh_csrf")

    def search(self, query, space_ids, limit=10):
        started = time.perf_counter()
        payload = self.request("GET", "/search", params={"q": query, "spaceIds": ",".join(space_ids), "limit": limit})
        return payload, time.perf_counter() - started


def git_snapshot():
    def run(*args):
        result = subprocess.run(["git", *args], capture_output=True)
        if result.returncode != 0:
            return ""
        return result.stdout.decode("utf-8", "replace").strip()
    return {"commit": run("rev-parse", "HEAD"), "dirty": bool(run("status", "--short")), "head": run("log", "-1", "--oneline")}


def route_snapshot(client):
    rows = client.request("GET", "/admin/routes")
    selected = []
    for row in rows:
        if row.get("scopeType") == "global" and row.get("purpose") in {"embedding", "rerank"}:
            provider = row.get("provider") or {}
            selected.append({
                "purpose": row.get("purpose"),
                "providerId": row.get("providerId"),
                "providerName": provider.get("name"),
                "providerKind": provider.get("kind"),
                "providerEnabled": provider.get("enabled"),
                "model": row.get("model"),
                "updatedAt": row.get("updatedAt"),
            })
    return selected


def run_acl(client, manifest, timeout):
    token = f"{int(time.time())}-{uuid.uuid4().hex[:8]}"
    email = f"rag-s0-{token}@probe.kh.local"
    password = secrets.token_urlsafe(18) + "7"
    user_id = None
    checks = []
    run_error = None
    cleanup_error = None
    try:
        created = client.request("POST", "/admin/users", body={"email": email, "name": f"RAG S0 ACL {token}", "password": password})
        user_id = created["id"]
        denied = Client(client.base, timeout)
        denied.login(email, password)
        for case in manifest["aclCases"]:
            allowed_payload, _ = client.search(case["query"], case["allowedSpaceIds"], 10)
            denied_payload, _ = denied.search(case["query"], case["deniedSpaceIds"], 10)
            denied_items = denied_payload.get("items") or []
            leaked = [item for item in denied_items if item.get("spaceId") in set(case["deniedSpaceIds"])]
            checks.append({
                "id": case["id"],
                "allowedCount": len(allowed_payload.get("items") or []),
                "deniedCount": len(denied_items),
                "deniedSpaceLeaks": len(leaked),
                "ok": not denied_items and not leaked,
            })
    except Exception as error:
        run_error = error
    finally:
        if user_id:
            try:
                client.request("DELETE", f"/admin/users/{user_id}")
                users = client.request("GET", "/admin/users")
                rows = users if isinstance(users, list) else users.get("items", [])
                if any(row.get("id") == user_id for row in rows):
                    cleanup_error = "临时 ACL 用户仍存在"
                me = client.request("GET", "/auth/me")
                if not me.get("user", {}).get("isSystemAdmin"):
                    cleanup_error = "系统管理员状态异常"
            except Exception as error:
                cleanup_error = str(error)
        if cleanup_error:
            checks.append({"id": "ACL-CLEANUP", "ok": False, "error": cleanup_error})
    if run_error:
        raise run_error
    return checks, cleanup_error


def self_test():
    synthetic = {
        "schemaVersion": 1,
        "status": "provisional",
        "annotation": {"annotatorCount": 1, "verified": False},
        "corpus": {"pages": [
            {"pageId": "a", "revision": 1, "indexVersion": 1},
            {"pageId": "b", "revision": 1, "indexVersion": 1},
            {"pageId": "c", "revision": 1, "indexVersion": 1},
        ]},
        "qualityGates": {"minRecallAt10": 0, "minMrr": 0, "minTop1Rate": 0, "maxNegativeControlFalsePositiveRate": 1, "maxP95Seconds": 1},
        "cases": [
            {"id": "f", "kind": "fact", "query": "q", "relevantPages": ["a"], "evidence": [{"pageId": "a", "basis": "title", "quote": "a"}]},
            {"id": "r", "kind": "relation", "query": "q", "relevantPages": ["a", "b"], "path": ["a", "b"], "evidence": [{"pageId": "a", "basis": "title", "quote": "a"}, {"pageId": "b", "basis": "title", "quote": "b"}]},
            {"id": "n", "kind": "no_answer", "query": "q", "relevantPages": [], "evidence": []},
        ],
        "aclCases": [{"id": "acl", "query": "q", "allowedSpaceIds": ["s1"], "deniedSpaceIds": ["s1"], "relevantPages": ["a"]}],
    }
    assert validate_manifest(synthetic) == []
    fact = evaluate_ranking(synthetic["cases"][0], [{"pageId": "a"}, {"pageId": "b"}])
    relation = evaluate_ranking(synthetic["cases"][1], [{"pageId": "c"}, {"pageId": "b"}, {"pageId": "a"}])
    negative = evaluate_ranking(synthetic["cases"][2], [])
    assert fact["recallAtK"] == 1 and fact["reciprocalRank"] == 1 and fact["top1"] is True
    assert relation["recallAtK"] == 1 and relation["reciprocalRank"] == 0.5 and relation["top1"] is False
    assert negative["falsePositive"] is False
    summary = summarize([fact, relation, negative])
    assert summary["recallAt10"] == 1 and summary["mrr"] == 0.75 and summary["top1Rate"] == 0.5
    assert summary["negativeControlFalsePositiveRate"] == 0
    assert nearest_rank_percentile(list(range(1, 21)), 0.95) == 19
    bad = json.loads(json.dumps(synthetic))
    bad["cases"][0]["id"] = bad["cases"][1]["id"]
    assert any("唯一" in error for error in validate_manifest(bad))
    bad = json.loads(json.dumps(synthetic))
    bad["status"] = "verified"
    assert any("标注者" in error for error in validate_manifest(bad))
    print("PASS rag-eval self-test: manifest, macro Recall/MRR/Top1, no-answer, nearest-rank P95, verified gate")


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default=os.getenv("KH_BASE", "http://127.0.0.1:4000"))
    parser.add_argument("--manifest", default="tools/rag-gold-s0-v1.json")
    parser.add_argument("--out", default="var/s0-rag-eval-20261126/baseline.json")
    parser.add_argument("--email", default=os.getenv("KH_EMAIL", "admin@kh.local"))
    parser.add_argument("--password", default=os.getenv("KH_PASSWORD", "change_me_admin"))
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--k", type=int, default=10)
    parser.add_argument("--timeout", type=int, default=60)
    parser.add_argument("--enforce-quality", action="store_true")
    parser.add_argument("--no-acl-live", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    return parser.parse_args()


def main():
    args = parse_args()
    if args.self_test:
        self_test()
        return
    if args.runs < 1 or not 1 <= args.k <= 100:
        raise SystemExit("--runs 必须 >=1，--k 必须在 1..100")
    parsed = urllib.parse.urlparse(args.base)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise SystemExit("--base 必须是完整 http(s) URL")
    manifest = load_manifest(args.manifest)
    client = Client(args.base, args.timeout)
    client.login(args.email, args.password)
    routes = route_snapshot(client)
    space_id = manifest["corpus"]["spaceId"]
    all_results = []
    timings = []
    request_errors = []
    degraded = []
    for run_index in range(args.runs):
        for case in manifest["cases"]:
            try:
                payload, elapsed = client.search(case["query"], [space_id], args.k)
                timings.append(elapsed)
                if payload.get("degraded"):
                    degraded.append({"run": run_index + 1, "id": case["id"], "degraded": payload["degraded"]})
                result = evaluate_ranking(case, payload.get("items") or [], args.k)
                result["run"] = run_index + 1
                result["elapsedMs"] = round(elapsed * 1000, 3)
                result["items"] = [
                    {"rank": index + 1, "pageId": item.get("pageId"), "spaceId": item.get("spaceId"), "title": item.get("title"), "score": item.get("score"), "badges": item.get("badges")}
                    for index, item in enumerate((payload.get("items") or [])[:args.k])
                ]
                all_results.append(result)
            except Exception as error:
                request_errors.append({"run": run_index + 1, "id": case["id"], "error": str(error)})
    ranking_results = [item for item in all_results if item["run"] == 1]
    summary = summarize(ranking_results)
    p95 = nearest_rank_percentile(timings, 0.95)
    acl_checks = []
    acl_cleanup_error = None
    if not args.no_acl_live:
        acl_checks, acl_cleanup_error = run_acl(client, manifest, args.timeout)
    out_of_scope = [
        {"run": item["run"], "id": item["id"], "spaceId": entry["spaceId"]}
        for item in all_results for entry in item["items"] if entry["spaceId"] != space_id
    ]
    acl_leaks = sum(check.get("deniedSpaceLeaks", 0) for check in acl_checks)
    safety_checks = [
        {"name": "manifest-valid", "ok": True},
        {"name": "request-errors-zero", "ok": not request_errors, "detail": request_errors},
        {"name": "results-in-frozen-space", "ok": not out_of_scope, "detail": out_of_scope},
        {"name": "embedding-route-recorded", "ok": any(row["purpose"] == "embedding" for row in routes), "detail": routes},
        {"name": "acl-live-zero-leak", "ok": (not args.no_acl_live and acl_leaks == 0 and acl_cleanup_error is None), "detail": acl_checks},
        {"name": "acl-cleanup-verified", "ok": (not args.no_acl_live and acl_cleanup_error is None), "detail": acl_cleanup_error},
    ]
    gates = manifest["qualityGates"]
    quality_checks = [
        {"name": "recallAt10", "actual": summary["recallAt10"], "threshold": gates["minRecallAt10"], "ok": summary["recallAt10"] >= gates["minRecallAt10"]},
        {"name": "mrr", "actual": summary["mrr"], "threshold": gates["minMrr"], "ok": summary["mrr"] >= gates["minMrr"]},
        {"name": "top1Rate", "actual": summary["top1Rate"], "threshold": gates["minTop1Rate"], "ok": summary["top1Rate"] >= gates["minTop1Rate"]},
        {"name": "negativeControlFalsePositiveRate", "actual": summary["negativeControlFalsePositiveRate"], "threshold": gates["maxNegativeControlFalsePositiveRate"], "ok": summary["negativeControlFalsePositiveRate"] <= gates["maxNegativeControlFalsePositiveRate"]},
        {"name": "p95Seconds", "actual": p95, "threshold": gates["maxP95Seconds"], "ok": p95 <= gates["maxP95Seconds"]},
    ]
    safety_ok = all(check["ok"] for check in safety_checks)
    quality_ok = all(check["ok"] for check in quality_checks)
    report = {
        "observedAt": datetime.now(timezone.utc).isoformat(),
        "base": args.base,
        "manifest": {
            "path": args.manifest,
            "sha256": sha256_file(args.manifest),
            "datasetId": manifest["datasetId"],
            "status": manifest["status"],
            "annotation": manifest["annotation"],
            "spaceId": space_id,
            "pageCount": len(manifest["corpus"]["pages"]),
        },
        "code": {"path": str(Path(__file__).resolve()), "sha256": sha256_file(__file__), "git": git_snapshot()},
        "modelRoutes": routes,
        "run": {"rankingRun": 1, "runs": args.runs, "k": args.k, "requestCount": len(timings), "requestErrors": len(request_errors)},
        "metrics": {**summary, "latency": {"p50": statistics.median(timings) if timings else None, "p95": p95, "max": max(timings) if timings else None, "samples": len(timings)}},
        "degraded": degraded,
        "results": all_results,
        "acl": {"enabled": not args.no_acl_live, "leaks": acl_leaks, "cleanupError": acl_cleanup_error, "checks": acl_checks},
        "safetyChecks": safety_checks,
        "qualityChecks": quality_checks,
        "verdict": {"safetyPass": safety_ok, "qualityPass": quality_ok, "qualityEnforced": args.enforce_quality, "pass": safety_ok and (quality_ok if args.enforce_quality else True)},
    }
    output = Path(args.out)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"safetyPass": safety_ok, "qualityPass": quality_ok, "qualityEnforced": args.enforce_quality, "metrics": report["metrics"], "aclLeaks": acl_leaks, "artifact": str(output)}, ensure_ascii=False))
    sys.exit(0 if report["verdict"]["pass"] else 1)


if __name__ == "__main__":
    main()
