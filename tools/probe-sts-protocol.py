import base64
import json
import struct
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from infra.spike.sts.protocol import (  # noqa: E402
    ProtocolError, TOKEN_BYTES, bytes_to_tokens, decode_request, decode_response,
    encode_request, encode_response, encode_texts_request, maxsim, sha256,
    tokens_to_bytes,
)


def main():
    fixture = json.loads((ROOT / "var/sts-protocol-golden.json").read_text(encoding="utf-8"))
    checks = []

    def ok(name):
        checks.append(name)

    for name in ("query", "encode", "score"):
        body = base64.b64decode(fixture[name])
        meta, payload = decode_request(body)
        rebuilt = encode_texts_request(meta, payload) if name == "encode" else encode_request(meta, payload)
        assert rebuilt == body, name
        ok(f"R-728 {name}_ts_python_byte_identical")

    for name in ("queryResponse", "encodeResponse", "scoreResponse", "errorResponse"):
        body = base64.b64decode(fixture[name])
        meta, payload = decode_response(body)
        assert encode_response(meta, payload) == body, name
        ok(f"R-729 {name}_ts_python_byte_identical")

    query = bytes_to_tokens(base64.b64decode(fixture["queryBytes"]), 2)
    document_a = bytes_to_tokens(base64.b64decode(fixture["documentABytes"]), 1)
    document_b = bytes_to_tokens(base64.b64decode(fixture["documentBBytes"]), 2)
    assert tokens_to_bytes(query) == base64.b64decode(fixture["queryBytes"])
    assert tokens_to_bytes(document_a) == base64.b64decode(fixture["documentABytes"])
    assert tokens_to_bytes(document_b) == base64.b64decode(fixture["documentBBytes"])
    ok("R-730 float16_ts_python_byte_identical")
    scores = maxsim(query, [document_a, document_b])
    assert np.array_equal(scores, np.asarray(fixture["maxsim"], dtype="<f4"))
    ok("R-731 maxsim_ts_python_exact")
    edge_bytes = base64.b64decode(fixture["float16EdgeBytes"])
    edge_values = np.zeros(128, dtype=np.float32)
    edge_values[:13] = [0, -0.0, 2 ** -24, 2 ** -25, 3 * 2 ** -24, 1, 1 + 2 ** -11, 1 + 3 * 2 ** -11, 65504, 65519, -65504, -1, -(2 ** -24)]
    assert tokens_to_bytes(edge_values.reshape(1, 128)) == edge_bytes
    assert np.array_equal(bytes_to_tokens(edge_bytes, 1)[0], edge_values.astype("<f2").astype(np.float32))
    ok("R-734 float16_subnormal_tie_overflow_boundary")

    invalid = []
    query_body = bytearray(base64.b64decode(fixture["query"]))
    query_body[12] = 32
    invalid.append(("noncanonical", bytes(query_body)))
    meta, _ = decode_request(base64.b64decode(fixture["score"]))
    meta["querySha256"] = "0" * 64
    invalid.append(("query_hash", encode_request(meta, base64.b64decode(fixture["queryBytes"]) + base64.b64decode(fixture["documentABytes"]) + base64.b64decode(fixture["documentBBytes"]))))
    for name, body in invalid:
        try:
            decode_request(body)
        except ProtocolError:
            ok(f"R-732 reject_{name}")
        else:
            raise AssertionError(name)

    for name, value in (("nan", float("nan")), ("overflow", 1e20)):
        try:
            tokens_to_bytes(np.full((1, 128), value, dtype=np.float32))
        except ProtocolError:
            ok(f"R-733 reject_{name}_token")
        else:
            raise AssertionError(name)

    nonfinite_token = struct.pack("<H", 0x7c00) + b"\x00" * (TOKEN_BYTES - 2)
    score_meta, _ = decode_request(base64.b64decode(fixture["score"]))
    nonfinite_score_checks = [
        (
            "nonfinite_score_query",
            encode_request(
                {**score_meta, "queryTokenCount": 1, "querySha256": sha256(nonfinite_token)},
                nonfinite_token + base64.b64decode(fixture["documentABytes"]) + base64.b64decode(fixture["documentBBytes"]),
            ),
        ),
        (
            "nonfinite_score_document",
            encode_request(
                {**score_meta, "documents": [{"chunkId": score_meta["documents"][0]["chunkId"], "tokenCount": 1, "contentSha256": sha256(nonfinite_token)}]},
                base64.b64decode(fixture["queryBytes"]) + nonfinite_token,
            ),
        ),
    ]
    for index, (name, body) in enumerate(nonfinite_score_checks, start=0):
        try:
            decode_request(body)
        except ProtocolError:
            ok(f"R-{735 + index} reject_{name}")
        else:
            raise AssertionError(name)

    query_response_meta, _ = decode_response(base64.b64decode(fixture["queryResponse"]))
    encode_response_meta, _ = decode_response(base64.b64decode(fixture["encodeResponse"]))
    nonfinite_response_checks = [
        (
            "nonfinite_query_response",
            encode_response({**query_response_meta, "tokenCount": 1, "tokenSha256": sha256(nonfinite_token)}, nonfinite_token),
        ),
        (
            "nonfinite_encode_response",
            encode_response(
                {**encode_response_meta, "documents": [{"textIndex": 0, "tokenCount": 1, "tokenSha256": sha256(nonfinite_token)}]},
                nonfinite_token,
            ),
        ),
    ]
    for index, (name, body) in enumerate(nonfinite_response_checks, start=0):
        try:
            decode_response(body)
        except ProtocolError:
            ok(f"R-{737 + index} reject_{name}")
        else:
            raise AssertionError(name)

    print(json.dumps({"passed": len(checks), "total": len(checks), "checks": checks}, indent=2))


if __name__ == "__main__":
    main()
