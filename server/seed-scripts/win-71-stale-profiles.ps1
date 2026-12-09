# name: Remove old user profiles (dry run by default)
# category: Maintenance
# description: Lists user profiles not used for 90 days (change with Days) and how much space each takes. Nothing is deleted unless Apply is set to yes; then those profiles and their files are removed the proper way (like System Properties > User Profiles). Signed-in, system and excluded profiles are never touched.
# timeout: 3600
# Settings: change here, or add script parameters with the same names
if (-not $Days) { $Days = 90 }
if (-not $Apply) { $Apply = 'no' }
if (-not $Exclude) { $Exclude = 'Administrator' }   # comma-separated folder names to always keep
$Days = [int]$Days
$Apply = "$Apply" -match '^(1|y|yes|true|on)$'
$keep = @("$Exclude" -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$cutoff = (Get-Date).AddDays(-$Days)
$plist = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList'
function Get-LastUse($p) {
  # most reliable: the time Windows last unloaded the profile (Windows 10 1903+)
  $k = Get-ItemProperty "$plist\$($p.SID)" -ErrorAction SilentlyContinue
  if ($k -and $null -ne $k.LocalProfileUnloadTimeHigh -and $null -ne $k.LocalProfileUnloadTimeLow) {
    # DWORDs come back as signed Int32; mask them to unsigned before combining
    $hi = [int64]$k.LocalProfileUnloadTimeHigh -band 4294967295
    $lo = [int64]$k.LocalProfileUnloadTimeLow -band 4294967295
    $ft = ($hi -shl 32) -bor $lo
    if ($ft -gt 0) { return [datetime]::FromFileTime($ft) }
  }
  $nt = Join-Path $p.LocalPath 'NTUSER.DAT'
  if (Test-Path -LiteralPath $nt) { return (Get-Item -LiteralPath $nt -Force).LastWriteTime }
  return $p.LastUseTime
}
$profiles = @(Get-CimInstance Win32_UserProfile | Where-Object { -not $_.Special -and $_.LocalPath -and $_.SID -match '^S-1-5-21-|^S-1-12-1-' })
$rows = foreach ($p in $profiles) {
  $folder = Split-Path $p.LocalPath -Leaf
  $last = Get-LastUse $p
  $user = try { (New-Object Security.Principal.SecurityIdentifier $p.SID).Translate([Security.Principal.NTAccount]).Value } catch { "(deleted account) $($p.SID)" }
  $reason = if ($p.Loaded) { 'in use (signed in)' } elseif ($keep -contains $folder) { 'excluded' } elseif ($folder -like 'defaultuser*') { 'system' } elseif ($last -and $last -ge $cutoff) { 'recently used' } else { 'STALE' }
  [pscustomobject]@{ Folder = $folder; Account = $user; LastUsed = $(if ($last) { $last.ToString('yyyy-MM-dd') } else { 'unknown' }); Status = $reason; Profile = $p }
}
"Profiles not used since $($cutoff.ToString('yyyy-MM-dd')) ($Days days) are stale."
''
$rows | Sort-Object LastUsed | Format-Table Folder, Account, LastUsed, Status -AutoSize | Out-String -Width 200
$stale = @($rows | Where-Object { $_.Status -eq 'STALE' })
if (-not $stale.Count) { 'No stale profiles.'; exit 0 }
$sum = 0
foreach ($s in $stale) {
  $size = [int64](Get-ChildItem -LiteralPath $s.Profile.LocalPath -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
  $sum += $size
  "  {0,-30} {1,8:N2} GB" -f $s.Folder, ($size / 1GB)
}
"$($stale.Count) stale profile(s), about {0:N1} GB in total." -f ($sum / 1GB)
''
if (-not $Apply) { 'Dry run: nothing was deleted. Set Apply to yes to remove these profiles.'; exit 0 }
$failed = 0
foreach ($s in $stale) {
  try { $s.Profile | Remove-CimInstance -ErrorAction Stop; "Removed $($s.Folder)" }
  catch { "Could not remove $($s.Folder): $($_.Exception.Message)"; $failed++ }
}
if ($failed) { exit 1 }
