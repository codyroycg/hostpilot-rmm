# name: Reset network stack (Winsock and TCP/IP)
# category: Network
# description: Saves the current IP settings to a file, then resets Winsock and the TCP/IP stack and flushes DNS; a restart is needed to finish. Refuses when an adapter has a static IP (the reset can wipe it) unless Force is set to yes. Set Restart to yes to restart in 1 minute.
# timeout: 300
# Settings: change here, or add script parameters with the same names
if (-not $Force) { $Force = 'no' }
if (-not $Restart) { $Restart = 'no' }
$Force = "$Force" -match '^(1|y|yes|true|on)$'
$Restart = "$Restart" -match '^(1|y|yes|true|on)$'

$static = @(Get-NetIPInterface -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.Dhcp -eq 'Disabled' -and $_.ConnectionState -eq 'Connected' -and $_.InterfaceAlias -notmatch 'Loopback' })
if ($static.Count -and -not $Force) {
  "Stopped: these connected adapters use a static IP address: $(($static.InterfaceAlias) -join ', ')."
  'Resetting TCP/IP can remove static addresses, which could leave this computer unreachable.'
  'Run again with Force set to yes if you are sure (the settings are saved to a file first).'
  exit 1
}
$dir = Join-Path $env:ProgramData 'HostPilot\Backups'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $dir "ipconfig-$stamp.txt"
& ipconfig /all | Out-File $backup -Encoding utf8
Get-NetIPConfiguration -Detailed -ErrorAction SilentlyContinue | Out-String -Width 200 | Out-File $backup -Append -Encoding utf8
& route print | Out-File $backup -Append -Encoding utf8
"Current IP settings saved to $backup"
''
'=== netsh winsock reset ==='
(& netsh winsock reset) | Where-Object { $_ -match '\S' }
''
'=== netsh int ip reset ==='
(& netsh int ip reset (Join-Path $dir "ipreset-$stamp.log")) | Where-Object { $_ -match '\S' }
(& netsh int ipv6 reset) | Where-Object { $_ -match '\S' } | Select-Object -Last 2
''
& ipconfig /flushdns | Where-Object { $_ -match '\S' }
''
if ($static.Count) { "Static settings to check after the restart (see $backup):"; $static | ForEach-Object { Get-NetIPAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { "  $($_.InterfaceAlias): $($_.IPAddress)/$($_.PrefixLength)" } } }
if ($Restart) {
  & shutdown.exe /r /t 60 /c "HostPilot: restarting in 1 minute to finish a network reset." /d p:4:1
  'The computer will restart in 1 minute.'
} else { 'Done. Restart the computer to finish the reset.' }
