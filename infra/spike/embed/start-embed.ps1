# Spike B 嵌入服务启动脚本（Windows 宿主机，Intel NPU）
# 用法：在 D:\Models\knowledge-hub 下执行 powershell -File infra\spike\embed\start-embed.ps1
$ErrorActionPreference = "Stop"
Set-Location "D:\Models\knowledge-hub"
$env:KH_EMBED_DEVICE = "NPU"
$env:KH_EMBED_MODEL = "D:\Models\knowledge-hub\models\Qwen3-Embedding-0.6B-ov-static"
$env:KH_EMBED_MAXLEN = "512"
& ".venv-embed\Scripts\python.exe" -m uvicorn infra.spike.embed.server:app --host 0.0.0.0 --port 8081