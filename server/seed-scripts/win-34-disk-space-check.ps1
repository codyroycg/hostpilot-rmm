# name: Low disk space check
# category: Hardware
# description: Checks free space on every local drive and fails (exit 1) when one has less than 10% or 10 GB free. Change the limits with MinFreePercent / MinFreeGB parameters. Good for scheduled checks.
# timeout: 60
# Settings: change here, or add script parameters with the same names
if (-not $MinFreePercent) { $MinFreePercent = 10 }
if (-not $MinFreeGB) { $MinFreeGB = 10 }
$MinFreePercent = [double]$MinFreePercent; $MinFreeGB = [double]$MinFreeGB

$low = @()
$rows = Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $_.Size -gt 0 } | Sort-Object DeviceID | ForEach-Object {
  $freeGB = $_.FreeSpace / 1GB; $pct = 100 * $_.FreeSpace / $_.Size
  $isLow = ($pct -lt $MinFreePercent) -or ($freeGB -lt $MinFreeGB)
  if ($isLow) { $low += $_.DeviceID }
  [pscustomobject]@{
    Drive   = $_.DeviceID
    Label   = $_.VolumeName
    SizeGB  = [math]::Round($_.Size / 1GB, 1)
    FreeGB  = [math]::Round($freeGB, 1)
    'Free%' = [math]::Round($pct, 1)
    Status  = $(if ($isLow) { 'LOW' } else { 'OK' })
  }
}
"Limit: at least $MinFreePercent% and $MinFreeGB GB free on each local drive."
$rows | Format-Table -AutoSize | Out-String
if ($low.Count) {
  "WARNING: low disk space on $($low -join ', '). Try the 'Clean temp files' or 'Find large files' scripts."
  exit 1
}
'All local drives have enough free space.'
