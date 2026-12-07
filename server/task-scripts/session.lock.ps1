# HostPilot task: lock the screen of everyone signed in (at the computer or over Remote Desktop).
# Apps keep running; the user signs back in with their password, PIN or Windows Hello as usual.
#__ARGS__
#__INCLUDE:_session.ps1__
$sessions = Get-SignedInSessions
$done = @()
foreach ($s in $sessions) {
    try {
        Start-InSession $s "$env:SystemRoot\System32\rundll32.exe" 'user32.dll,LockWorkStation'
        $done += $s
    } catch { Write-Warning "Couldn't lock the session of $s`: $($_.Exception.Message)" }
}
if (-not $done.Count) { throw 'No session could be locked.' }
# the lock screen runs as LogonUI.exe in the user's session
Start-Sleep -Seconds 2
foreach ($s in $done) {
    $locked = @(Get-Process -Name LogonUI -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $s.Id }).Count -gt 0
    if ($locked) { "Locked: $s" } else { "Lock sent to $s (the lock screen didn't show yet)" }
}
