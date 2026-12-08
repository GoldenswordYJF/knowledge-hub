import argparse
import hashlib
import importlib
import json
import sys
import time
import types
from pathlib import Path

import numpy as np
import torch
from sentence_transformers import MultiVectorEncoder
import transformers.models.auto.auto_factory as auto_factory
import transformers.models.auto.configuration_auto as auto_config


IMPLEMENTATION_REPO = "jinaai/xlm-roberta-flash-implementation"
IMPLEMENTATION_REVISION = "bd55a5ec8e6c0fb1d6c26efb4b6a4a74ce8a88d3"


def load_local_implementation(model_path):
    package = types.ModuleType("sts_impl")
    package.__path__ = [str(model_path)]
    sys.modules["sts_impl"] = package
    def get_class(class_reference, pretrained_model_name_or_path, **kwargs):
        repo_id, _, class_reference = class_reference.partition("--")
        if repo_id != IMPLEMENTATION_REPO or Path(pretrained_model_name_or_path).resolve() != model_path:
            raise RuntimeError("unexpected dynamic model code source")
        if kwargs.get("code_revision") not in (None, IMPLEMENTATION_REVISION):
            raise RuntimeError("unexpected dynamic model code revision")
        module_name, class_name = class_reference.split(".")
        return getattr(importlib.import_module(f"sts_impl.{module_name}"), class_name)

    auto_config.get_class_from_dynamic_module = get_class
    auto_factory.get_class_from_dynamic_module = get_class


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def as_float16_bytes(tensor):
    array = tensor.detach().to(device="cpu", dtype=torch.float32).numpy()
    if not np.isfinite(array).all():
        raise RuntimeError("non-finite token embedding")
    return array.astype("<f2", copy=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="models/jina-colbert-v2")
    parser.add_argument("--output", default="var/sts-model-spike.json")
    args = parser.parse_args()
    model_path = Path(args.model).resolve()
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is required")
    load_local_implementation(model_path)
    torch.cuda.reset_peak_memory_stats()
    started = time.perf_counter()
    model = MultiVectorEncoder(
        str(model_path),
        trust_remote_code=True,
        local_files_only=True,
        revision="a9dc5cd7293d4c71dbbba04829923ba4d0e4f6ea",
        device="cuda",
        prompts={"query": "[QueryMarker] ", "document": "[DocumentMarker] "},
        similarity_fn_name="maxsim",
        model_kwargs={"torch_dtype": torch.bfloat16, "attn_implementation": "eager"},
    )
    load_seconds = time.perf_counter() - started
    model.eval()
    transformer = model[0]
    transformer.document_length = 512
    transformer.query_length = 32
    transformer.query_expansion = {"strategy": "fixed", "attend": True, "length": 32}
    mask = model[2]
    mask.skiplist_words = list(mask.skiplist_words or [])

    query = "Zynq7000 的 PS 以太网 MAC 怎么接入两颗 DP83867"
    documents = [
        "PS 以太网 MAC 接入板上两颗 DP83867，EMIO 暴露 GMII，25 MHz 用作 IDELAYCTRL 参考。",
        "RK3588 支持 LPDDR4、LPDDR4X 和 LPDDR5，GPU 为 Mali-G610 MP4。",
        "OG05C 是 2464 x 2064 全局快门传感器，支持 Nyxel 技术。",
    ]
    with torch.inference_mode():
        for _ in range(3):
            query_tensor = model.encode_query(query, normalize_embeddings=False, show_progress_bar=False)
            document_tensors = model.encode_document(documents, batch_size=8, normalize_embeddings=False, show_progress_bar=False)
        encode_started = time.perf_counter()
        for _ in range(10):
            query_tensor = model.encode_query(query, normalize_embeddings=False, show_progress_bar=False)
            document_tensors = model.encode_document(documents, batch_size=8, normalize_embeddings=False, show_progress_bar=False)
        torch.cuda.synchronize()
        encode_ms = (time.perf_counter() - encode_started) * 1000 / 10
        native_scores = model.similarity(query_tensor, document_tensors).cpu()

    query_encoded_fp32 = query_tensor.float().cpu().numpy()
    docs_encoded_fp32 = [item.float().cpu().numpy() for item in document_tensors]
    encoded_reference = np.array([
        np.max(document @ query_encoded_fp32.T, axis=1).sum() for document in docs_encoded_fp32
    ])
    query_fp16 = as_float16_bytes(query_tensor).astype(np.float32)
    docs_fp16 = [as_float16_bytes(item).astype(np.float32) for item in document_tensors]
    reference = np.array([np.max(document @ query_fp16.T, axis=1).sum() for document in docs_fp16])
    native = native_scores.numpy().astype(np.float64)
    fp16_scores = reference.astype(np.float32).astype(np.float64)
    with torch.inference_mode():
        long_query = model.encode_query("DP83867 " * 100, normalize_embeddings=False, show_progress_bar=False)
        long_document = model.encode_document(["DP83867 " * 2000], batch_size=1, normalize_embeddings=False, show_progress_bar=False)[0]
        docs50 = [f"DP83867 token {i} " * 10 for i in range(50)]
        docs50_tensors = model.encode_document(docs50, batch_size=8, normalize_embeddings=False, show_progress_bar=False)
    docs50_fp32 = [item.float().cpu().numpy() for item in docs50_tensors]
    cpu_maxsim_50 = np.array([np.max(document @ query_encoded_fp32.T, axis=1).sum() for document in docs50_fp32])
    query_ids = np.asarray(model.tokenizer(f"[QueryMarker] {query}", add_special_tokens=False).input_ids[0])
    document_ids = np.asarray(model.tokenizer(f"[DocumentMarker] {documents[0]}", add_special_tokens=False).input_ids[0])
    query_marker_id = model.tokenizer.convert_tokens_to_ids("[QueryMarker]")
    document_marker_id = model.tokenizer.convert_tokens_to_ids("[DocumentMarker]")
    query_marker_count = int((query_ids == query_marker_id).sum())
    document_marker_count = int((document_ids == document_marker_id).sum())
    rng = np.random.default_rng(1234)
    worst_query = rng.standard_normal((32, 128)).astype(np.float32)
    worst_docs = [rng.standard_normal((512, 128)).astype(np.float32) for _ in range(500)]
    maxsim_started = time.perf_counter()
    worst_scores = np.array([np.max(document @ worst_query.T, axis=1).sum() for document in worst_docs])
    maxsim_500_ms = (time.perf_counter() - maxsim_started) * 1000

    payload = {
        "model": "jinaai/jina-colbert-v2",
        "revision": "a9dc5cd7293d4c71dbbba04829923ba4d0e4f6ea",
        "implementationRevision": IMPLEMENTATION_REVISION,
        "implementationSha256": {
            path.name: file_sha256(path)
            for path in sorted(model_path.glob("*.py"))
        },
        "weightsSha256": file_sha256(model_path / "model.safetensors"),
        "tokenizerSha256": file_sha256(model_path / "tokenizer.json"),
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "gpu": torch.cuda.get_device_name(0),
        "loadSeconds": load_seconds,
        "allocatedMiB": torch.cuda.memory_allocated() / 1024 / 1024,
        "reservedMiB": torch.cuda.memory_reserved() / 1024 / 1024,
        "peakAllocatedMiB": torch.cuda.max_memory_allocated() / 1024 / 1024,
        "queryShape": list(query_tensor.shape),
        "documentShapes": [list(item.shape) for item in document_tensors],
        "longQueryShape": list(long_query.shape),
        "longDocumentShape": list(long_document.shape),
        "encodeQueryPlus3DocumentsMs": encode_ms,
        "nativeScores": native.tolist(),
        "encodedFloat32ReferenceScores": encoded_reference.tolist(),
        "float16ReferenceScores": fp16_scores.tolist(),
        "maxAbsFloat16ScoreError": float(np.max(np.abs(encoded_reference - fp16_scores))),
        "maxAbsNativeBF16ScoreError": float(np.max(np.abs(native - encoded_reference))),
        "cpuMaxSim50": cpu_maxsim_50.tolist(),
        "maxsim500DocsFloat32Ms": maxsim_500_ms,
        "maxsim500DocsFloat32Max": float(np.max(np.abs(worst_scores))),
        "queryMarkerId": model.tokenizer.convert_tokens_to_ids("[QueryMarker]"),
        "documentMarkerId": model.tokenizer.convert_tokens_to_ids("[DocumentMarker]"),
        "queryMarkerCount": query_marker_count,
        "documentMarkerCount": document_marker_count,
        "skiplistWords": mask.skiplist_words,
        "backboneClass": type(transformer.auto_model).__name__,
    }
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    if query_tensor.shape != (32, 128) or long_query.shape != (32, 128) or long_document.shape[0] > 512:
        raise RuntimeError("token limit contract failed")
    if payload["maxAbsFloat16ScoreError"] > 0.01:
        raise RuntimeError("float16 score drift exceeded 0.01")
    if payload["queryMarkerCount"] != 1 or payload["documentMarkerCount"] != 1:
        raise RuntimeError("marker token count contract failed")
    if payload["maxsim500DocsFloat32Ms"] > 1000:
        raise RuntimeError("float32 maxsim for 500 docs exceeded 1000ms")


if __name__ == "__main__":
    main()
