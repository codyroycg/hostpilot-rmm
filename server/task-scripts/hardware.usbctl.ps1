# HostPilot task: virtually disconnect / reconnect a USB device (disable or enable it in Device Manager), or
# power-cycle it (disconnect, wait, reconnect) like unplugging and plugging it back in.
#__ARGS__
$id = $A['id']
$action = $A['action']
$wait = [int]$A['seconds']
$d = Get-PnpDevice -InstanceId $id -ErrorAction SilentlyContinue
if (-not $d) { throw "USB device $id not found" }
$name = if ($d.FriendlyName) { $d.FriendlyName } else { $d.Description }
if (-not $d.Present -and $action -ne 'enable') { throw "$name is not plugged in" }

function Set-Usb([bool]$on) {
    # pnputil (Windows 10 2004+) reports clearer errors; Disable/Enable-PnpDevice works on older builds
    $verb = if ($on) { '/enable-device' } else { '/disable-device' }
    $out = & pnputil.exe $verb $id 2>&1
    if ($LASTEXITCODE -ne 0) {
        try {
            if ($on) { Enable-PnpDevice -InstanceId $id -Confirm:$false -ErrorAction Stop }
            else { Disable-PnpDevice -InstanceId $id -Confirm:$false -ErrorAction Stop }
        } catch { throw "Couldn't $(if ($on) { 'reconnect' } else { 'disconnect' }) ${name}: $($out -join ' ') $($_.Exception.Message)" }
    }
}

function Show-State {
    Start-Sleep -Seconds 2
    $s = Get-PnpDevice -InstanceId $id -ErrorAction SilentlyContinue
    $state = if (-not $s.Present) { 'not plugged in' } elseif ($s.ConfigManagerErrorCode -eq 22) { 'disconnected (disabled)' } elseif ($s.Status -eq 'OK') { 'connected and working' } else { "connected, status $($s.Status) (code $($s.ConfigManagerErrorCode))" }
    "${name}: $state"
}

switch ($action) {
    'disable' { Set-Usb $false; "Disconnected $name."; Show-State }
    'enable' { Set-Usb $true; "Reconnected $name."; Show-State }
    'cycle' {
        Set-Usb $false
        "Disconnected $name, reconnecting in $wait s..."
        Start-Sleep -Seconds $wait
        Set-Usb $true
        "Reconnected $name."
        Show-State
    }
}
