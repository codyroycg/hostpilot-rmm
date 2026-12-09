# name: Remote Desktop status (enable / disable)
# category: Security
# description: Shows whether Remote Desktop is on, its port, Network Level Authentication, firewall rules and allowed users. Reports only, unless Action is set to Enable (turns RDP on with NLA and opens the firewall) or Disable (turns RDP off and closes the firewall rules).
# timeout: 120
# Settings: change here, or add a script parameter with the same name: Report, Enable or Disable
if (-not $Action) { $Action = 'Report' }
$Action = "$Action".Trim().ToLower()
if ($Action -notin 'report', 'enable', 'disable') { "Unknown Action '$Action'. Use Report, Enable or Disable."; exit 1 }
$ts = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
$tcp = "$ts\WinStations\RDP-Tcp"
$pol = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services'
$fwGroup = '@FirewallAPI.dll,-28752'   # "Remote Desktop" rule group, same on every language
$edition = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').EditionID
if ($edition -like 'Core*') { "This is a Home edition of Windows ($edition), which cannot accept Remote Desktop connections."; exit 0 }

function Show-Status {
  $deny = (Get-ItemProperty $ts -ErrorAction SilentlyContinue).fDenyTSConnections
  $pdeny = (Get-ItemProperty $pol -ErrorAction SilentlyContinue).fDenyTSConnections
  $t = Get-ItemProperty $tcp -ErrorAction SilentlyContinue
  "Remote Desktop:     $(if ($deny -eq 0) { 'ENABLED' } else { 'disabled' })"
  if ($null -ne $pdeny) { "Policy override:    Group Policy forces RDP $(if ($pdeny -eq 0) { 'ON' } else { 'OFF' }) (local changes will not stick)" }
  "Port:               $($t.PortNumber)"
  "NLA required:       $(if ($t.UserAuthentication -eq 1) { 'yes' } else { 'NO (less secure)' })"
  $svc = Get-Service TermService -ErrorAction SilentlyContinue
  "Service:            $($svc.Status) (start type $($svc.StartType))"
  $rules = @(Get-NetFirewallRule -Group $fwGroup -ErrorAction SilentlyContinue | Where-Object { $_.Direction -eq 'Inbound' })
  "Firewall rules:     $(@($rules | Where-Object { $_.Enabled -eq 'True' }).Count) of $($rules.Count) enabled"
  $m = @(Get-LocalGroupMember -SID 'S-1-5-32-555' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  "Remote Desktop Users group: $(if ($m.Count) { $m -join ', ' } else { '(empty; Administrators can always connect)' })"
  $listen = Get-NetTCPConnection -State Listen -LocalPort $t.PortNumber -ErrorAction SilentlyContinue | Select-Object -First 1
  "Listening now:      $(if ($listen) { 'yes' } else { 'no' })"
}

if ($Action -eq 'enable') {
  Set-ItemProperty $ts -Name fDenyTSConnections -Value 0 -Type DWord
  Set-ItemProperty $tcp -Name UserAuthentication -Value 1 -Type DWord
  Enable-NetFirewallRule -Group $fwGroup -ErrorAction SilentlyContinue
  Set-Service TermService -StartupType Manual -ErrorAction SilentlyContinue
  Start-Service TermService -ErrorAction SilentlyContinue
  'Remote Desktop has been ENABLED (with Network Level Authentication) and its firewall rules opened.'
  ''
} elseif ($Action -eq 'disable') {
  Set-ItemProperty $ts -Name fDenyTSConnections -Value 1 -Type DWord
  Disable-NetFirewallRule -Group $fwGroup -ErrorAction SilentlyContinue
  'Remote Desktop has been DISABLED and its firewall rules closed. Sessions already connected stay open until they sign out.'
  ''
} else { '(Report only. Set Action to Enable or Disable to change it.)'; '' }
Show-Status
