# name: Update history and installed hotfixes
# category: Patching
# description: Recent Windows Update history (successes and failures with error codes) and the list of installed hotfixes (KBs) with install dates
# timeout: 180
'=== Windows Update history (last 40) ==='
try {
  $s = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher()
  $n = $s.GetTotalHistoryCount()
  if ($n -gt 0) {
    $result = @{ 0 = 'Not started'; 1 = 'In progress'; 2 = 'Succeeded'; 3 = 'Succeeded with errors'; 4 = 'FAILED'; 5 = 'Aborted' }
    $hist = @($s.QueryHistory(0, [math]::Min($n, 40)) | Where-Object { $_.Title })
    $hist | ForEach-Object {
      [pscustomobject]@{
        Date   = $_.Date.ToLocalTime().ToString('yyyy-MM-dd HH:mm')
        Op     = $(if ($_.Operation -eq 2) { 'Uninstall' } else { 'Install' })
        Result = $result[[int]$_.ResultCode]
        Error  = $(if ($_.HResult -ne 0) { '0x{0:X8}' -f $_.HResult } else { '' })
        Title  = $_.Title
      }
    } | Format-Table -AutoSize -Wrap | Out-String -Width 240
    $failed = @($hist | Where-Object { $_.ResultCode -eq 4 })
    if ($failed.Count) { "$($failed.Count) of the last $($hist.Count) update operations FAILED. Look up the error code, or try the 'Reset Windows Update' script." ; '' }
  } else { 'No update history recorded.'; '' }
} catch { "Could not read Windows Update history: $($_.Exception.Message)"; '' }

'=== Installed hotfixes ==='
$hf = @(Get-HotFix -ErrorAction SilentlyContinue)
$hf | Sort-Object { if ($_.InstalledOn) { $_.InstalledOn } else { [datetime]::MinValue } } -Descending | ForEach-Object {
  [pscustomobject]@{
    KB          = $_.HotFixID
    Type        = $_.Description
    InstalledOn = $(if ($_.InstalledOn) { $_.InstalledOn.ToString('yyyy-MM-dd') } else { 'unknown' })
    By          = $_.InstalledBy
  }
} | Format-Table -AutoSize | Out-String -Width 200
$latest = $hf | Where-Object { $_.InstalledOn } | Sort-Object InstalledOn | Select-Object -Last 1
if ($latest) {
  $age = [math]::Floor(((Get-Date) - $latest.InstalledOn).TotalDays)
  "Most recent hotfix: $($latest.HotFixID), installed $age day(s) ago."
  if ($age -gt 45) { 'WARNING: no update has been installed in over 45 days.' }
}
$os = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
"Windows build: $($os.CurrentBuild).$($os.UBR) ($($os.DisplayVersion))"
