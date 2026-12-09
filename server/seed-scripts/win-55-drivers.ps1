# name: Third-party drivers and their age
# category: Hardware
# description: Non-Microsoft device drivers with provider, version and date, flagging drivers older than 5 years (change with Years), plus devices that have a driver problem
# timeout: 180
# Settings: change here, or add a script parameter with the same name
if (-not $Years) { $Years = 5 }
$cut = (Get-Date).AddYears(-[int]$Years)
$drv = @(Get-CimInstance Win32_PnPSignedDriver -ErrorAction SilentlyContinue | Where-Object { $_.DeviceName -and $_.DriverProviderName -and $_.DriverProviderName -notmatch '^Microsoft' })
"$($drv.Count) device(s) use a third-party driver."
''
$rows = $drv | Sort-Object DeviceName, DriverVersion -Unique | ForEach-Object {
  [pscustomobject]@{
    Device   = $_.DeviceName
    Class    = $_.DeviceClass
    Provider = $_.DriverProviderName
    Version  = $_.DriverVersion
    Date     = $(if ($_.DriverDate) { $_.DriverDate.ToString('yyyy-MM-dd') } else { '' })
    Old      = $(if ($_.DriverDate -and $_.DriverDate -lt $cut) { 'OLD' } else { '' })
    Signed   = $_.IsSigned
  }
}
$rows | Sort-Object Date | Format-Table -AutoSize -Wrap | Out-String -Width 240
$old = @($rows | Where-Object { $_.Old })
if ($old.Count) { "$($old.Count) driver(s) are older than $Years years. Check the PC or device maker for newer versions." }
$unsigned = @($rows | Where-Object { $_.Signed -eq $false })
if ($unsigned.Count) { "$($unsigned.Count) driver(s) are not signed: $(($unsigned.Device | Select-Object -First 10) -join '; ')" }
''
'=== Devices with a driver problem ==='
$bad = @(Get-CimInstance Win32_PnPEntity -ErrorAction SilentlyContinue | Where-Object { $_.ConfigManagerErrorCode -in 1, 3, 10, 18, 28, 31, 32, 37, 39, 41, 48, 52 })
if ($bad.Count) { $bad | ForEach-Object { "  code {0,-3} {1}" -f $_.ConfigManagerErrorCode, $(if ($_.Name) { $_.Name } else { $_.PNPDeviceID }) }; '  (28 = no driver installed, 10 = cannot start, 39/52 = driver missing, corrupt or unsigned)' }
else { 'None.' }
