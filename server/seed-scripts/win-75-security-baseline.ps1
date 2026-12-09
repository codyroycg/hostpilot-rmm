# name: Security settings quick audit
# category: Security
# description: Checks about 20 common hardening settings (UAC, LSA protection, Credential Guard, WDigest, SMB signing and SMB1, LLMNR, NetBIOS, AutoRun, Guest, firewall, Defender, BitLocker, Secure Boot, PowerShell 2.0, LAPS, RDP NLA, auto sign-in) and rates each PASS / WARN. Report only.
# timeout: 180
$res = New-Object System.Collections.Generic.List[object]
function Add-Result($area, $ok, $detail, [switch]$Info) { $res.Add([pscustomobject]@{ Result = $(if ($Info) { 'INFO' } elseif ($ok) { 'PASS' } else { 'WARN' }); Check = $area; Detail = $detail }) }
function Get-Reg($path, $name) { try { (Get-ItemProperty -Path $path -Name $name -ErrorAction Stop).$name } catch { $null } }
$sys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
$lsa = 'HKLM:\SYSTEM\CurrentControlSet\Control\Lsa'

$lua = Get-Reg $sys 'EnableLUA'
Add-Result 'UAC enabled' ($lua -ne 0) $(if ($lua -eq 0) { 'UAC is OFF' } else { 'on' })
$cp = Get-Reg $sys 'ConsentPromptBehaviorAdmin'
Add-Result 'UAC prompts admins' ($cp -ne 0) $(if ($cp -eq 0) { 'admins are elevated silently' } else { "level $cp" })
$ppl = Get-Reg $lsa 'RunAsPPL'
Add-Result 'LSA protection (RunAsPPL)' ($ppl -in 1, 2) $(if ($ppl -in 1, 2) { 'on' } else { 'off: credential theft tools can read LSASS' })
try { $dg = Get-CimInstance -Namespace root\Microsoft\Windows\DeviceGuard -ClassName Win32_DeviceGuard -ErrorAction Stop
  Add-Result 'Credential Guard' (@($dg.SecurityServicesRunning) -contains 1) $(if (@($dg.SecurityServicesRunning) -contains 1) { 'running' } else { 'not running' }) } catch { Add-Result 'Credential Guard' $false 'not available' -Info }
$wd = Get-Reg 'HKLM:\SYSTEM\CurrentControlSet\Control\SecurityProviders\WDigest' 'UseLogonCredential'
Add-Result 'WDigest plain-text passwords' ($wd -ne 1) $(if ($wd -eq 1) { 'ON: passwords kept in memory in plain text' } else { 'off' })
$lm = Get-Reg $lsa 'LmCompatibilityLevel'
Add-Result 'NTLM level (LmCompatibilityLevel)' ($null -eq $lm -or $lm -ge 3) $(if ($null -eq $lm) { 'default (NTLMv2 only)' } else { "level $lm" })
try { $smb = Get-SmbServerConfiguration -ErrorAction Stop
  Add-Result 'SMB1 server off' (-not $smb.EnableSMB1Protocol) $(if ($smb.EnableSMB1Protocol) { 'SMB1 is ENABLED' } else { 'off' })
  Add-Result 'SMB signing required (server)' $smb.RequireSecuritySignature $(if ($smb.RequireSecuritySignature) { 'required' } else { 'not required (relay attacks possible)' })
} catch { }
$llmnr = Get-Reg 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\DNSClient' 'EnableMulticast'
Add-Result 'LLMNR disabled' ($llmnr -eq 0) $(if ($llmnr -eq 0) { 'off' } else { 'on (name poisoning risk)' })
$nb = @(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=True' | Where-Object { $_.TcpipNetbiosOptions -ne 2 })
Add-Result 'NetBIOS over TCP/IP off' ($nb.Count -eq 0) $(if ($nb.Count) { "on for $($nb.Count) adapter(s)" } else { 'off' })
$ar = Get-Reg 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Explorer' 'NoDriveTypeAutoRun'
Add-Result 'AutoRun disabled' ($ar -eq 255) $(if ($ar -eq 255) { 'off for all drives' } elseif ($null -eq $ar) { 'not set by policy' } else { "partly ($ar)" })
$guest = Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=True' | Where-Object { $_.SID -like '*-501' }
if ($guest) { Add-Result 'Guest account disabled' $guest.Disabled $(if ($guest.Disabled) { 'disabled' } else { 'ENABLED' }) }
$adm = Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=True' | Where-Object { $_.SID -like '*-500' }
if ($adm) { Add-Result 'Built-in Administrator' $true $(if ($adm.Disabled) { 'disabled' } else { "enabled (name: $($adm.Name))" }) -Info }
$fw = @(Get-NetFirewallProfile -ErrorAction SilentlyContinue | Where-Object { -not $_.Enabled })
Add-Result 'Firewall on (all profiles)' ($fw.Count -eq 0) $(if ($fw.Count) { "OFF for: $(($fw.Name) -join ', ')" } else { 'on' })
try { $mp = Get-MpComputerStatus -ErrorAction Stop
  Add-Result 'Defender real-time protection' $mp.RealTimeProtectionEnabled "real-time $($mp.RealTimeProtectionEnabled), signatures $($mp.AntivirusSignatureAge) day(s) old, mode $($mp.AMRunningMode)"
  Add-Result 'Defender tamper protection' $mp.IsTamperProtected "$($mp.IsTamperProtected)"
} catch { Add-Result 'Defender' $true 'not available (another antivirus may be installed)' -Info }
$bl = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction SilentlyContinue
if ($bl) { Add-Result 'BitLocker on system drive' ($bl.ProtectionStatus -eq 'On') "$($bl.VolumeStatus), protection $($bl.ProtectionStatus)" }
try { $sb = Confirm-SecureBootUEFI -ErrorAction Stop; Add-Result 'Secure Boot' $sb $(if ($sb) { 'on' } else { 'off' }) } catch { Add-Result 'Secure Boot' $false 'not supported / legacy BIOS' }
$ps2 = try { Get-WindowsOptionalFeature -Online -FeatureName MicrosoftWindowsPowerShellV2Root -ErrorAction Stop } catch { $null }
if ($ps2) { Add-Result 'PowerShell 2.0 removed' ($ps2.State -ne 'Enabled') "$($ps2.State)" }
$laps = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Policies\LAPS') -or (Test-Path 'HKLM:\SOFTWARE\Policies\Microsoft Services\AdmPwd') -or (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\LAPS')
Add-Result 'LAPS configured' $laps $(if ($laps) { 'policy present' } else { 'no LAPS policy: local admin password may be shared between PCs' })
$rdp = Get-Reg 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' 'fDenyTSConnections'
$nla = Get-Reg 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' 'UserAuthentication'
if ($rdp -eq 0) { Add-Result 'RDP requires NLA' ($nla -eq 1) $(if ($nla -eq 1) { 'RDP on, NLA on' } else { 'RDP on WITHOUT NLA' }) } else { Add-Result 'Remote Desktop' $true 'off' -Info }
$auto = Get-Reg 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' 'AutoAdminLogon'
Add-Result 'No automatic sign-in' ($auto -ne '1') $(if ($auto -eq '1') { 'automatic sign-in is ON' } else { 'off' })
$sp = Get-Reg 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' 'InactivityTimeoutSecs'
Add-Result 'Screen lock timeout' ($sp -gt 0 -and $sp -le 900) $(if ($sp) { "$sp s" } else { 'not set by policy' })

$res | Sort-Object @{ e = { @{ WARN = 0; PASS = 1; INFO = 2 }[$_.Result] } }, Check | Format-Table -AutoSize -Wrap | Out-String -Width 220
$w = @($res | Where-Object { $_.Result -eq 'WARN' }).Count
$p = @($res | Where-Object { $_.Result -eq 'PASS' }).Count
"Score: $p passed, $w to review."
