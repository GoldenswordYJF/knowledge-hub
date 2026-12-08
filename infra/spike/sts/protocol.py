import hashlib
import json
import math
import re
import struct
import uuid

MAGIC = b"KHSTS001"
RESPONSE_MAGIC = b"KHRES001"
MAX_BODY = 64 * 1024 * 1024
MAX_HEADER = 1024 * 1024
DIM = 128
QUERY_TOKENS = 32
DOCUMENT_TOKENS = 512
TOKEN_BYTES = DIM * 2
ALGORITHM = "maxsim-v1"
PRECISION = "float16-le"
IDENTITY_RE = re.compile(r"^[0-9a-f]{64}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class ProtocolError(ValueError):
    pass


def canonical_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def identity_of(meta):
    value = {
        "algorithm": meta["algorithm"],
        "dim": meta["dim"],
        "model": meta["model"],
        "precision": meta["precision"],
        "providerId": meta["providerId"],
        "revision": meta["revision"],
        "tokenizerHash": meta["tokenizerHash"],
    }
    return sha256(canonical_json(value))


def _integer(value, name, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ProtocolError(f"invalid {name}")
    return value


def _string(value, name, max_length=256):
    if not isinstance(value, str) or not value or len(value) > max_length:
        raise ProtocolError(f"invalid {name}")
    return value


def _hash(value, name):
    if not isinstance(value, str) or not SHA256_RE.fullmatch(value):
        raise ProtocolError(f"invalid {name}")
    return value


def _uuid(value, name):
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError, TypeError):
        raise ProtocolError(f"invalid {name}") from None
    if str(parsed) != value:
        raise ProtocolError(f"invalid {name}")
    return value


def _validate_token_bytes(data, token_count):
    import numpy as np

    if not 1 <= token_count <= DOCUMENT_TOKENS or len(data) != token_count * TOKEN_BYTES:
        raise ProtocolError("invalid stored tokens")
    array = np.frombuffer(data, dtype="<f2")
    if not np.isfinite(array).all():
        raise ProtocolError("non-finite stored tokens")


def validate_meta(meta):
    if not isinstance(meta, dict):
        raise ProtocolError("metadata must be an object")
    kind = meta.get("kind")
    if kind not in ("query", "encode", "score"):
        raise ProtocolError("invalid kind")
    common = {"v", "kind", "requestId", "providerId", "model", "revision", "dim", "precision", "tokenizerHash", "algorithm", "identity"}
    required = common | (
        {"queryMaxTokens"}
        if kind == "query"
        else {"maxDocuments", "maxDocumentTokens"}
        if kind == "encode"
        else {"queryTokenCount", "querySha256", "documents"}
    )
    if set(meta) != required:
        raise ProtocolError("metadata fields mismatch")
    if meta["v"] != 1 or type(meta["v"]) is not int:
        raise ProtocolError("unsupported version")
    _string(meta["requestId"], "requestId", 128)
    _uuid(meta["providerId"], "providerId")
    _string(meta["model"], "model", 200)
    _string(meta["revision"], "revision", 128)
    if meta["dim"] != DIM or type(meta["dim"]) is not int:
        raise ProtocolError("unsupported dimension")
    if meta["precision"] != PRECISION or meta["algorithm"] != ALGORITHM:
        raise ProtocolError("unsupported precision or algorithm")
    _hash(meta["tokenizerHash"], "tokenizerHash")
    if meta["identity"] != identity_of(meta):
        raise ProtocolError("identity mismatch")
    if kind == "query":
        if meta["queryMaxTokens"] != QUERY_TOKENS or type(meta["queryMaxTokens"]) is not int:
            raise ProtocolError("unsupported query token limit")
    elif kind == "encode":
        _integer(meta["maxDocuments"], "maxDocuments", 1, 128)
        if meta["maxDocumentTokens"] != DOCUMENT_TOKENS or type(meta["maxDocumentTokens"]) is not int:
            raise ProtocolError("unsupported document token limit")
    else:
        count = _integer(meta["queryTokenCount"], "queryTokenCount", 1, QUERY_TOKENS)
        _hash(meta["querySha256"], "querySha256")
        docs = meta["documents"]
        if not isinstance(docs, list) or not 1 <= len(docs) <= 500:
            raise ProtocolError("invalid documents")
        previous = ""
        for doc in docs:
            if not isinstance(doc, dict) or set(doc) != {"chunkId", "tokenCount", "contentSha256"}:
                raise ProtocolError("invalid document metadata")
            chunk_id = _uuid(doc["chunkId"], "chunkId")
            if chunk_id <= previous:
                raise ProtocolError("documents must be unique and sorted")
            previous = chunk_id
            _integer(doc["tokenCount"], "tokenCount", 1, DOCUMENT_TOKENS)
            _hash(doc["contentSha256"], "contentSha256")
        if count * TOKEN_BYTES + sum(d["tokenCount"] * TOKEN_BYTES for d in docs) > MAX_BODY:
            raise ProtocolError("token payload too large")
    return meta


def decode_request(body):
    if not isinstance(body, bytes) or len(body) > MAX_BODY:
        raise ProtocolError("invalid body size")
    if len(body) < 12 or body[:8] != MAGIC:
        raise ProtocolError("invalid magic")
    header_len = struct.unpack_from("<I", body, 8)[0]
    if not 2 <= header_len <= MAX_HEADER or 12 + header_len > len(body):
        raise ProtocolError("invalid header length")
    try:
        raw_header = body[12 : 12 + header_len]
        meta = json.loads(raw_header.decode("utf-8"))
        if raw_header != canonical_json(meta):
            raise ProtocolError("metadata JSON is not canonical")
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
        raise ProtocolError("invalid metadata JSON") from None
    validate_meta(meta)
    payload = body[12 + header_len :]
    kind = meta["kind"]
    if kind == "query":
        if not 1 <= len(payload) <= 16 * 1024:
            raise ProtocolError("invalid query payload")
        payload.decode("utf-8")
    elif kind == "encode":
        if len(payload) < 4 or len(payload) > 8 * 1024 * 1024:
            raise ProtocolError("invalid encode payload")
        count = struct.unpack_from("<I", payload, 0)[0]
        if not 1 <= count <= meta["maxDocuments"]:
            raise ProtocolError("invalid text count")
        offset = 4
        texts = []
        for _ in range(count):
            if offset + 4 > len(payload):
                raise ProtocolError("truncated text length")
            size = struct.unpack_from("<I", payload, offset)[0]
            offset += 4
            if not 1 <= size <= 256 * 1024 or offset + size > len(payload):
                raise ProtocolError("invalid text length")
            texts.append(payload[offset : offset + size].decode("utf-8"))
            offset += size
        if offset != len(payload):
            raise ProtocolError("trailing encode bytes")
        payload = texts
    else:
        expected = meta["queryTokenCount"] * TOKEN_BYTES + sum(d["tokenCount"] * TOKEN_BYTES for d in meta["documents"])
        if len(payload) != expected:
            raise ProtocolError("token payload length mismatch")
        query_bytes = payload[: meta["queryTokenCount"] * TOKEN_BYTES]
        if sha256(query_bytes) != meta["querySha256"]:
            raise ProtocolError("query token hash mismatch")
        _validate_token_bytes(query_bytes, meta["queryTokenCount"])
        offset = meta["queryTokenCount"] * TOKEN_BYTES
        for doc in meta["documents"]:
            end = offset + doc["tokenCount"] * TOKEN_BYTES
            if sha256(payload[offset:end]) != doc["contentSha256"]:
                raise ProtocolError("document token hash mismatch")
            _validate_token_bytes(payload[offset:end], doc["tokenCount"])
            offset = end
    return meta, payload


def encode_request(meta, payload):
    validate_meta(meta)
    header = canonical_json(meta)
    if len(header) > MAX_HEADER:
        raise ProtocolError("header too large")
    if isinstance(payload, str):
        payload = payload.encode("utf-8")
    body = MAGIC + struct.pack("<I", len(header)) + header + payload
    if len(body) > MAX_BODY:
        raise ProtocolError("body too large")
    return body


def encode_texts_request(meta, texts):
    payload = bytearray(struct.pack("<I", len(texts)))
    for text in texts:
        raw = text.encode("utf-8")
        payload.extend(struct.pack("<I", len(raw)))
        payload.extend(raw)
    return encode_request(meta, bytes(payload))


def validate_response_meta(meta):
    if not isinstance(meta, dict) or meta.get("v") != 1 or type(meta["v"]) is not int:
        raise ProtocolError("invalid response metadata")
    kind = meta.get("kind")
    if kind == "error":
        if set(meta) != {"v", "kind", "requestId", "error"}:
            raise ProtocolError("response fields mismatch")
        _string(meta["requestId"], "requestId", 128)
        error = meta["error"]
        if not isinstance(error, dict) or set(error) != {"code", "message"}:
            raise ProtocolError("invalid error metadata")
        if error["code"] not in ("INVALID_REQUEST", "IDENTITY_MISMATCH", "TOKEN_ERROR", "INTERNAL_ERROR"):
            raise ProtocolError("invalid error code")
        _string(error["message"], "error message", 512)
        return meta
    if kind == "query":
        required = {"v", "kind", "requestId", "identity", "tokenCount", "tokenSha256"}
    elif kind == "encode":
        required = {"v", "kind", "requestId", "identity", "documents"}
    elif kind == "score":
        required = {"v", "kind", "requestId", "identity", "scores"}
    else:
        raise ProtocolError("invalid response kind")
    if set(meta) != required:
        raise ProtocolError("response fields mismatch")
    _string(meta["requestId"], "requestId", 128)
    _hash(meta["identity"], "identity")
    if kind == "query":
        count = _integer(meta["tokenCount"], "tokenCount", 1, QUERY_TOKENS)
        _hash(meta["tokenSha256"], "tokenSha256")
    elif kind == "encode":
        documents = meta["documents"]
        if not isinstance(documents, list) or not 1 <= len(documents) <= 128:
            raise ProtocolError("invalid encoded documents")
        for index, document in enumerate(documents):
            if not isinstance(document, dict) or set(document) != {"textIndex", "tokenCount", "tokenSha256"}:
                raise ProtocolError("invalid encoded document metadata")
            if _integer(document["textIndex"], "textIndex", 0, 127) != index:
                raise ProtocolError("encoded document order mismatch")
            _integer(document["tokenCount"], "tokenCount", 1, DOCUMENT_TOKENS)
            _hash(document["tokenSha256"], "tokenSha256")
    else:
        scores = meta["scores"]
        if not isinstance(scores, list) or not 1 <= len(scores) <= 500:
            raise ProtocolError("invalid scores")
        previous = ""
        for score in scores:
            if not isinstance(score, dict) or set(score) != {"chunkId"}:
                raise ProtocolError("invalid score metadata")
            chunk_id = _uuid(score["chunkId"], "chunkId")
            if chunk_id <= previous:
                raise ProtocolError("scores must be unique and sorted")
            previous = chunk_id
    return meta


def _response_payload_size(meta):
    if meta["kind"] == "query":
        return meta["tokenCount"] * TOKEN_BYTES
    if meta["kind"] == "encode":
        return sum(document["tokenCount"] * TOKEN_BYTES for document in meta["documents"])
    if meta["kind"] == "score":
        return len(meta["scores"]) * 4
    return 0


def encode_response(meta, payload=b""):
    validate_response_meta(meta)
    if len(payload) != _response_payload_size(meta):
        raise ProtocolError("response payload length mismatch")
    header = canonical_json(meta)
    if len(header) > MAX_HEADER:
        raise ProtocolError("response header too large")
    body = RESPONSE_MAGIC + struct.pack("<I", len(header)) + header + payload
    if len(body) > MAX_BODY:
        raise ProtocolError("response body too large")
    return body


def decode_response(body):
    if not isinstance(body, bytes) or len(body) < 12 or len(body) > MAX_BODY or body[:8] != RESPONSE_MAGIC:
        raise ProtocolError("invalid response frame")
    header_len = struct.unpack_from("<I", body, 8)[0]
    if not 2 <= header_len <= MAX_HEADER or 12 + header_len > len(body):
        raise ProtocolError("invalid response header length")
    try:
        raw_header = body[12 : 12 + header_len]
        meta = json.loads(raw_header.decode("utf-8"))
        if raw_header != canonical_json(meta):
            raise ProtocolError("response JSON is not canonical")
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
        raise ProtocolError("invalid response JSON") from None
    validate_response_meta(meta)
    payload = body[12 + header_len :]
    expected = _response_payload_size(meta)
    if len(payload) != expected:
        raise ProtocolError("response payload length mismatch")
    if meta["kind"] == "query":
        if sha256(payload) != meta["tokenSha256"]:
            raise ProtocolError("response token hash mismatch")
        _validate_token_bytes(payload, meta["tokenCount"])
    elif meta["kind"] == "encode":
        offset = 0
        for document in meta["documents"]:
            end = offset + document["tokenCount"] * TOKEN_BYTES
            if sha256(payload[offset:end]) != document["tokenSha256"]:
                raise ProtocolError("encoded token hash mismatch")
            _validate_token_bytes(payload[offset:end], document["tokenCount"])
            offset = end
    elif meta["kind"] == "score":
        if any(not math.isfinite(value) for value in struct.unpack(f"<{len(meta['scores'])}f", payload)):
            raise ProtocolError("non-finite score")
    return meta, payload


def tokens_to_bytes(tokens):
    import numpy as np

    array = np.asarray(tokens, dtype=np.float32)
    if array.ndim != 2 or array.shape[1] != DIM or not 1 <= array.shape[0] <= DOCUMENT_TOKENS:
        raise ProtocolError("invalid token shape")
    if not np.isfinite(array).all():
        raise ProtocolError("non-finite token")
    with np.errstate(over="ignore"):
        converted = array.astype("<f2", copy=False)
    if not np.isfinite(converted).all():
        raise ProtocolError("non-finite float16 token")
    return converted.tobytes(order="C")


def bytes_to_tokens(data, token_count):
    import numpy as np

    if not 1 <= token_count <= DOCUMENT_TOKENS or len(data) != token_count * TOKEN_BYTES:
        raise ProtocolError("invalid stored tokens")
    array = np.frombuffer(data, dtype="<f2").astype(np.float32)
    if not np.isfinite(array).all():
        raise ProtocolError("non-finite stored token")
    return array.reshape(token_count, DIM)


def maxsim(query, documents):
    import numpy as np

    query_array = np.asarray(query, dtype=np.float32)
    if query_array.ndim != 2 or query_array.shape[1] != DIM or not 1 <= query_array.shape[0] <= QUERY_TOKENS:
        raise ProtocolError("invalid MaxSim query")
    if isinstance(documents, np.ndarray) and documents.ndim == 3:
        document_arrays = [documents[index] for index in range(documents.shape[0])]
    else:
        if not isinstance(documents, (list, tuple)) or not 1 <= len(documents) <= 500:
            raise ProtocolError("invalid MaxSim documents")
        document_arrays = list(documents)
    scores = []
    for document in document_arrays:
        document_array = np.asarray(document, dtype=np.float32)
        if document_array.ndim != 2 or document_array.shape[1] != DIM or not 1 <= document_array.shape[0] <= DOCUMENT_TOKENS:
            raise ProtocolError("invalid MaxSim document")
        if not np.isfinite(document_array).all():
            raise ProtocolError("non-finite MaxSim input")
        scores.append(np.max(document_array @ query_array.T, axis=0).sum())
    if not np.isfinite(query_array).all():
        raise ProtocolError("non-finite MaxSim input")
    return np.asarray(scores, dtype="<f4")
