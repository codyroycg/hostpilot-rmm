# name: Account and admin group changes
# category: Security
# description: From the Security event log (last 30 days, change with Days): members added to or removed from groups (Administrators highlighted), user accounts created, deleted, enabled or disabled, password resets, and whether the log was cleared
# timeout: 180
# Settings: change here, or add a script parameter with the same name
if (-not $Days) { $Days = 30 }
$Days = [int]$Days
$since = (Get-Date).AddDays(-$Days)
function Resolve-Sid($sid) {
  if (-not $sid) { return '' }
  try { (New-Object Security.Principal.SecurityIdentifier "$sid").Translate([Security.Principal.NTAccount]).Value } catch { "$sid" }
}
$what = @{ 4720 = 'User created'; 4726 = 'User deleted'; 4722 = 'User enabled'; 4725 = 'User disabled'; 4724 = 'Password reset by admin'; 4738 = 'User changed'
  4732 = 'Added to group'; 4733 = 'Removed from group'; 4728 = 'Added to group'; 4729 = 'Removed from group'; 4756 = 'Added to group'; 4757 = 'Removed from group'; 4740 = 'Locked out' }
$ids = 4720, 4726, 4722, 4725, 4724, 4732, 4733, 4728, 4729, 4756, 4757
$ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = $ids; StartTime = $since } -MaxEvents 2000 -ErrorAction SilentlyContinue)
"Events found in the last $Days day(s): $($ev.Count)"
''
$rows = foreach ($e in $ev) {
  $p = $e.Properties
  if ($e.Id -in 4732, 4733, 4728, 4729, 4756, 4757) {
    $member = if ($p[0].Value -and $p[0].Value -ne '-') { $p[0].Value } else { Resolve-Sid $p[1].Value }
    $group = "$($p[3].Value)\$($p[2].Value)"
    $isAdmin = "$($p[4].Value)" -in 'S-1-5-32-544' -or "$($p[4].Value)" -match '-(512|519|518)$'
    [pscustomobject]@{ Time = $e.TimeCreated; Change = $what[$e.Id]; Target = "$member  ->  $group"; By = "$($p[7].Value)\$($p[6].Value)"; Admin = $isAdmin }
  } else {
    [pscustomobject]@{ Time = $e.TimeCreated; Change = $what[$e.Id]; Target = "$($p[1].Value)\$($p[0].Value)"; By = "$($p[5].Value)\$($p[4].Value)"; Admin = $false }
  }
}
$adm = @($rows | Where-Object { $_.Admin })
'=== Changes to administrator groups ==='
if ($adm.Count) { $adm | ForEach-Object { "{0}  {1,-20} {2}   (by {3})" -f $_.Time.ToString('yyyy-MM-dd HH:mm'), $_.Change, $_.Target, $_.By } }
else { 'None.' }
''
'=== All account and group changes ==='
if ($rows) { $rows | Select-Object -First 60 | ForEach-Object { "{0}  {1,-24} {2}   (by {3})" -f $_.Time.ToString('yyyy-MM-dd HH:mm'), $_.Change, $_.Target, $_.By } }
else { 'None.' }
''
$cleared = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 1102; StartTime = $since } -ErrorAction SilentlyContinue)
if ($cleared.Count) { "WARNING: the Security log was cleared $($cleared.Count) time(s) in this period (last: $($cleared[0].TimeCreated.ToString('yyyy-MM-dd HH:mm'))). Earlier changes are no longer visible." }
$oldest = Get-WinEvent -LogName Security -MaxEvents 1 -Oldest -ErrorAction SilentlyContinue
if ($oldest) { "The Security log goes back to $($oldest.TimeCreated.ToString('yyyy-MM-dd HH:mm'))." }
