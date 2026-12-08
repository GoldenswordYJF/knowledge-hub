# 在 Windows 宿主拉起 Knowledge Hub 静态入口 serve-web(:5173)，反代到 WSL 里的 API（:4000）。
# 已健康则跳过；端口被占用但不健康（常见：WSL 重启后 IP 变了，旧进程反代到失效地址）时
# 只重启 serve-web.mjs 进程本身，再等端口释放，不碰其他进程。由 tools/start-all.sh 调用。
param([string]$WslIp = "127.0.0.1")
$ErrorActionPreference = "Stop"
$root = "D:\Projects\Homework\knowledge-hub"

function Test-Web {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:5173/health" -TimeoutSec 2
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

if (Test-Web) { Write-Output "web :5173 already healthy"; exit 0 }

# 端口被旧 serve-web 占用但不健康：按命令行精确匹配重启
$stale = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'serve-web\.mjs' }
foreach ($p in $stale) {
  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; Write-Output ("web :5173 stopping stale pid {0}" -f $p.ProcessId) } catch {}
}
for ($i = 0; $i -lt 10; $i++) { if (-not (Test-Port 5173)) { break }; Start-Sleep -Milliseconds 300 }
if (Test-Port 5173) { Write-Output "web :5173 port busy by unknown process, skipped"; exit 0 }

$api = "http://${WslIp}:4000"
$out = "$root\apps\api\var\web-5173.out.log"
$err = "$root\apps\api\var\web-5173.err.log"
# 经 cmd 启动（UseShellExecute=true，新控制台），不能用 Start-Process -RedirectStandardOutput：
# 后者会继承调用方（wsl.exe 会话）的 stdout 管道句柄，start-all.sh 的「powershell | sed」因此等不到
# EOF，脚本永不退出，面板 900 s 超时后强杀并报 rc=-1（2026-12-08 实测复现，见开发记录）。
$line = 'cd /d ' + $root + ' && node tools/serve-web.mjs 5173 ' + $api + ' >> ' + $out + ' 2>> ' + $err
Start-Process -FilePath "cmd.exe" -ArgumentList "/c", $line -WindowStyle Hidden
Write-Output "web :5173 starting (api=$api, logs apps/api/var/web-5173.*.log)"
