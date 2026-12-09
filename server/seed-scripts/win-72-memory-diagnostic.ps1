# name: Schedule memory test at next restart
# category: Hardware
# description: Shows the results of previous Windows Memory Diagnostic runs and schedules a new RAM test for the next restart (it runs before Windows starts, about 10-20 minutes). Does not restart unless Restart is set to yes.
# timeout: 120
# Settings: change here, or add script parameters with the same names
if (-not $Restart) { $Restart = 'no' }
if (-not $Schedule) { $Schedule = 'yes' }
$Restart = "$Restart" -match '^(1|y|yes|true|on)$'
$Schedule = "$Schedule" -match '^(1|y|yes|true|on)$'
'=== Previous memory test results ==='
$ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-MemoryDiagnostics-Results' } -MaxEvents 10 -ErrorAction SilentlyContinue)
if ($ev.Count) {
  $ev | ForEach-Object { "  {0}  {1}  {2}" -f $_.TimeCreated.ToString('yyyy-MM-dd HH:mm'), $(if ($_.Id -eq 1201) { 'NO ERRORS' } elseif ($_.Id -eq 1202) { 'ERRORS FOUND - replace the memory' } else { "event $($_.Id)" }), (("$($_.Message)" -split "`n")[0]).Trim() }
} else { '  No memory test has been run (or the results have aged out of the log).' }
''
if (-not $Schedule) { exit 0 }
$bl = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction SilentlyContinue
if ($bl -and $bl.ProtectionStatus -eq 'On') { 'Note: BitLocker is on. The memory test is a Microsoft boot tool and normally does not trigger recovery, but keep the recovery key at hand.' }
$out = & bcdedit.exe /bootsequence '{memdiag}' 2>&1
if ($LASTEXITCODE -ne 0) { "Could not schedule the test: $($out -join ' ')"; exit 1 }
'The memory test will run at the next restart. Results appear in the System event log (and in this script) after Windows starts again.'
if ($Restart) {
  & shutdown.exe /r /t 60 /c 'HostPilot: restarting in 1 minute to run a memory test.' /d p:0:0
  'The computer will restart in 1 minute.'
} else { 'The computer was not restarted. Set Restart to yes, or restart it at a convenient time.' }
