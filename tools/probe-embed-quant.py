"""嵌入服务量化对照：固定文本集打一个端口，存方向量与耗时，供 int8/bf16 两边比 cos。

用法：python tools/probe-embed-quant.py <port> <out.json>
比较：python tools/probe-embed-quant.py --compare a.json b.json
"""
import json
import math
import sys
import time
import urllib.request

TEXTS = [
    "反无人机系统的探测链路包括雷达、光电、射频三种手段。",
    "The embedding dimension is 1024 and vectors are L2 normalized.",
    "请把这段会议纪要按议题拆成三条要点，并标出负责人。",
    "Qwen3-Embedding-0.6B 在 512 token 上限下的显存峰值约 2.1 GB。",
    "Knowledge Hub 的检索先做词形归一，再走 HNSW 近邻。",
    "2026年11月23日夜间温度墙导致两次 429，属 DIMM 侧问题。",
    "visio 导出的 emf 插入 word 后缩放不失真，但字高要按版心算。",
    "Inkling 2 Mini 每层 128 个专家取 top-8，24 物理层跑 48 次。",
    "How do I reset the admin password of the router?",
    "本文提出一种基于稀疏专家模型的低功耗推理方法。",
    "OCR 走 RapidOCR CPU 腿，召回 91.8%，长边压到 2000 像素。",
    "语音转写用 paraformer-zh int8，字错率 4.72%。",
    "The MoE expert cache keeps 21.9% of experts resident in VRAM.",
    "请你总结一下上面三段话的共同主题，不超过五十字。",
    "docker 镜像拉取默认走 tuna 与 1ms.run 两个国内源。",
    "Strata 0.1.66 把 route tail skip 的缺省从开改成关，导致 decode 掉 16%。",
]


def _post(port: int, texts):
    body = json.dumps({"input": texts, "model": "Qwen3-Embedding-0.6B"}).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/embeddings", data=body,
        headers={"Content-Type": "application/json"})
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=600) as r:
        out = json.loads(r.read().decode("utf-8"))
    return out, round((time.time() - t0) * 1000, 1)


def _cos(a, b):
    num = sum(x * y for x, y in zip(a, b))
    da = math.sqrt(sum(x * x for x in a))
    db = math.sqrt(sum(y * y for y in b))
    return num / (da * db) if da and db else 0.0


def capture(port: int, path: str):
    vecs, ms = _post(port, TEXTS)
    emb = [d["embedding"] for d in sorted(vecs["data"], key=lambda d: d["index"])]
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=10) as r:
        health = json.loads(r.read().decode("utf-8"))
    json.dump({"port": port, "health": health, "batch_ms": ms,
               "per_text_ms": round(ms / len(TEXTS), 2), "n": len(TEXTS),
               "vectors": emb}, open(path, "w", encoding="utf-8"))
    print(f"captured {len(emb)} x {len(emb[0])} in {ms} ms ({ms/len(emb):.1f} ms/条) "
          f"health={health.get('device')}/{health.get('backend')} -> {path}", flush=True)


def compare(a_path: str, b_path: str):
    a, b = (json.load(open(p, encoding="utf-8")) for p in (a_path, b_path))
    cos = [_cos(x, y) for x, y in zip(a["vectors"], b["vectors"])]
    dist = [max(abs(x - y) for x, y in zip(u, v)) for u, v in zip(a["vectors"], b["vectors"])]
    print(f"A={a['health'].get('device')}/{a['health'].get('backend')} "
          f"{a['per_text_ms']} ms/条  B={b['health'].get('device')}/{b['health'].get('backend')} "
          f"{b['per_text_ms']} ms/条")
    print(f"cos min={min(cos):.6f} mean={sum(cos)/len(cos):.6f}  max|Δ|={max(dist):.6f}")
    for t, c in sorted(zip(TEXTS, cos), key=lambda x: x[1])[:3]:
        print(f"  worst cos {c:.6f} <- {t}")
    # 排序稳定性：同一批文本互为库时，两边 top-3 的重合度
    def top3(m):
        return [set(sorted(range(len(r)), key=lambda i: -r[i])[:3]) for r in m]
    sa, sb = (_sim_matrix(a["vectors"]), _sim_matrix(b["vectors"]))
    hit = sum(len(x & y) for x, y in zip(top3(sa), top3(sb))) / (3 * len(sa))
    print(f"top-3 重合度 {hit:.3f}（1.0 = 检索排序完全不变）")


def _sim_matrix(vectors):
    return [[_cos(u, v) for v in vectors] for u in vectors]


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--compare":
        compare(sys.argv[2], sys.argv[3])
    elif len(sys.argv) == 3:
        capture(int(sys.argv[1]), sys.argv[2])
    else:
        print(__doc__)
        sys.exit(2)
