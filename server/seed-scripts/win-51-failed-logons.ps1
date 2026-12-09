# name: Failed sign-ins summary
# category: Security
# description: Summarises failed sign-ins (event 4625) and account lockouts (4740) from the last 24 hours (change with Hours): by account, source address, reason and sign-in type, plus the latest attempts. Spots password guessing and RDP brute force.
# timeout: 180
# Settings: change here, or add a script parameter with the same name
if (-not $Hours) { $Hours = 24 }
$Hours = [int]$Hours
$since = (Get-Date).AddHours(-$Hours)
$reasons = @{ 'C0000064' = 'unknown user name'; 'C000006A' = 'wrong password'; 'C0000234' = 'account locked out'; 'C0000072' = 'account disabled'
  'C000006F' = 'outside allowed hours'; 'C0000070' = 'not allowed from this computer'; 'C0000193' = 'account expired'; 'C0000071' = 'password expired'
  'C0000133' = 'clock out of sync'; 'C0000224' = 'must change password'; 'C000015B' = 'sign-in type not allowed'; 'C000006D' = 'bad user name or password'
  'C0000413' = 'authentication firewall'; 'C000005E' = 'no logon servers' }
$types = @{ 2 = 'Interactive (console)'; 3 = 'Network (file share, etc.)'; 4 = 'Batch'; 5 = 'Service'; 7 = 'Unlock'; 8 = 'Network cleartext'; 9 = 'New credentials'; 10 = 'Remote Desktop'; 11 = 'Cached' }
try { $ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4625; StartTime = $since } -MaxEvents 20000 -ErrorAction Stop) }
catch { $ev = @() }
"Failed sign-ins in the last $Hours hour(s): $($ev.Count)"
if (-not $ev.Count) {
  $pol = (auditpol /get /subcategory:'{0CCE9215-69AE-11D9-BED3-505054503030}' /r 2>$null | Where-Object { $_ -match ',' } | Select-Object -Skip 1 | Select-Object -First 1)
  if ($pol) { "Audit setting for logon events: $(($pol -split ',')[4])  (failures are only recorded when this includes Failure)" }
}
$rows = foreach ($e in $ev) {
  $p = $e.Properties
  $sub = '{0:X8}' -f [int64]$p[9].Value; if ($sub -eq '00000000') { $sub = '{0:X8}' -f [int64]$p[7].Value }
  if ($sub.Length -gt 8) { $sub = $sub.Substring($sub.Length - 8) }
  [pscustomobject]@{
    Time    = $e.TimeCreated
    Account = "$($p[6].Value)\$($p[5].Value)".TrimStart('\')
    Source  = $(if ($p[19].Value -and $p[19].Value -ne '-') { $p[19].Value } elseif ($p[13].Value -and $p[13].Value -ne '-') { "$($p[13].Value) (name)" } else { 'local' })
    Reason  = $(if ($reasons[$sub]) { $reasons[$sub] } else { "0x$sub" })
    Type    = $(if ($types[[int]$p[10].Value]) { $types[[int]$p[10].Value] } else { "type $($p[10].Value)" })
  }
}
if ($rows) {
  foreach ($g in 'Account', 'Source', 'Reason', 'Type') {
    ''
    "=== By $($g.ToLower()) ==="
    $rows | Group-Object $g | Sort-Object Count -Descending | Select-Object -First 15 | ForEach-Object { "{0,7}  {1}" -f $_.Count, $_.Name }
  }
  ''
  '=== Latest 15 attempts ==='
  $rows | Select-Object -First 15 | ForEach-Object { "{0}  {1,-30} {2,-24} {3,-22} {4}" -f $_.Time.ToString('yyyy-MM-dd HH:mm:ss'), $_.Account, $_.Source, $_.Type, $_.Reason }
  $rdp = @($rows | Where-Object { $_.Type -eq 'Remote Desktop' -or $_.Type -like 'Network*' } | Group-Object Source | Where-Object { $_.Count -ge 20 -and $_.Name -ne 'local' })
  if ($rdp.Count) { ''; "WARNING: $($rdp.Count) source address(es) made 20 or more failed attempts. That looks like password guessing." }
}
''
$lock = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4740; StartTime = $since } -ErrorAction SilentlyContinue)
"Account lockouts in the same period: $($lock.Count)"
$lock | Select-Object -First 10 | ForEach-Object { "  {0}  {1} (from {2})" -f $_.TimeCreated.ToString('yyyy-MM-dd HH:mm'), $_.Properties[0].Value, $_.Properties[1].Value }
