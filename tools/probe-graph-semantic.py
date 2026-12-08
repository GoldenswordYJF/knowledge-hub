#!/usr/bin/env python3
"""WSL 内运行：python3 tools/probe-graph-semantic.py [--min-precision 0.8] [--min-recall 0.8]"""
import argparse
import subprocess

CASES = [
    {
        "name": "fixed-wing",
        "split": "dev",
        "source": "01a210d2-850e-76c1-9345-4c069b7e791a",
        "relevant": ["01a20745-5ccb-7d18-a45c-161f39d64b2d"],
    },
    {
        "name": "isp-imaging",
        "split": "dev",
        "source": "01a210c2-24d0-7a9e-b520-2505c5ab5b97",
        "relevant": [
            "01a207f3-41e5-717a-997d-2d7f2be912d3",
            "01a1fde2-62a5-7a90-a6b4-f938b0d55453",
        ],
    },
    {
        "name": "mtf-imaging",
        "split": "dev",
        "source": "01a207f3-41e5-717a-997d-2d7f2be912d3",
        "relevant": [
            "01a210c2-24d0-7a9e-b520-2505c5ab5b97",
            "01a1fde2-62a5-7a90-a6b4-f938b0d55453",
        ],
    },
    {
        "name": "lidar-slam",
        "split": "dev",
        "source": "01a207dd-6f7d-7cae-acc5-b453929b2022",
        "relevant": ["01a210f5-c664-7a9b-a002-0a4f9ad18457"],
    },
    {
        "name": "ethernet-phy",
        "split": "holdout",
        "source": "01a1fddf-a64e-733e-9327-76bd5b7990f2",
        "relevant": [
            "01a203ce-5640-7db0-927d-015f5589d206",
            "01a1fde2-d8a2-7068-8fe6-ff6c037785d1",
        ],
    },
    {
        "name": "uav-payload",
        "split": "holdout",
        "source": "01a210e5-76ce-7e09-9c99-c7714cb90f87",
        "relevant": ["01a20745-5ccb-7d18-a45c-161f39d64b2d"],
    },
]


def psql(sql):
    result = subprocess.run(
        ["docker", "exec", "kh-pg", "psql", "-q", "-tA", "-F", "|", "-U", "kh", "-d", "kh", "-c", sql],
        check=True,
        text=True,
        capture_output=True,
    )
    return [line.split("|") for line in result.stdout.splitlines() if line]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--min-precision", type=float, default=0.0)
    parser.add_argument("--min-recall", type=float, default=0.0)
    args = parser.parse_args()
    ids = sorted({case["source"] for case in CASES} | {pid for case in CASES for pid in case["relevant"]})
    id_list = ",".join(f"'{pid}'" for pid in ids)
    titles = {pid: title for pid, title in psql(f"SELECT id,title FROM pages WHERE id IN ({id_list})")}
    rows = psql(
        "SELECT e.src_page_id,e.dst_page_id,e.kind,e.weight FROM page_edges e "
        f"WHERE e.src_page_id IN ({id_list}) OR e.dst_page_id IN ({id_list})"
    )
    incident = {pid: set() for pid in ids}
    for src, dst, _kind, _weight in rows:
        if src in incident and dst in titles:
            incident[src].add(dst)
        if dst in incident and src in titles:
            incident[dst].add(src)

    totals = {"predicted": 0, "relevant": 0, "tp": 0}
    split_totals = {}
    failed = False
    for case in CASES:
        predicted = incident[case["source"]]
        relevant = set(case["relevant"])
        tp = predicted & relevant
        precision = len(tp) / len(predicted) if predicted else 1.0
        recall = len(tp) / len(relevant) if relevant else 1.0
        false_positives = sorted(titles[pid] for pid in predicted - relevant)
        missed = sorted(titles[pid] for pid in relevant - predicted)
        print(
            f"{case['name']} split={case['split']} predicted={len(predicted)} "
            f"tp={len(tp)} precision={precision:.3f} recall={recall:.3f}"
        )
        if false_positives:
            print("  false_positives=" + " ; ".join(false_positives))
        if missed:
            print("  missed=" + " ; ".join(missed))
        for key, value in (("predicted", len(predicted)), ("relevant", len(relevant)), ("tp", len(tp))):
            totals[key] += value
            split = split_totals.setdefault(case["split"], {"predicted": 0, "relevant": 0, "tp": 0})
            split[key] += value
    for split, values in [("all", totals), *sorted(split_totals.items())]:
        precision = values["tp"] / values["predicted"] if values["predicted"] else 1.0
        recall = values["tp"] / values["relevant"] if values["relevant"] else 1.0
        print(
            f"TOTAL split={split} predicted={values['predicted']} tp={values['tp']} "
            f"precision={precision:.3f} recall={recall:.3f}"
        )
        if split == "all":
            failed = precision + 1e-12 < args.min_precision or recall + 1e-12 < args.min_recall
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
