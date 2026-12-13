# 在宿主机拉起 Knowledge Hub 检索侧车：8083 STS/ColBERT / 8084 Cross-Encoder 重排。
# 已健康则跳过，端口被占用但不健康时只告警不动进程（同 start-embed.ps1）。由 tools/start-api.sh 调用。
$ErrorActionPreference = "Stop"
$root = "D:\Projects\Homework\knowledge-hub"
$py = "$root\.venv-embed-cuda\Scripts\python.exe"

function Test-Health([int]$port) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2
    return $r.StatusCode -eq 200
  } catch { return $false }
}

function Test-Port([int]$port) {
  try {
    $c = New-Object Net.Sockets.TcpClient
    $c.Connect("127.0.0.1", $port)
    $c.Close()
    return $true
  } catch { return $false }
}

function Start-Sidecar([int]$port, [string]$script, [string]$log, [string]$envline = "") {
  if (Test-Health $port) { Write-Output "sidecar :$port already healthy"; return }
  if (Test-Port $port) { Write-Output "sidecar :$port port busy but unhealthy, skipped"; return }
  # PYTORCH_CUDA_ALLOC_CONF=expandable_segments must be set before torch import.
  $line = 'set "PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True" && ' + $envline + 'cd /d ' + $root + ' && "' + $py + '" ' + $script + ' >> ' + $log + ' 2>&1'
  Start-Process -FilePath "cmd.exe" -ArgumentList "/c", $line -WindowStyle Hidden
  Write-Output "sidecar :$port starting (log $log)"
}

Start-Sidecar 8083 "infra\spike\sts\server.py" "$root\apps\api\var\sts-cuda.log"
# 重排 fp16：显存 2473→1419 MiB，S0/困难集 MRR 与 fp32 一致，门禁 11/11（开发记录 E-77）。
Start-Sidecar 8084 "infra\spike\rerank\server.py" "$root\apps\api\var\rerank-cuda.log" 'set "KH_RERANK_DTYPE=float16" && '