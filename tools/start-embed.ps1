# 在宿主机拉起 Knowledge Hub 嵌入服务：8081 CUDA（主路）/ 8082 NPU（备用）。
# 已健康则跳过，端口被占用但不健康时只告警不动进程。由 tools/start-api.sh 调用。
$ErrorActionPreference = "Stop"
$root = "D:\Projects\Homework\knowledge-hub"

function Test-Embed([int]$port) {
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

function Start-Embed([int]$port, [string]$venv, [string]$device, [string]$log) {
  if (Test-Embed $port) { Write-Output "embed :$port already healthy"; return }
  if (Test-Port $port) { Write-Output "embed :$port port busy but unhealthy, skipped"; return }
  $line = "set `"KH_EMBED_DEVICE=$device`" && cd /d $root && $venv -m uvicorn infra.spike.embed.server:app --host 0.0.0.0 --port $port >> $log 2>&1"
  Start-Process -FilePath "cmd.exe" -ArgumentList "/c", $line -WindowStyle Hidden
  Write-Output "embed :$port starting ($device, log $log)"
}

Start-Embed 8081 "$root\.venv-embed-cuda\Scripts\python.exe" "CUDA" "$root\apps\api\var\embed-cuda.log"
# 错开冷启动：8081 首次权重加载实测 66–135 s，两路同时初始化时出现过 8082 的 worker
# 停在 "Waiting for application startup" 后无声消失（2026-11-23）。这里只错开 45 s，
# 不阻塞到底——到点没健康也照起 8082，避免脚本在 start-api.sh 里挂死。
for ($i = 0; $i -lt 15; $i++) { if (Test-Embed 8081) { break }; Start-Sleep -Seconds 3 }
if (-not (Test-Embed 8081)) { Write-Output "embed :8081 45s 内未就绪（首启可能要到 135s），继续起 :8082" }
Start-Embed 8082 "$root\.venv-embed\Scripts\python.exe" "NPU" "$root\apps\api\var\embed-npu.log"