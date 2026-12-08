import argparse
import importlib.util
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("rag_eval", ROOT / "tools" / "probe-rag-eval.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:4012")
    parser.add_argument("--space", default="135bbb6a-ccd0-465a-bb90-e48362e75dcc")
    parser.add_argument("--email", default="admin@kh.local")
    parser.add_argument("--password", default="change_me_admin")
    parser.add_argument("--out", default=str(ROOT / "var" / "s1-mutation.json"))
    args = parser.parse_args()
    client = module.Client(args.base)
    client.login(args.email, args.password)
    checks = []

    def check(name, ok, detail=None):
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    def request(method, path, body=None):
        return client.request(method, path, body=body)

    def sql(query):
        result = subprocess.run(["docker", "exec", "kh-pg", "psql", "-U", "kh", "-d", "kh_s1_mig_20261126", "-Atc", query], check=True, capture_output=True, text=True)
        return result.stdout.strip()

    initial = request("GET", f"/knowledge/spaces/{args.space}/status")
    old_run = initial["activeRunId"]
    old_ontology = initial["ontology"]
    check("clean_fixture", old_run and old_ontology and old_ontology["status"] == "published")
    latest_version = int(sql(f"SELECT max(version) FROM knowledge_ontologies WHERE space_id='{args.space}'::uuid"))
    payload = {"types": old_ontology["types"], "relationTypes": old_ontology["relationTypes"], "expectedVersion": 0}
    draft = request("PUT", f"/knowledge/spaces/{args.space}/ontology", payload)
    check("create_draft", draft["status"] == "draft" and draft["version"] == latest_version + 1, draft["version"])
    stale = False
    try:
        request("PUT", f"/knowledge/spaces/{args.space}/ontology", payload)
    except RuntimeError as error:
        stale = "HTTP 409" in str(error)
    check("stale_first_draft_rejected", stale)
    saved = request("PUT", f"/knowledge/spaces/{args.space}/ontology", {**payload, "expectedVersion": draft["version"]})
    check("draft_version_increments", saved["version"] == draft["version"] + 1, saved["version"])
    published = request("POST", f"/knowledge/spaces/{args.space}/ontology/publish", {"expectedVersion": saved["version"]})
    status = request("GET", f"/knowledge/spaces/{args.space}/status")
    check("publish_switches_ontology", status["ontology"]["id"] == published["id"])
    check("publish_invalidates_graph", status["activeRunId"] is None, status["activeRunId"])
    hidden_graph = request("GET", f"/knowledge/spaces/{args.space}/graph")
    check("unpublished_graph_hidden", hidden_graph["runId"] is None and hidden_graph["nodes"] == [] and hidden_graph["edges"] == [], hidden_graph)
    queued = request("POST", f"/knowledge/spaces/{args.space}/build", {"full": True})
    queued_row = sql(f"SELECT base_run_id,ontology_id FROM knowledge_graph_runs WHERE id='{queued['runId']}'::uuid").split("|")
    check("full_build_has_no_base", queued_row[0] == "" and queued_row[1] == published["id"], queued)
    blocked = False
    try:
        request("POST", f"/knowledge/spaces/{args.space}/rollback", {"runId": old_run})
    except RuntimeError as error:
        blocked = "HTTP 409" in str(error) and "进行中" in str(error)
    check("rollback_rejects_queued", blocked)
    sql(f"DELETE FROM knowledge_graph_runs WHERE id = '{queued['runId']}'::uuid")
    request("POST", f"/knowledge/spaces/{args.space}/rollback", {"runId": old_run})
    restored = request("GET", f"/knowledge/spaces/{args.space}/status")
    check("rollback_restores_pointers", restored["activeRunId"] == old_run and restored["ontology"]["id"] == old_ontology["id"], {"runId": restored["activeRunId"], "ontologyId": restored["ontology"]["id"]})
    sql(f"UPDATE spaces SET archived_at=now() WHERE id='{args.space}'::uuid")
    try:
        archived_blocked = []
        for path in ("graph", "relations"):
            try:
                request("GET", f"/knowledge/spaces/{args.space}/{path}")
            except RuntimeError as error:
                archived_blocked.append("HTTP 404" in str(error))
        check("archived_space_graph_hidden", len(archived_blocked) == 2 and all(archived_blocked), archived_blocked)
    finally:
        sql(f"UPDATE spaces SET archived_at=NULL WHERE id='{args.space}'::uuid")
    result = {"spaceId": args.space, "checks": checks, "pass": all(row["ok"] for row in checks)}
    Path(args.out).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
