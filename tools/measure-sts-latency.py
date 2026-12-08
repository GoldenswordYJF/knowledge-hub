#!/usr/bin/env python3
"""Measure STS sidecar encode/score latency (for sizing the STS recall pool)."""
import time
import urllib.request

from protocol import (
    DIM,
    DOCUMENT_TOKENS,
    QUERY_TOKENS,
    TOKEN_BYTES,
    ALGORITHM,
    PRECISION,
    encode_request,
    encode_texts_request,
    decode_response,
    identity_of,
    sha256,
)

BASE = "http://127.0.0.1:8083"
PROVIDER_ID = "0190f000-0000-7000-8000-000000000001"
MODEL = "jina-colbert-v2"
REVISION = "a9dc5cd7293d4c71dbbba04829923ba4d0e4f6ea"
TOKENIZER_HASH = "60aeacc24f3d75c34628dfee5b7fed4bcce9a55def52b49f62a0b09d65a44b0b"
REQ_ID = "a1b2c3d4-0000-7000-8000-000000000001"

DOC = (
    "本方案针对 Zynq7000 的 PS 以太网 MAC 接入两颗 DP83867 的设计展开说明。"
    "首先对 GMII 与 RGMII 的时序差异、时钟域交叉以及物理层信号完整性进行建模，"
    "然后通过 Vivado 的 IP 数据库验证各速率档下的链路裕量。实验表明，在 100M/1000M 档，"
    "采用 8 位宽寄存器缓冲后，抖动被控制在可接受范围内。"
) * 4

QUERY = "Zynq7000 的 PS 以太网 MAC 怎么接入两颗 DP83867"


def make_meta(kind, **extra):
    base = {
        "v": 1,
        "kind": kind,
        "requestId": REQ_ID,
        "providerId": PROVIDER_ID,
        "model": MODEL,
        "revision": REVISION,
        "dim": DIM,
        "precision": PRECISION,
        "tokenizerHash": TOKENIZER_HASH,
        "algorithm": ALGORITHM,
    }
    base.update(extra)
    base["identity"] = identity_of(base)
    return base


def post(path, body: bytes):
    req = urllib.request.Request(
        f"{BASE}{path}", data=body, headers={"Content-Type": "application/octet-stream"}, method="POST"
    )
    return urllib.request.urlopen(req, timeout=60).read()


def post_decode(path, body: bytes):
    meta, payload = decode_response(post(path, body))
    if meta.get("kind") == "error":
        raise RuntimeError(f"server error: {meta['error']}")
    return meta, payload


def encode_docs(n):
    emeta = make_meta("encode", maxDocuments=n, maxDocumentTokens=DOCUMENT_TOKENS)
    ebody = encode_texts_request(emeta, [DOC] * n)
    meta, payload = post_decode("/sts/encode", ebody)
    docs = meta["documents"]
    chunks = []
    off = 0
    for d in docs:
        end = off + d["tokenCount"] * TOKEN_BYTES
        chunks.append((payload[off:end], d["tokenCount"], d["tokenSha256"]))
        off = end
    return chunks


def main():
    # --- query encode ---
    qmeta = make_meta("query", queryMaxTokens=QUERY_TOKENS)
    qbody = encode_request(qmeta, QUERY.encode("utf8"))
    t0 = time.perf_counter()
    qmeta_out, query_bytes = post_decode("/sts/query", qbody)
    dt = (time.perf_counter() - t0) * 1000
    print(f"query encode: {dt:.1f} ms, tokenCount={qmeta_out['tokenCount']}")

    # --- document encode, several batch sizes ---
    for n in (1, 8, 30, 60, 100):
        t0 = time.perf_counter()
        encode_docs(n)
        dt = (time.perf_counter() - t0) * 1000
        print(f"encode x{n}: {dt:.1f} ms ({dt / n:.1f} ms/doc)")

    # --- score ---
    for n in (30, 60, 100):
        chunks = encode_docs(n)
        doc_meta = [
            {"chunkId": f"0190f000-0000-7000-8000-0000000000{i:02d}",
             "tokenCount": c[1], "contentSha256": c[2]}
            for i, c in enumerate(chunks)
        ]
        payload = query_bytes + b"".join(c[0] for c in chunks)
        smeta = make_meta(
            "score",
            queryTokenCount=qmeta_out["tokenCount"],
            querySha256=sha256(query_bytes),
            documents=doc_meta,
        )
        sbody = encode_request(smeta, payload)
        t0 = time.perf_counter()
        smeta_out, scores = post_decode("/sts/score", sbody)
        dt = (time.perf_counter() - t0) * 1000
        print(f"score x{n}: {dt:.1f} ms ({dt / n:.1f} ms/doc), sample={list(scores[:4])}")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001
        print(f"ERROR: {type(e).__name__}: {e}")
