# name: Empty the Recycle Bin
# category: Maintenance
# description: Permanently deletes everything in the Recycle Bin of every user on every local drive and reports how much space was freed. Set OlderThanDays to only remove items deleted more than that many days ago.
# timeout: 600
# Settings: change here, or add script parameters with the same names (0 = empty everything)
if (-not $OlderThanDays) { $OlderThanDays = 0 }
$OlderThanDays = [int]$OlderThanDays
$cutoff = (Get-Date).AddDays(-$OlderThanDays)
$freed = 0; $count = 0
foreach ($drive in Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3') {
  $bin = Join-Path ($drive.DeviceID + '\') '$Recycle.Bin'
  if (-not (Test-Path -LiteralPath $bin)) { continue }
  foreach ($userBin in Get-ChildItem -LiteralPath $bin -Force -Directory -ErrorAction SilentlyContinue) {
    $user = try { (New-Object Security.Principal.SecurityIdentifier $userBin.Name).Translate([Security.Principal.NTAccount]).Value } catch { $userBin.Name }
    # each deleted item is a pair: $I... (info, written at deletion time) and $R... (the data)
    $items = @(Get-ChildItem -LiteralPath $userBin.FullName -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'desktop.ini' })
    if ($OlderThanDays -gt 0) {
      $oldIds = $items | Where-Object { $_.Name -like '$I*' -and $_.LastWriteTime -lt $cutoff } | ForEach-Object { $_.Name.Substring(2) }
      $items = @($items | Where-Object { $_.Name.Length -gt 2 -and $oldIds -contains $_.Name.Substring(2) })
    }
    if (-not $items.Count) { continue }
    $size = 0
    foreach ($i in $items) {
      $s = if ($i.PSIsContainer) { (Get-ChildItem -LiteralPath $i.FullName -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum } else { $i.Length }
      Remove-Item -LiteralPath $i.FullName -Recurse -Force -ErrorAction SilentlyContinue
      if (-not (Test-Path -LiteralPath $i.FullName)) { $size += [int64]$s; if ($i.Name -like '$R*') { $count++ } }
    }
    $freed += $size
    "{0}  {1,-35} {2,8:N1} MB" -f $drive.DeviceID, $user, ($size / 1MB)
  }
}
''
if ($freed -eq 0 -and $count -eq 0) { 'The Recycle Bins were already empty' + $(if ($OlderThanDays -gt 0) { " (nothing older than $OlderThanDays days)" } else { '' }) + '.' }
else { "Removed $count item(s), freed {0:N1} MB." -f ($freed / 1MB) }
