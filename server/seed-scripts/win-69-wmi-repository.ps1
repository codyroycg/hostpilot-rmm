# name: WMI repository check (and repair)
# category: Maintenance
# description: Verifies the WMI repository and tests a few common WMI queries (broken WMI breaks inventory, monitoring and many tools). Only checks unless Apply is set to yes, which runs the safe 'salvage' repair when the repository is inconsistent. It never resets WMI to defaults.
# timeout: 600
# Settings: change here, or add a script parameter with the same name
if (-not $Apply) { $Apply = 'no' }
$Apply = "$Apply" -match '^(1|y|yes|true|on)$'
function Test-Queries {
  $bad = 0
  foreach ($c in 'Win32_OperatingSystem', 'Win32_ComputerSystem', 'Win32_LogicalDisk', 'Win32_Service', 'Win32_Processor') {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try { $n = @(Get-CimInstance $c -ErrorAction Stop -OperationTimeoutSec 60).Count; "  {0,-24} OK ({1} object(s), {2} ms)" -f $c, $n, $sw.ElapsedMilliseconds }
    catch { "  {0,-24} FAILED: {1}" -f $c, $_.Exception.Message; $bad++ }
  }
  $bad
}
$svc = Get-Service Winmgmt
"WMI service: $($svc.Status) (start type $($svc.StartType))"
''
'=== Repository check ==='
$out = & "$env:SystemRoot\System32\wbem\winmgmt.exe" /verifyrepository 2>&1
$code = $LASTEXITCODE
"  $($out -join ' ')"
"  Result: $(if ($code -eq 0) { 'consistent' } else { "INCONSISTENT (exit code $code)" })"
''
'=== Test queries ==='
$r = @(Test-Queries)
$r | Select-Object -SkipLast 1
$failed = [int]($r | Select-Object -Last 1)
''
if ($code -eq 0 -and $failed -eq 0) { 'WMI is healthy. Nothing to repair.'; exit 0 }
if (-not $Apply) { 'WMI has problems. Run again with Apply set to yes to run the salvage repair.'; exit 1 }
'=== Repairing (winmgmt /salvagerepository) ==='
$out = & "$env:SystemRoot\System32\wbem\winmgmt.exe" /salvagerepository 2>&1
"  $($out -join ' ')"
Start-Sleep -Seconds 5
$out = & "$env:SystemRoot\System32\wbem\winmgmt.exe" /verifyrepository 2>&1
$code = $LASTEXITCODE
"  Check after repair: $(if ($code -eq 0) { 'consistent' } else { "still INCONSISTENT (exit code $code)" })"
$r = @(Test-Queries)
$r | Select-Object -SkipLast 1
if ($code -ne 0 -or [int]($r | Select-Object -Last 1) -gt 0) { 'WMI is still not healthy. A restart may help; a full reset (winmgmt /resetrepository) is a last resort to do by hand.'; exit 1 }
'WMI repaired.'
