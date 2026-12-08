import sys
import openvino as ov

SRC = r"D:\Projects\Homework\knowledge-hub\models\Qwen3-Embedding-0.6B-ov\openvino_model.xml"
DST = r"D:\Projects\Homework\knowledge-hub\models\Qwen3-Embedding-0.6B-ov-static\openvino_model.xml"
BATCH = int(sys.argv[1]) if len(sys.argv) > 1 else 1
SEQ = int(sys.argv[2]) if len(sys.argv) > 2 else 512

core = ov.Core()
model = core.read_model(SRC)
model.reshape({"input_ids": [BATCH, SEQ], "attention_mask": [BATCH, SEQ]})
ov.save_model(model, DST, compress_to_fp16=True)
print(f"saved static [{BATCH},{SEQ}] -> {DST}")
for i in model.inputs:
    print(" ", i.get_any_name(), i.get_partial_shape())