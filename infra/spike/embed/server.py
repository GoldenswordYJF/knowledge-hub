"""Spike B：Qwen3-Embedding-0.6B，OpenAI 兼容 /v1/embeddings，端口 8081。

设备由 KH_EMBED_DEVICE 选择（默认 CUDA）：
- CUDA：transformers + torch bf16 + SDPA，真批处理（KH_EMBED_BATCH，默认 8），RTX 5090 实测 11 ms/条、峰值 2.1 GB。
- NPU：OpenVINO 静态 IR [1,512]，须 ov_config NPU_COMPILER_TYPE=PLUGIN，逐条推理（实测 361 ms/条）。
两者都做 mean pooling + L2 normalize，输出 1024 维；向量逐元素一致。
"""
import os
import threading
import time
from typing import List, Union

import torch
import torch.nn.functional as F
from fastapi import FastAPI
from pydantic import BaseModel
from transformers import AutoTokenizer

MODEL_DIR = os.environ.get("KH_EMBED_MODEL", r"D:\Projects\Homework\knowledge-hub\models\Qwen3-Embedding-0.6B-ov-static")
CUDA_MODEL_DIR = os.environ.get(
    "KH_EMBED_CUDA_MODEL",
    r"D:\Projects\Homework\knowledge-hub\models\models\Qwen--Qwen3-Embedding-0.6B\snapshots\master",
)
DEVICE = os.environ.get("KH_EMBED_DEVICE", "CUDA").upper()
INT8 = os.environ.get("KH_EMBED_INT8", "0") == "1"
BATCH = int(os.environ.get("KH_EMBED_BATCH", "8"))
MAX_LEN = int(os.environ.get("KH_EMBED_MAXLEN", "512"))
MODEL_NAME = "Qwen3-Embedding-0.6B"

app = FastAPI(title="KH Embedding")
_state = {}
# uvicorn 把同步端点放进线程池并发执行，而模型实例不可重入：
# 并发推理会让其中一路直接 500。这里串行化，让请求排队而不是报错。
_INFER_LOCK = threading.Lock()


class EmbedRequest(BaseModel):
    input: Union[str, List[str]]
    model: str = MODEL_NAME
    encoding_format: str = "float"


@app.on_event("startup")
def _load():
    t0 = time.time()
    _state["device"] = DEVICE
    if DEVICE == "CUDA":
        if not torch.cuda.is_available():
            raise RuntimeError("KH_EMBED_DEVICE=CUDA 但 torch.cuda 不可用（需 cu12x 轮子）")
        from transformers import AutoModel

        tok = AutoTokenizer.from_pretrained(CUDA_MODEL_DIR, padding_side="left")
        model = AutoModel.from_pretrained(CUDA_MODEL_DIR, dtype=torch.bfloat16, attn_implementation="sdpa")
        model = model.cuda().eval()
        _state["backend"] = "cuda"
        if INT8:
            from torchao.quantization import Int8WeightOnlyConfig, quantize_

            quantize_(model, Int8WeightOnlyConfig())
            _state["quantization"] = "int8-weight-only"
    else:
        from optimum.intel import OVModelForFeatureExtraction

        tok = AutoTokenizer.from_pretrained(MODEL_DIR, padding_side="left")
        ov_config = {"NPU_COMPILER_TYPE": "PLUGIN"} if DEVICE == "NPU" else None
        model = OVModelForFeatureExtraction.from_pretrained(
            MODEL_DIR, device=DEVICE, dynamic_shapes=False, ov_config=ov_config
        )
        _state["backend"] = "openvino"
    _state["tok"], _state["model"] = tok, model
    _state["load_s"] = round(time.time() - t0, 2)
    print(f"[embed] loaded {MODEL_NAME} on {DEVICE} in {_state['load_s']}s", flush=True)


def _pool(hs, mask):
    # mean pooling over real tokens：与长度无关，且与 HF fp32 参考向量 cos≈1.0。
    mask = mask.unsqueeze(-1).float()
    emb = (hs * mask).sum(dim=1) / mask.sum(dim=1)
    # fp32 归一化：bf16 直接 normalize 会让模长落在 0.996 附近。
    return F.normalize(emb.float(), p=2, dim=1)


def _embed_cuda(texts: List[str]) -> torch.Tensor:
    tok, model = _state["tok"], _state["model"]
    with _INFER_LOCK:
        enc = tok(texts, padding=True, truncation=True, max_length=MAX_LEN, return_tensors="pt").to("cuda")
        with torch.inference_mode():
            hs = model(**enc).last_hidden_state
        emb = _pool(hs, enc["attention_mask"])
        return emb.cpu()


def _embed_openvino_one(text: str) -> List[float]:
    with _INFER_LOCK:
        tok, model = _state["tok"], _state["model"]
        enc = tok([text], padding="max_length", truncation=True, max_length=MAX_LEN, return_tensors="pt")
        with torch.no_grad():
            hs = model(**enc).last_hidden_state
        return _pool(hs, enc["attention_mask"])[0].tolist()


@app.get("/health")
def health():
    return {
        "status": "ok",
        "device": _state.get("device"),
        "backend": _state.get("backend"),
        "quantization": _state.get("quantization", "bf16" if _state.get("backend") == "cuda" else "ov-static"),
        "batch": BATCH if _state.get("backend") == "cuda" else 1,
        "model": MODEL_NAME,
        "dim": 1024,
        "load_s": _state.get("load_s"),
    }


@app.get("/v1/models")
def models():
    return {"object": "list", "data": [{"id": MODEL_NAME, "object": "model", "owned_by": f"kh-{DEVICE.lower()}"}]}


@app.post("/v1/embeddings")
def embeddings(req: EmbedRequest):
    texts = [req.input] if isinstance(req.input, str) else req.input
    t0 = time.time()
    if _state.get("backend") == "cuda":
        vecs = []
        for i in range(0, len(texts), BATCH):
            vecs.extend(_embed_cuda(texts[i:i + BATCH]).tolist())
    else:
        vecs = [_embed_openvino_one(t) for t in texts]
    data = [{"object": "embedding", "index": i, "embedding": v} for i, v in enumerate(vecs)]
    dt = time.time() - t0
    return {
        "object": "list",
        "data": data,
        "model": MODEL_NAME,
        "usage": {"prompt_tokens": sum(len(t) for t in texts), "total_tokens": sum(len(t) for t in texts)},
        "kh_latency_ms": round(dt * 1000, 1),
    }