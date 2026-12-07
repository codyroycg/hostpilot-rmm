# HostPilot task: show a message box to everyone signed in (at the computer or over Remote Desktop).
#__ARGS__
#__INCLUDE:_session.ps1__
$title = if ($A['title'].Trim()) { $A['title'].Trim() } else { 'Message from IT' }
$text = $A['text'] -replace "`r", ''
$sessions = Get-SignedInSessions
$shown = 0
foreach ($s in $sessions) {
    try { [HostPilotSession.S]::Message($s.Id, $title, $text); "Shown to $s"; $shown++ }
    catch { Write-Warning "Couldn't show the message to $s`: $($_.Exception.Message)" }
}
if (-not $shown) { throw 'The message could not be shown to anyone.' }
