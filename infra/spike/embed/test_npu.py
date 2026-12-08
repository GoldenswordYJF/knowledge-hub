import time, sys
import torch
import torch.nn.functional as F
from optimum.intel import OVModelForFeatureExtraction
from transformers import AutoTokenizer

MODEL = sys.argv[2] if len(sys.argv) > 2 else r"D:\Projects\Homework\knowledge-hub\models\Qwen3-Embedding-0.6B-ov-static"
device = sys.argv[1] if len(sys.argv) > 1 else "NPU"

t0 = time.time()
tok = AutoTokenizer.from_pretrained(MODEL, padding_side="left")
model = OVModelForFeatureExtraction.from_pretrained(
    MODEL, device=device, dynamic_shapes=False,
    ov_config={"NPU_COMPILER_TYPE": "PLUGIN"} if device.upper() == "NPU" else None,
)
print(f"[{device}] load+compile: {time.time()-t0:.2f}s", flush=True)

texts = ["知识库协作系统的混合检索与权限过滤"]
enc = tok(texts, padding="max_length", truncation=True, max_length=512, return_tensors="pt")
t1 = time.time()
with torch.no_grad():
    out = model(**enc)
dt = time.time() - t1
hs = out.last_hidden_state
mask = enc["attention_mask"]
seq_len = mask.sum(dim=1) - 1
emb = hs[torch.arange(hs.size(0)), seq_len]
emb = F.normalize(emb, p=2, dim=1)
print(f"[{device}] infer 1 text: {dt*1000:.1f}ms  shape={tuple(emb.shape)}", flush=True)
print("norm:", emb.norm(dim=1).tolist(), flush=True)
print("first8:", emb[0, :8].tolist(), flush=True)