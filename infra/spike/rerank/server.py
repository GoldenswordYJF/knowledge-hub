"""Rerank 侧车服务（端口默认 8084）。

OpenAI 兼容 /rerank 端点（与 @kh/shared rerankTexts 客户端契约一致）：
- POST /v1/rerank   { model, query, documents, top_n } → { results: [{ index, relevance_score }] }
- GET /health
- GET /v1/models

单进程 + 串行推理锁：模型实例不可重入，并发请求排队而非报错（同 embed/STS 服务）。
"""
import os
import threading

import torch
from fastapi import FastAPI, Request, Response
from sentence_transformers import CrossEncoder

MODEL_DIR = os.environ.get(
    "KH_RERANK_MODEL",
    r"D:\Projects\Homework\knowledge-hub\models\bge-reranker-v2-m3",
)
MODEL_NAME = os.environ.get("KH_RERANK_MODEL_NAME", "bge-reranker-v2-m3")
PORT = int(os.environ.get("KH_RERANK_PORT", "8084"))
# 每对 (query, doc) 截断长度：v2-m3 tokenizer 上限 8192，不截断时长块（实测最长 13k 字）
# 会让单请求跑几十分钟；512 与 bge-small 时代行为及 STS 文档 token 预算对齐。
MAX_LENGTH = int(os.environ.get("KH_RERANK_MAX_LENGTH", "512"))
# 推理 batch：默认 32 时 32 篇×512 token 满载实测整卡 +986 MiB；8 把激活峰值砍到 1/4，
# 代价只是 32 篇从 1 次 forward 变 4 次（实测总耗时仍在秒级，RAG 总预算 3s 内）。
BATCH = int(os.environ.get("KH_RERANK_BATCH", "8"))
# 权重精度：float32（缺省）/ float16 / bfloat16。fp16 权重减半（v2-m3 约省 1 GiB 显存），
# 但分数是门禁（RAG_MIN_RERANK_SCORE）的输入，切换后须复测分离度（tools/probe-rerank-gate.ts）。
DTYPE = os.environ.get("KH_RERANK_DTYPE", "float32").lower()

app = FastAPI(title="KH Rerank")
_state = {}
_INFER_LOCK = threading.Lock()


@app.on_event("startup")
def _load():
    import time

    t0 = time.time()
    model_kwargs = None
    if DTYPE in ("float16", "fp16", "half"):
        model_kwargs = {"dtype": torch.float16}
    elif DTYPE in ("bfloat16", "bf16"):
        model_kwargs = {"dtype": torch.bfloat16}
    _state["model"] = CrossEncoder(MODEL_DIR, device="cuda", model_kwargs=model_kwargs)
    _state["load_s"] = round(time.time() - t0, 2)
    print(f"[rerank] model loaded in {_state['load_s']}s (dtype={DTYPE})", flush=True)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "model": MODEL_NAME,
        "load_s": _state.get("load_s"),
        "batch": BATCH,
        "dtype": DTYPE,
    }


@app.get("/v1/models")
def models():
    return {"data": [{"id": MODEL_NAME, "object": "model", "owned_by": "kh"}], "object": "list"}


@app.post("/v1/rerank")
async def rerank(request: Request):
    try:
        body = await request.json()
    except Exception:
        return Response(content='{"error": "invalid json"}', status_code=400, media_type="application/json")
    query = body.get("query")
    documents = body.get("documents")
    top_n = body.get("top_n")
    if not isinstance(query, str) or not isinstance(documents, list) or not documents or not isinstance(top_n, int) or top_n < 1:
        return Response(content='{"error": "invalid request"}', status_code=400, media_type="application/json")
    top_n = min(top_n, len(documents))
    model = _state["model"]
    with _INFER_LOCK:
        with torch.inference_mode():
            scores = model.predict([(query, d) for d in documents], show_progress_bar=False, convert_to_numpy=True, max_length=MAX_LENGTH, batch_size=BATCH)
    ranked = sorted(range(len(documents)), key=lambda i: scores[i], reverse=True)[:top_n]
    return {"results": [{"index": i, "relevance_score": float(scores[i])} for i in ranked]}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=PORT)
