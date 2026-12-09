# name: Power and energy report
# category: Hardware
# description: Active power plan, available sleep states, what is keeping the PC awake, what woke it last, and a 60-second powercfg energy analysis; the full HTML energy and battery reports are saved in C:\ProgramData\HostPilot\Reports
# timeout: 300
# Settings: change here, or add a script parameter with the same name
if (-not $Seconds) { $Seconds = 60 }
$dir = Join-Path $env:ProgramData 'HostPilot\Reports'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
function Show-Lines($lines) { $lines | Where-Object { $_ -match '\S' } | ForEach-Object { '  ' + $_.TrimEnd() } }
'=== Active power plan ==='
Show-Lines (powercfg /getactivescheme)
''
'=== Sleep states ==='
Show-Lines (powercfg /a)
''
'=== What is keeping the computer awake now ==='
Show-Lines (powercfg /requests)
''
'=== Last wake source ==='
Show-Lines (powercfg /lastwake)
''
'=== Devices allowed to wake the computer ==='
Show-Lines (powercfg /devicequery wake_armed)
''
"=== Energy analysis ($Seconds seconds) ==="
$energy = Join-Path $dir "energy-report-$stamp.html"
Show-Lines (powercfg /energy /output $energy /duration ([int]$Seconds))
if (Test-Path $energy) { "  Full report: $energy" }
if (Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue) {
  $bat = Join-Path $dir "battery-report-$stamp.html"
  powercfg /batteryreport /output $bat | Out-Null
  if (Test-Path $bat) { "  Battery report: $bat" }
}
Get-ChildItem $dir -Filter '*-report-*.html' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 10 | Remove-Item -Force -ErrorAction SilentlyContinue
exit 0
