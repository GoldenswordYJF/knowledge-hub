# Spike B 环境探测：Intel NPU + 运行时（Windows 宿主机）
$ErrorActionPreference = 'SilentlyContinue'
$out = 'D:\Models\knowledge-hub\.npu.txt'
"== OS/CPU ==" | Out-File $out -Encoding utf8
(Get-CimInstance Win32_Processor).Name | Out-File $out -Append -Encoding utf8
(Get-CimInstance Win32_ComputerSystem).Model | Out-File $out -Append -Encoding utf8
"== NPU PnP devices ==" | Out-File $out -Append -Encoding utf8
Get-PnpDevice | Where-Object { $_.FriendlyName -match 'NPU|AI Boost|Neural|VPU|Meteor|Lunar|Arrow' } |
  Select-Object Status, Class, FriendlyName, InstanceId | Format-Table -AutoSize | Out-String | Out-File $out -Append -Encoding utf8
"== Intel graphics/NPU driver ==" | Out-File $out -Append -Encoding utf8
Get-CimInstance Win32_VideoController | Select-Object Name, DriverVersion | Format-Table -AutoSize | Out-String | Out-File $out -Append -Encoding utf8
"== python ==" | Out-File $out -Append -Encoding utf8
python --version 2>&1 | Out-File $out -Append -Encoding utf8
py --version 2>&1 | Out-File $out -Append -Encoding utf8
"== pip openvino ==" | Out-File $out -Append -Encoding utf8
python -m pip list 2>$null | Select-String -Pattern 'openvino|optimum|torch|transformers|onnx' | Out-File $out -Append -Encoding utf8
"== conda envs ==" | Out-File $out -Append -Encoding utf8
conda env list 2>&1 | Out-File $out -Append -Encoding utf8
"DONE" | Out-File $out -Append -Encoding utf8