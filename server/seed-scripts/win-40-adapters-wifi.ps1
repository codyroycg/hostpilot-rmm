# name: Network adapters and Wi-Fi
# category: Network
# description: All network adapters (including disconnected ones) with speed, MAC and driver, the network type (public/private/domain), current Wi-Fi signal and saved Wi-Fi profile names. Wi-Fi passwords are never shown.
# timeout: 120
'=== Network adapters ==='
Get-NetAdapter -IncludeHidden:$false -ErrorAction SilentlyContinue | Sort-Object Status, Name | ForEach-Object {
  [pscustomobject]@{
    Name   = $_.Name
    Device = $_.InterfaceDescription
    Status = $_.Status
    Speed  = $_.LinkSpeed
    MAC    = $_.MacAddress
    Driver = $_.DriverVersion
    Date   = $_.DriverDate
  }
} | Format-Table -AutoSize -Wrap | Out-String -Width 220

'=== Network type (firewall profile) ==='
Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object { "{0,-24} {1,-28} {2}" -f $_.InterfaceAlias, $_.Name, $_.NetworkCategory }
''
$wlan = Get-Service WlanSvc -ErrorAction SilentlyContinue
if (-not $wlan) { 'No Wi-Fi service on this computer.'; exit 0 }
if ($wlan.Status -ne 'Running') { "The WLAN AutoConfig service is $($wlan.Status), so Wi-Fi details are not available."; exit 0 }
'=== Wi-Fi connection ==='
# netsh output is translated on non-English Windows; it is shown as-is. It never includes the key unless "key=clear" is used (it is not).
(netsh wlan show interfaces) | Where-Object { $_ -match '\S' } | ForEach-Object { $_.TrimEnd() }
''
'=== Saved Wi-Fi profiles (names only) ==='
(netsh wlan show profiles) | Where-Object { $_ -match ':\s*\S' } | ForEach-Object { $_.Trim() }
exit 0
