# HostPilot task: live location from the Windows location service (GPS, Wi-Fi or cell positioning, whatever the
# computer has) every few seconds until the server answers "stop".
# Windows may only give a position to the signed-in user (Settings > Privacy > Location > "Let desktop apps access
# your location"), so when the agent (SYSTEM) gets none, the same loop runs in the signed-in user's session instead.
# Each report: "lat lon accuracy_m speed_mps heading_deg" or "none <reason>".
#__ARGS__
#__INCLUDE:_server.ps1__
#__INCLUDE:_session.ps1__
$ErrorActionPreference = 'Continue'
$url = "$HP$($A['url'])"
$every = [int]$A['interval']

$loop = @'
param([string]$Url, [int]$Every, [int]$ProbeSeconds)
Add-Type -AssemblyName System.Device
$inv = [Globalization.CultureInfo]::InvariantCulture
$wc = New-Object Net.WebClient
$w = New-Object System.Device.Location.GeoCoordinateWatcher([System.Device.Location.GeoPositionAccuracy]::High)
$w.MovementThreshold = 1
[void]$w.TryStart($false, [TimeSpan]::FromSeconds(15))
$deadline = (Get-Date).AddMinutes(55); $start = Get-Date; $fails = 0; $got = $false
while ((Get-Date) -lt $deadline -and $fails -lt 5) {
    $l = $w.Position.Location
    if ($l.IsUnknown) {
        # probing (as SYSTEM): give up quickly so the caller can try the user's session
        if ($ProbeSeconds -gt 0 -and -not $got -and ((Get-Date) - $start).TotalSeconds -gt $ProbeSeconds) { $w.Stop(); exit 3 }
        $msg = if ($w.Permission -eq 'Denied') { 'none Location access is turned off on this computer (Settings > Privacy > Location)' }
               elseif ($w.Status -eq 'Disabled') { 'none The Windows location service is turned off' }
               else { 'none Waiting for a position fix' }
    } else {
        $got = $true
        $spd = if ([double]::IsNaN($l.Speed)) { '-' } else { [string]::Format($inv, '{0:0.0}', $l.Speed) }
        $hdg = if ([double]::IsNaN($l.Course)) { '-' } else { [string]::Format($inv, '{0:0}', $l.Course) }
        $msg = [string]::Format($inv, '{0:0.000000} {1:0.000000} {2:0} {3} {4}', $l.Latitude, $l.Longitude, $l.HorizontalAccuracy, $spd, $hdg)
    }
    try { $r = $wc.UploadString($Url, 'POST', $msg); $fails = 0; if ($r.Trim() -eq 'stop') { break } } catch { $fails++ }
    Start-Sleep -Seconds $Every
}
$w.Stop()
'@

$dir = if ($IsSystem) { Join-Path $env:ProgramData 'HostPilot\gps' } else { Join-Path $env:TEMP 'hostpilot-gps' }
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$file = Join-Path $dir ("watch-" + [guid]::NewGuid().ToString('N') + '.ps1')
Set-Content -LiteralPath $file -Value $loop -Encoding UTF8
$ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
try {
    # as the agent first; exit code 3 = no position within 25 s
    & $ps -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $file -Url $url -Every $every -ProbeSeconds $(if ($IsSystem) { 25 } else { 0 })
    if ($LASTEXITCODE -eq 3) {
        $s = @([HostPilotSession.S]::Active() | Where-Object { $_.Station -eq 'Console' }) + @([HostPilotSession.S]::Active())
        if (-not $s.Count) {
            try { (New-Object Net.WebClient).UploadString($url, 'POST', 'none No position from the location service, and nobody is signed in to try as them') | Out-Null } catch {}
            'No position (nobody signed in)'
            return
        }
        # in the user's session the file must be readable by them
        $userFile = Join-Path $env:PUBLIC ("hostpilot-gps-" + [guid]::NewGuid().ToString('N') + '.ps1')
        Copy-Item -LiteralPath $file -Destination $userFile
        $pid2 = [HostPilotSession.S]::Run($s[0].Id, "`"$ps`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$userFile`" -Url `"$url`" -Every $every -ProbeSeconds 0")
        "Location runs in $($s[0])'s session"
        Start-Sleep -Seconds 5
        while (Get-Process -Id $pid2 -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 5 }
        Remove-Item -LiteralPath $userFile -Force -ErrorAction SilentlyContinue
    }
} finally {
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
}
'Live location ended'
