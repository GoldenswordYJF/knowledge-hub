"""STS/ColBERT 侧车服务（端口默认 8083）。

二进制协议（KHSTS001 / KHRES001）：
- POST /sts/query   查询文本 → query token bytes（float16-le）
- POST /sts/encode  文档文本 → document token bytes（float16-le）
- POST /sts/score   query + document token bytes → maxsim 分数（float32）

单进程 + 串行推理锁：模型实例不可重入，并发请求排队而非报错（同 embed 服务）。
索引侧每批 8 条，单次锁持有约 65ms，查询侧 query+score 均在 800ms 预算内。
"""
import os
import threading

import numpy as np
import torch
from fastapi import FastAPI, Request, Response

from model import load_model
from protocol import (
    DIM,
    DOCUMENT_TOKENS,
    QUERY_TOKENS,
    TOKEN_BYTES,
    ProtocolError,
    bytes_to_tokens,
    decode_request,
    encode_response,
    maxsim,
    sha256,
    tokens_to_bytes,
)

MODEL_DIR = os.environ.get(
    "KH_STS_MODEL",
    r"D:\Projects\Homework\knowledge-hub\models\jina-colbert-v2",
)
PORT = int(os.environ.get("KH_STS_PORT", "8083"))
BATCH = int(os.environ.get("KH_STS_BATCH", "8"))

app = FastAPI(title="KH STS")
_state = {}
_INFER_LOCK = threading.Lock()


@app.on_event("startup")
def _load():
    import time

    t0 = time.time()
    _state["model"] = load_model(MODEL_DIR)
    _state["load_s"] = round(time.time() - t0, 2)
    print(f"[sts] model loaded in {_state['load_s']}s", flush=True)


def _query_bytes(text: str):
    model = _state["model"]
    with _INFER_LOCK:
        with torch.inference_mode():
            tensor = model.encode_query(text, normalize_embeddings=False, show_progress_bar=False)
    fp32 = tensor.float().cpu().numpy()
    return tokens_to_bytes(fp32)


def _encode_bytes(texts):
    model = _state["model"]
    with _INFER_LOCK:
        with torch.inference_mode():
            tensors = model.encode_document(
                texts, batch_size=BATCH, normalize_embeddings=False, show_progress_bar=False,
            )
    out = []
    for tensor in tensors:
        fp32 = tensor.float().cpu().numpy()
        out.append(tokens_to_bytes(fp32))
    return out


def _error(code: str, message: str, request_id: str) -> bytes:
    # 协议要求 requestId 非空；解码失败时无法回显，用固定占位避免把错误帧又抛成 500。
    return encode_response(
        {
            "v": 1,
            "kind": "error",
            "requestId": request_id or "00000000-0000-0000-0000-000000000000",
            "error": {"code": code, "message": message[:512]},
        },
        b"",
    )


@app.post("/sts/query")
async def query(request: Request):
    body = await request.body()
    request_id = ""
    try:
        meta, payload = decode_request(body)
        request_id = meta["requestId"]
        query_bytes = _query_bytes(payload.decode("utf-8"))
        token_count = len(query_bytes) // TOKEN_BYTES
        return Response(
            content=encode_response(
                {
                    "v": 1,
                    "kind": "query",
                    "requestId": meta["requestId"],
                    "identity": meta["identity"],
                    "tokenCount": token_count,
                    "tokenSha256": sha256(query_bytes),
                },
                query_bytes,
            ),
            media_type="application/octet-stream",
        )
    except ProtocolError as err:
        return Response(content=_error("INVALID_REQUEST", str(err), request_id), media_type="application/octet-stream")
    except Exception as err:  # noqa: BLE001
        return Response(content=_error("INTERNAL_ERROR", str(err), request_id), media_type="application/octet-stream")


@app.post("/sts/encode")
async def encode(request: Request):
    body = await request.body()
    request_id = ""
    try:
        meta, payload = decode_request(body)
        request_id = meta["requestId"]
        bytes_list = _encode_bytes(list(payload))
        documents = [
            {
                "textIndex": i,
                "tokenCount": len(b) // TOKEN_BYTES,
                "tokenSha256": sha256(b),
            }
            for i, b in enumerate(bytes_list)
        ]
        return Response(
            content=encode_response(
                {
                    "v": 1,
                    "kind": "encode",
                    "requestId": meta["requestId"],
                    "identity": meta["identity"],
                    "documents": documents,
                },
                b"".join(bytes_list),
            ),
            media_type="application/octet-stream",
        )
    except ProtocolError as err:
        return Response(content=_error("INVALID_REQUEST", str(err), request_id), media_type="application/octet-stream")
    except Exception as err:  # noqa: BLE001
        return Response(content=_error("INTERNAL_ERROR", str(err), request_id), media_type="application/octet-stream")


@app.post("/sts/score")
async def score(request: Request):
    body = await request.body()
    request_id = ""
    try:
        meta, payload = decode_request(body)
        request_id = meta["requestId"]
        query_count = meta["queryTokenCount"]
        query_bytes = payload[: query_count * TOKEN_BYTES]
        query_tokens = bytes_to_tokens(query_bytes, query_count)
        offset = query_count * TOKEN_BYTES
        document_tokens = []
        for doc in meta["documents"]:
            end = offset + doc["tokenCount"] * TOKEN_BYTES
            document_tokens.append(bytes_to_tokens(payload[offset:end], doc["tokenCount"]))
            offset = end
        scores = maxsim(query_tokens, document_tokens)
        payload_out = np.asarray(scores, dtype=np.float32).tobytes()
        return Response(
            content=encode_response(
                {
                    "v": 1,
                    "kind": "score",
                    "requestId": meta["requestId"],
                    "identity": meta["identity"],
                    "scores": [{"chunkId": doc["chunkId"]} for doc in meta["documents"]],
                },
                payload_out,
            ),
            media_type="application/octet-stream",
        )
    except ProtocolError as err:
        return Response(content=_error("INVALID_REQUEST", str(err), request_id), media_type="application/octet-stream")
    except Exception as err:  # noqa: BLE001
        return Response(content=_error("INTERNAL_ERROR", str(err), request_id), media_type="application/octet-stream")


@app.get("/health")
def health():
    return {
        "status": "ok",
        "backend": "cuda",
        "dim": DIM,
        "queryTokens": QUERY_TOKENS,
        "documentTokens": DOCUMENT_TOKENS,
        "batch": BATCH,
        "load_s": _state.get("load_s"),
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=PORT)
