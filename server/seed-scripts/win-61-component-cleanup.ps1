# name: Component store cleanup (WinSxS)
# category: Maintenance
# description: Analyses the Windows component store (WinSxS) and says whether cleanup is recommended. Only analyses unless Apply is set to yes, which runs DISM StartComponentCleanup to remove superseded update files (ResetBase=yes also makes installed updates permanent).
# timeout: 3600
# Settings: change here, or add script parameters with the same names
if (-not $Apply) { $Apply = 'no' }
if (-not $ResetBase) { $ResetBase = 'no' }
$Apply = "$Apply" -match '^(1|y|yes|true|on)$'
$ResetBase = "$ResetBase" -match '^(1|y|yes|true|on)$'
$dism = "$env:SystemRoot\System32\Dism.exe"
$free1 = (Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'").FreeSpace
'=== Analysing the component store (this can take several minutes) ==='
(& $dism /English /Online /Cleanup-Image /AnalyzeComponentStore) | Where-Object { $_ -match '\S' -and $_ -notmatch '^\[=*' } | ForEach-Object { $_.Trim() }
if ($LASTEXITCODE -ne 0) { "DISM analysis failed with exit code $LASTEXITCODE."; exit $LASTEXITCODE }
''
if (-not $Apply) { '(Analysis only. Set Apply to yes to run the cleanup.)'; exit 0 }
'=== Cleaning up ==='
$args2 = @('/English', '/Online', '/Cleanup-Image', '/StartComponentCleanup')
if ($ResetBase) { $args2 += '/ResetBase'; 'ResetBase is on: updates installed so far can no longer be uninstalled.' }
(& $dism @args2) | Where-Object { $_ -match '\S' -and $_ -notmatch '^\[=*' } | ForEach-Object { $_.Trim() }
$code = $LASTEXITCODE
$free2 = (Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'").FreeSpace
''
"Free space on $($env:SystemDrive) changed by {0:N2} GB." -f (($free2 - $free1) / 1GB)
if ($code -ne 0) { "DISM cleanup finished with exit code $code."; exit $code }
'Cleanup complete.'
