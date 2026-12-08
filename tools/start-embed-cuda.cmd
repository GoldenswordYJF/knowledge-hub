@echo off
rem 8081 CUDA 嵌入服务（可选 int8 权重量化）。由 start-embed.ps1 / 手工调用。
rem 用法：start-embed-cuda.cmd [int8]   int8=1 时启用 torchao int8 weight-only
cd /d D:\Models\knowledge-hub
set KH_EMBED_DEVICE=CUDA
if "%1"=="int8" set KH_EMBED_INT8=1
if not "%1"=="int8" set KH_EMBED_INT8=0
.venv-embed-cuda\Scripts\python.exe -m uvicorn infra.spike.embed.server:app --host 0.0.0.0 --port 8081 >> apps\api\var\embed-cuda.log 2>&1
