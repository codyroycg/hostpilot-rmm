# name: SMB1 status (and disable)
# category: Security
# description: Reports whether the outdated SMB1 file-sharing protocol is enabled (server, client, Windows feature) and whether anything is still using it. Changes nothing unless Apply is set to yes, which disables SMB1 completely (a restart finishes the job).
# timeout: 300
# Settings: change here, or add a script parameter with the same name
if (-not $Apply) { $Apply = 'no' }
$Apply = "$Apply" -match '^(1|y|yes|true|on)$'
function Get-Smb1State {
  $srv = (Get-SmbServerConfiguration -ErrorAction SilentlyContinue).EnableSMB1Protocol
  $feat = try { Get-WindowsOptionalFeature -Online -FeatureName SMB1Protocol -ErrorAction Stop } catch { $null }
  $cli = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\mrxsmb10' -ErrorAction SilentlyContinue).Start
  [pscustomobject]@{
    Server  = $srv
    Feature = $(if ($feat) { "$($feat.State)" } else { 'not present' })
    Client  = $(if ($null -eq $cli) { 'not installed' } elseif ($cli -eq 4) { 'disabled' } else { 'ENABLED' })
  }
}
$s = Get-Smb1State
"SMB1 server (sharing):     $(if ($s.Server) { 'ENABLED' } else { 'disabled' })"
"SMB1 client (connecting):  $($s.Client)"
"SMB1 Windows feature:      $($s.Feature)"
''
'=== Is anything using SMB1? ==='
$old = @(Get-SmbSession -ErrorAction SilentlyContinue | Where-Object { "$($_.Dialect)" -like '1*' })
if ($old.Count) { 'Computers connected to this one with SMB1 right now:'; $old | ForEach-Object { "  $($_.ClientComputerName) ($($_.ClientUserName))" } }
else { 'No current SMB1 connections to this computer.' }
$audit = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-SMBServer/Audit'; Id = 3000 } -MaxEvents 200 -ErrorAction SilentlyContinue)
if ($audit.Count) {
  'SMB1 access attempts recorded by the audit log:'
  $audit | ForEach-Object { $_.Properties[0].Value } | Group-Object | Sort-Object Count -Descending | Select-Object -First 15 | ForEach-Object { "  {0,5} x {1}" -f $_.Count, $_.Name }
} elseif ((Get-SmbServerConfiguration -ErrorAction SilentlyContinue).AuditSmb1Access) { 'SMB1 access auditing is on and has recorded no attempts.' }
$mapped = @(Get-SmbConnection -ErrorAction SilentlyContinue | Where-Object { "$($_.Dialect)" -like '1*' })
if ($mapped.Count) { 'This computer is using SMB1 to reach:'; $mapped | ForEach-Object { "  \\$($_.ServerName)\$($_.ShareName)" }; 'Those servers/NAS devices need SMB2 or newer before SMB1 is disabled here.' }
''
$enabled = $s.Server -or $s.Client -eq 'ENABLED' -or $s.Feature -eq 'Enabled'
if (-not $enabled) { 'Result: SMB1 is already off.'; exit 0 }
if (-not $Apply) { 'Result: SMB1 is still enabled. Run again with Apply set to yes to disable it.'; exit 0 }
'=== Disabling SMB1 ==='
Set-SmbServerConfiguration -EnableSMB1Protocol $false -Force -ErrorAction SilentlyContinue
if ($s.Feature -eq 'Enabled') {
  try {
    $r = Disable-WindowsOptionalFeature -Online -FeatureName SMB1Protocol -NoRestart -ErrorAction Stop
    if ($r.RestartNeeded) { 'The SMB1 feature was removed; a restart is needed to finish.' }
  } catch { "Could not remove the SMB1 feature: $($_.Exception.Message)" }
}
if ($s.Client -eq 'ENABLED') {
  & sc.exe config lanmanworkstation depend= bowser/mrxsmb20/nsi | Out-Null
  & sc.exe config mrxsmb10 start= disabled | Out-Null
}
$s2 = Get-Smb1State
"Now: server $(if ($s2.Server) { 'ENABLED' } else { 'disabled' }), client $($s2.Client), feature $($s2.Feature)."
'SMB1 has been disabled. Restart the computer to complete the change.'
