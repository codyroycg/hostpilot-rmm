# name: Collect diagnostics bundle (zip)
# category: Troubleshooting
# description: Gathers system info, network config, processes, services, installed software, drivers, Group Policy results and the last 7 days of System/Application/Setup event logs into one zip in C:\ProgramData\HostPilot\Diagnostics and reports its path. Keeps the 5 newest bundles.
# timeout: 1200
# Settings: change here, or add script parameters with the same names
if (-not $Days) { $Days = 7 }
if (-not $IncludeSecurityLog) { $IncludeSecurityLog = 'no' }
$IncludeSecurityLog = "$IncludeSecurityLog" -match '^(1|y|yes|true|on)$'
$root = Join-Path $env:ProgramData 'HostPilot\Diagnostics'
$name = "$env:COMPUTERNAME-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
$dir = Join-Path $root $name
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$sw = [Diagnostics.Stopwatch]::StartNew()
function Save-Output($file, [scriptblock]$sb) {
  try { & $sb 2>&1 | Out-String -Width 300 | Out-File (Join-Path $dir $file) -Encoding utf8 } catch { "ERROR: $($_.Exception.Message)" | Out-File (Join-Path $dir $file) -Encoding utf8 }
  "  collected $file"
}
'Collecting...'
Save-Output 'systeminfo.txt' { systeminfo.exe }
Save-Output 'ipconfig.txt' { ipconfig.exe /all }
Save-Output 'routes.txt' { route.exe print }
Save-Output 'netstat.txt' { netstat.exe -ano }
Save-Output 'dns-cache.txt' { Get-DnsClientCache | Format-Table -AutoSize }
Save-Output 'firewall-profiles.txt' { Get-NetFirewallProfile | Format-List Name, Enabled, DefaultInboundAction, DefaultOutboundAction, LogFileName }
Save-Output 'processes.txt' { Get-CimInstance Win32_Process | Sort-Object Name | Format-Table ProcessId, ParentProcessId, Name, @{ n = 'MemMB'; e = { [math]::Round($_.WorkingSetSize / 1MB) } }, CommandLine -AutoSize -Wrap }
Save-Output 'services.txt' { Get-CimInstance Win32_Service | Sort-Object Name | Format-Table Name, State, StartMode, StartName, PathName -AutoSize -Wrap }
Save-Output 'software.txt' { Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | Sort-Object DisplayName | Format-Table DisplayName, DisplayVersion, Publisher, InstallDate -AutoSize }
Save-Output 'hotfixes.txt' { Get-HotFix | Sort-Object InstalledOn | Format-Table -AutoSize }
Save-Output 'drivers.txt' { pnputil.exe /enum-drivers }
Save-Output 'problem-devices.txt' { Get-CimInstance Win32_PnPEntity | Where-Object { $_.ConfigManagerErrorCode -ne 0 } | Format-Table Name, ConfigManagerErrorCode, PNPDeviceID -AutoSize -Wrap }
Save-Output 'disks.txt' { Get-PhysicalDisk | Format-Table -AutoSize; Get-Volume | Format-Table -AutoSize }
Save-Output 'scheduled-tasks.txt' { Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\Microsoft\*' } | Format-Table TaskPath, TaskName, State -AutoSize }
Save-Output 'startup.txt' { Get-CimInstance Win32_StartupCommand | Format-Table Name, Command, Location, User -AutoSize -Wrap }
Save-Output 'power.txt' { powercfg.exe /a; powercfg.exe /getactivescheme; powercfg.exe /lastwake }
Save-Output 'defender.txt' { Get-MpComputerStatus | Format-List }
Save-Output 'windows-update-log-tail.txt' { Get-Content "$env:SystemRoot\Logs\CBS\CBS.log" -Tail 500 }
$gp = Join-Path $dir 'gpresult.html'
& gpresult.exe /scope computer /h $gp /f 2>&1 | Out-Null
if (Test-Path $gp) { '  collected gpresult.html' }
$ms = [int64]$Days * 86400000
$logs = 'System', 'Application', 'Setup'
if ($IncludeSecurityLog) { $logs += 'Security' }
foreach ($l in $logs) {
  & wevtutil.exe epl $l (Join-Path $dir "$l.evtx") "/q:*[System[TimeCreated[timediff(@SystemTime) <= $ms]]]" /ow:true 2>&1 | Out-Null
  if (Test-Path (Join-Path $dir "$l.evtx")) { "  collected $l.evtx (last $Days days)" }
}
$dumps = @(Get-ChildItem "$env:SystemRoot\Minidump" -Filter *.dmp -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 5)
if ($dumps.Count -and ($dumps | Measure-Object Length -Sum).Sum -lt 50MB) {
  New-Item -ItemType Directory -Force -Path (Join-Path $dir 'Minidump') | Out-Null
  $dumps | Copy-Item -Destination (Join-Path $dir 'Minidump') -ErrorAction SilentlyContinue
  "  collected $($dumps.Count) crash dump(s)"
}
$zip = "$dir.zip"
try {
  Compress-Archive -Path (Join-Path $dir '*') -DestinationPath $zip -CompressionLevel Optimal -Force -ErrorAction Stop
} catch { "Could not create the zip: $($_.Exception.Message). The files are in $dir"; exit 1 }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem $root -Filter '*.zip' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 5 | Remove-Item -Force -ErrorAction SilentlyContinue
''
"Bundle created in $([math]::Round($sw.Elapsed.TotalSeconds)) s:"
"  $zip  ({0:N1} MB)" -f ((Get-Item $zip).Length / 1MB)
'Download it with the file browser in HostPilot, then delete it when done.'
