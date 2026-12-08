# 停止 Knowledge Hub 在 Windows 宿主的进程：静态入口 5173 + 模型侧车 8081-8084。
# 只按命令行特征精确匹配，不按端口盲杀；8080 对话模型由 Starter.exe 管理，这里只报告。
$ErrorActionPreference = 'SilentlyContinue'

$patterns = @(
  @{ Label = 'serve-web (5173)';  Match = 'serve-web\.mjs' },
  @{ Label = 'embed (8081/8082)'; Match = 'infra\.spike\.embed\.server' },
  @{ Label = 'sts (8083)';        Match = 'infra[\\/]spike[\\/]sts[\\/]server\.py' },
  @{ Label = 'rerank (8084)';     Match = 'infra[\\/]spike[\\/]rerank[\\/]server\.py' }
)

$stopped = 0
foreach ($p in $patterns) {
  $procs = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $p.Match }
  foreach ($proc in $procs) {
    try {
      Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
      Write-Output ("  stopped {0}: pid {1}" -f $p.Label, $proc.ProcessId)
      $stopped++
    } catch {
      Write-Output ("  failed {0}: pid {1}: {2}" -f $p.Label, $proc.ProcessId, $_.Exception.Message)
    }
  }
}
if ($stopped -eq 0) { Write-Output '  no KH windows-side process found' }

if (Get-NetTCPConnection -State Listen -LocalPort 8080 -ErrorAction SilentlyContinue) {
  Write-Output '  note: 8080 (chat) still listening - managed by Starter.exe, stop it there'
}
