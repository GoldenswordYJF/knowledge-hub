"""ColBERT 模型加载（固定 revision 的本地 XLM Flash 实现）。

server.py 与探针共用；离线加载，device 固定 cuda。
"""
import importlib
import sys
import types
from pathlib import Path

import torch
from sentence_transformers import MultiVectorEncoder
import transformers.models.auto.auto_factory as auto_factory
import transformers.models.auto.configuration_auto as auto_config

IMPLEMENTATION_REPO = "jinaai/xlm-roberta-flash-implementation"
IMPLEMENTATION_REVISION = "bd55a5ec8e6c0fb1d6c26efb4b6a4a74ce8a88d3"
MODEL_REVISION = "a9dc5cd7293d4c71dbbba04829923ba4d0e4f6ea"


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


def load_model(model_path):
    """加载并配置 ColBERT encoder：512 文档 / 32 query / MaxSim。"""
    model_path = Path(model_path).resolve()
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is required")
    load_local_implementation(model_path)
    model = MultiVectorEncoder(
        str(model_path),
        trust_remote_code=True,
        local_files_only=True,
        revision=MODEL_REVISION,
        device="cuda",
        prompts={"query": "[QueryMarker] ", "document": "[DocumentMarker] "},
        similarity_fn_name="maxsim",
        model_kwargs={"torch_dtype": torch.bfloat16, "attn_implementation": "eager"},
    )
    model.eval()
    transformer = model[0]
    transformer.document_length = 512
    transformer.query_length = 32
    transformer.query_expansion = {"strategy": "fixed", "attend": True, "length": 32}
    mask = model[2]
    mask.skiplist_words = list(mask.skiplist_words or [])
    return model
