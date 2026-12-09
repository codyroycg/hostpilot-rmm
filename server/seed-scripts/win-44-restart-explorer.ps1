# name: Restart Explorer
# category: Maintenance
# description: Ends and restarts Windows Explorer (taskbar, Start menu, desktop) for every signed-in user. Fixes a frozen taskbar; open File Explorer windows will close.
# timeout: 120
$before = @(Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue)
if (-not $before.Count) { 'Explorer is not running (nobody is signed in), nothing to do.'; exit 0 }
$users = @($before | ForEach-Object { $_.UserName } | Where-Object { $_ } | Sort-Object -Unique)
"Restarting Explorer for: $($users -join ', ')"
$before | Stop-Process -Force -ErrorAction SilentlyContinue
# Windows normally starts the shell again by itself; give it a moment
$deadline = (Get-Date).AddSeconds(10)
do {
  Start-Sleep -Seconds 1
  $running = @(Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | ForEach-Object { $_.UserName })
  $missing = @($users | Where-Object { $running -notcontains $_ })
} while ($missing.Count -and (Get-Date) -lt $deadline)
foreach ($u in $missing) {
  # start it in the user's own session through a one-off scheduled task
  $tn = 'HostPilot-StartExplorer-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
  try {
    $a = New-ScheduledTaskAction -Execute "$env:SystemRoot\explorer.exe"
    $p = New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive
    Register-ScheduledTask -TaskName $tn -Action $a -Principal $p -Force -ErrorAction Stop | Out-Null
    Start-ScheduledTask -TaskName $tn
    Start-Sleep -Seconds 4
  } catch { "Could not start Explorer for $u : $($_.Exception.Message)" }
  finally { Unregister-ScheduledTask -TaskName $tn -Confirm:$false -ErrorAction SilentlyContinue }
}
$after = @(Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | ForEach-Object { $_.UserName })
$fail = @()
foreach ($u in $users) { if ($after -contains $u) { "  $u : Explorer is running again" } else { "  $u : Explorer did NOT come back"; $fail += $u } }
if ($fail.Count) { exit 1 }
