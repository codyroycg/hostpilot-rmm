# name: Monitors and graphics
# category: Hardware
# description: Connected monitors (make, model, serial, size, manufacture year, connection type) and graphics adapters with driver version and date
# timeout: 60
function ConvertFrom-Codes($a) { if ($a) { (($a | Where-Object { $_ -ne 0 } | ForEach-Object { [char]$_ }) -join '').Trim() } }
$conn = @{ -1 = 'Other'; 0 = 'VGA'; 1 = 'S-Video'; 2 = 'Composite'; 3 = 'Component'; 4 = 'DVI'; 5 = 'HDMI'; 6 = 'LVDS (built-in)'; 8 = 'D-Jpn'
  9 = 'SDI'; 10 = 'DisplayPort'; 11 = 'DisplayPort (built-in)'; 12 = 'UDI'; 13 = 'UDI (built-in)'; 14 = 'SDTV dongle'; 15 = 'Miracast'; 16 = 'Wired indirect' }
$params = @{}; $links = @{}
Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorBasicDisplayParams -ErrorAction SilentlyContinue | ForEach-Object { $params[$_.InstanceName] = $_ }
Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorConnectionParams -ErrorAction SilentlyContinue | ForEach-Object { $links[$_.InstanceName] = $_ }
'=== Monitors ==='
$mons = @(Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorID -ErrorAction SilentlyContinue)
if (-not $mons.Count) { 'No monitor information available (no monitor connected, a remote/virtual session, or the driver does not report it).' }
$mons | ForEach-Object {
  $p = $params[$_.InstanceName]; $l = $links[$_.InstanceName]
  $inch = if ($p -and $p.MaxHorizontalImageSize -gt 0) { [math]::Round([math]::Sqrt([math]::Pow($p.MaxHorizontalImageSize, 2) + [math]::Pow($p.MaxVerticalImageSize, 2)) / 2.54, 1) }
  $tech = if ($l) { $t = [int64]$l.VideoOutputTechnology; if ($t -eq 2147483648) { 'Internal' } elseif ($conn.ContainsKey([int]$t)) { $conn[[int]$t] } else { "type $t" } }
  [pscustomobject]@{
    Make       = ConvertFrom-Codes $_.ManufacturerName
    Model      = ConvertFrom-Codes $_.UserFriendlyName
    Serial     = ConvertFrom-Codes $_.SerialNumberID
    Inches     = $inch
    Year       = $_.YearOfManufacture
    Connection = $tech
    Active     = $_.Active
  }
} | Format-Table -AutoSize | Out-String -Width 200
'=== Graphics adapters ==='
Get-CimInstance Win32_VideoController | ForEach-Object {
  [pscustomobject]@{
    Adapter    = $_.Name
    Driver     = $_.DriverVersion
    DriverDate = $(if ($_.DriverDate) { $_.DriverDate.ToString('yyyy-MM-dd') })
    Resolution = $(if ($_.CurrentHorizontalResolution) { "$($_.CurrentHorizontalResolution) x $($_.CurrentVerticalResolution) @ $($_.CurrentRefreshRate) Hz" } else { '' })
    Status     = $_.Status
  }
} | Format-Table -AutoSize -Wrap | Out-String -Width 200
