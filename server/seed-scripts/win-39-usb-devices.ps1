# name: USB devices
# category: Hardware
# description: USB devices connected right now, USB storage devices that have ever been plugged in, and any device that Windows reports a problem with
# timeout: 120
'=== Connected USB devices ==='
$skip = 'Root Hub|Generic USB Hub|USB Composite Device|Host Controller|USB Input Device$|HID-compliant (vendor|consumer|system)|^USB Hub'
$dev = @(Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue | Where-Object { $_.PNPDeviceID -match '^(USB|USBSTOR|HID|BTHENUM|SWD\\WPDBUSENUM)\\' -and $_.Name -and $_.Name -notmatch $skip })
$dev | Sort-Object PNPClass, Name | ForEach-Object {
  [pscustomobject]@{
    Class  = $_.PNPClass
    Device = $_.Name
    Maker  = $_.Manufacturer
    Status = $_.Status
    Id     = ($_.PNPDeviceID -split '\\')[1]
  }
} | Format-Table -AutoSize -Wrap | Out-String -Width 220

'=== USB storage devices ever connected ==='
$stor = Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Enum\USBSTOR' -ErrorAction SilentlyContinue | ForEach-Object {
  $model = $_.PSChildName
  Get-ChildItem -LiteralPath $_.PSPath -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
    [pscustomobject]@{
      Device = $(if ($p.FriendlyName) { $p.FriendlyName } else { $model })
      Serial = ($_.PSChildName -split '&')[0]
    }
  }
}
if ($stor) { $stor | Sort-Object Device | Format-Table -AutoSize | Out-String -Width 200 } else { 'None recorded.'; '' }

'=== Devices with problems (any type) ==='
$bad = @(Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue | Where-Object { $_.ConfigManagerErrorCode -and $_.ConfigManagerErrorCode -ne 0 })
$codes = @{ 1 = 'not configured'; 3 = 'driver may be corrupt'; 10 = 'cannot start'; 12 = 'not enough resources'; 18 = 'reinstall drivers'
  19 = 'registry problem'; 21 = 'being removed'; 22 = 'disabled'; 24 = 'not present / not working'; 28 = 'no driver installed'
  31 = 'not working properly'; 32 = 'driver disabled'; 39 = 'driver missing or corrupt'; 43 = 'stopped after reporting problems'; 45 = 'not connected'; 52 = 'driver signature problem' }
if ($bad.Count) {
  $bad | ForEach-Object { [pscustomobject]@{ Device = $(if ($_.Name) { $_.Name } else { $_.PNPDeviceID }); Class = $_.PNPClass; Code = $_.ConfigManagerErrorCode; Meaning = $codes[[int]$_.ConfigManagerErrorCode] } } |
    Sort-Object Code | Format-Table -AutoSize -Wrap | Out-String -Width 220
} else { 'No device problems reported.' }
