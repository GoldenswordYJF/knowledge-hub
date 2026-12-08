# 用 Windows 中文音色合成"文本即真值"的语音样本（M-1 精确 CER 用，与 OCR 用渲染文字当 GT 同构）。
# 产出：samples/<id>.wav（16 kHz 单声道 16 bit）+ samples/<id>.txt（该条精确转写，score.py 认这个文件算 CER）。
# 长录音另见 make-long.py（把多条拼成 3 分钟级、中间塞静音）。
# 运行（Windows）：
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Models\knowledge-hub\tools\asr-eval\make-tts-cn.ps1
param([string]$Root = 'D:\Models\knowledge-hub\tools\asr-eval')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$cfg = Get-Content -Raw -Encoding UTF8 (Join-Path $Root 'tts-texts.json') | ConvertFrom-Json
$bps = [int]$cfg.sample_rate * 2
New-Item -ItemType Directory -Force -Path (Join-Path $Root 'samples') | Out-Null

foreach ($it in $cfg.items) {
  $wav = Join-Path $Root "samples\$($it.id).wav"
  if (Test-Path $wav) { Write-Host "SKIP $wav"; continue }
  $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(
    [int]$cfg.sample_rate,
    [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
    [System.Speech.AudioFormat.AudioChannel]::Mono)
  $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $s.SelectVoice($cfg.voice)
  $s.Rate = [int]$it.rate
  $s.SetOutputToWaveFile($wav, $fmt)
  $s.Speak($it.text)
  $s.Dispose()
  # 无 BOM 的 UTF-8：Windows PowerShell 5.1 的 -Encoding UTF8 会带 BOM，score.py 按 utf-8 读会多出不可见字符
  [IO.File]::WriteAllText(($wav -replace '\.wav$', '.txt'), $it.text, (New-Object Text.UTF8Encoding($false)))
  Write-Host ("OK   {0}  {1:N1}s  {2} 字" -f $it.id, ((Get-Item $wav).Length / $bps), $it.text.Length)
}
Write-Host 'TTS_DONE'
