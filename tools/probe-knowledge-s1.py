import argparse
import json
import sys
from pathlib import Path

import importlib.util

sys.path.insert(0, str(Path(__file__).resolve().parent))
spec = importlib.util.spec_from_file_location("probe_rag_eval", Path(__file__).with_name("probe-rag-eval.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
Client = module.Client


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:4000")
    parser.add_argument("--space", default="01a1fd42-0644-729c-8214-0c413e4ceea7")
    parser.add_argument("--email", default="admin@kh.local")
    parser.add_argument("--password", default="change_me_admin")
    parser.add_argument("--out")
    args = parser.parse_args()
    client = Client(args.base, 60)
    client.login(args.email, args.password)
    checks = []

    def check(name, ok, detail=None):
        checks.append({"name": name, "ok": bool(ok), "detail": detail})

    status = client.request("GET", f"/knowledge/spaces/{args.space}/status")
    check("published_ontology", bool(status.get("ontology")), status.get("ontology"))
    ontology = client.request("GET", f"/knowledge/spaces/{args.space}/ontology")
    check("ontology_endpoint", bool(ontology.get("ontology")), ontology)
    graph = client.request("GET", f"/knowledge/spaces/{args.space}/graph?limit=200")
    check("graph_run", bool(graph.get("runId")), graph.get("runId"))
    check("graph_nodes", len(graph.get("nodes") or []) > 0, len(graph.get("nodes") or []))
    required = {"pageId", "pageTitle", "chunkId", "chunkOrdinal", "pageRevision", "indexVersion", "startOffset", "endOffset", "quote", "anchor"}
    edges = graph.get("edges") or []
    check("edge_exact_evidence", all(required <= set(edge.get("evidence") or {}) for edge in edges), len(edges))
    check("edge_direction", all(isinstance(edge.get("directed"), bool) for edge in edges), len(edges))
    relations = client.request("GET", f"/knowledge/spaces/{args.space}/relations?limit=200")
    check("relations_run_match", relations.get("runId") == graph.get("runId"), relations.get("runId"))
    if graph.get("nodes"):
        node = graph["nodes"][0]
        detail = client.request("GET", f"/knowledge/nodes/{node['id']}?expectedRunId={graph['runId']}")
        evidence = detail.get("evidence") or []
        check("node_evidence", bool(evidence), len(evidence))
        check("node_evidence_location", all({"pageId", "chunkId", "chunkOrdinal", "startOffset", "endOffset", "pageRevision", "indexVersion"} <= set(item) for item in evidence))
        node_relations = client.request("GET", f"/knowledge/nodes/{node['id']}/relations?expectedRunId={graph['runId']}")
        check("node_relations_run_match", node_relations.get("runId") == graph.get("runId"))
    result = {"spaceId": args.space, "checks": checks, "pass": all(item["ok"] for item in checks)}
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.out:
        Path(args.out).write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
