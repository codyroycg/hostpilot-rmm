# name: Event log sizes and retention
# category: Troubleshooting
# description: The largest event logs with their size limit, retention mode and how far back the main logs go; warns when a log is full and set to stop recording, and shows space used by archived logs
# timeout: 180
$logs = @(Get-WinEvent -ListLog * -ErrorAction SilentlyContinue | Where-Object { $_.FileSize -gt 0 })
'=== Largest event logs ==='
$logs | Sort-Object FileSize -Descending | Select-Object -First 25 | ForEach-Object {
  [pscustomobject]@{
    Log     = $_.LogName
    SizeMB  = [math]::Round($_.FileSize / 1MB, 1)
    MaxMB   = [math]::Round($_.MaximumSizeInBytes / 1MB, 1)
    Full    = $(if ($_.MaximumSizeInBytes -gt 0) { '{0:N0}%' -f (100 * $_.FileSize / $_.MaximumSizeInBytes) } else { '' })
    Mode    = $_.LogMode
    Records = $_.RecordCount
    Enabled = $_.IsEnabled
  }
} | Format-Table -AutoSize | Out-String -Width 220
'=== How far back the main logs go ==='
foreach ($n in 'System', 'Application', 'Security', 'Setup', 'Microsoft-Windows-PowerShell/Operational') {
  $l = $logs | Where-Object { $_.LogName -eq $n }
  if (-not $l) { continue }
  $o = Get-WinEvent -LogName $n -MaxEvents 1 -Oldest -ErrorAction SilentlyContinue
  if ($o) { "{0,-45} since {1}  ({2:N0} days)" -f $n, $o.TimeCreated.ToString('yyyy-MM-dd HH:mm'), ((Get-Date) - $o.TimeCreated).TotalDays }
}
''
$stuck = @($logs | Where-Object { $_.LogMode -eq 'Retain' -and $_.MaximumSizeInBytes -gt 0 -and $_.FileSize -ge 0.98 * $_.MaximumSizeInBytes })
if ($stuck.Count) { 'WARNING: these logs are full and set to "do not overwrite", so new events are being dropped:'; $stuck | ForEach-Object { "  $($_.LogName)" }; '' }
$sec = $logs | Where-Object { $_.LogName -eq 'Security' }
if ($sec -and $sec.MaximumSizeInBytes -lt 64MB) { "Note: the Security log is limited to $([math]::Round($sec.MaximumSizeInBytes / 1MB)) MB, which may only hold a few days of sign-in history. 256 MB or more is common for auditing." ; '' }
$dir = Join-Path $env:SystemRoot 'System32\winevt\Logs'
$all = Get-ChildItem $dir -File -ErrorAction SilentlyContinue
$arch = @($all | Where-Object { $_.Name -like 'Archive-*' })
"Event log folder: {0:N0} MB in {1} files ({2})" -f (($all | Measure-Object Length -Sum).Sum / 1MB), @($all).Count, $dir
if ($arch.Count) { "Archived logs (Archive-*.evtx): {0} file(s), {1:N0} MB. These are never removed automatically." -f $arch.Count, (($arch | Measure-Object Length -Sum).Sum / 1MB) }
