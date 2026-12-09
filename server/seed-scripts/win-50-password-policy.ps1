# name: Password and lockout policy
# category: Security
# description: The effective local password policy (length, complexity, age, history) and account lockout settings, with warnings for weak values; also checks the Guest account and automatic sign-in
# timeout: 60
$cfg = Join-Path $env:TEMP ("hp-secpol-{0}.inf" -f [guid]::NewGuid().ToString('N'))
secedit /export /cfg $cfg /areas SECURITYPOLICY /quiet | Out-Null
$v = @{}
if (Test-Path $cfg) {
  Get-Content $cfg | ForEach-Object { if ($_ -match '^\s*(\w+)\s*=\s*(.*)$') { $v[$Matches[1]] = $Matches[2].Trim() } }
  Remove-Item $cfg -Force -ErrorAction SilentlyContinue
} else { 'Could not export the security policy (secedit failed).'; exit 1 }
$warn = @()
function Write-Setting($label, $value, $bad, $tip) {
  "{0,-34} {1}{2}" -f $label, $value, $(if ($bad) { "   <- $tip" } else { '' })
  if ($bad) { $script:warn += "$label - $tip" }
}
$cs = Get-CimInstance Win32_ComputerSystem
if ($cs.PartOfDomain) { "Domain member ($($cs.Domain)): these are the LOCAL account rules. Domain accounts follow the domain's policy."; '' }
'=== Passwords ==='
$len = [int]$v.MinimumPasswordLength
Write-Setting 'Minimum length' $len ($len -lt 8) 'shorter than 8 characters'
Write-Setting 'Must meet complexity rules' $(if ($v.PasswordComplexity -eq '1') { 'yes' } else { 'no' }) ($v.PasswordComplexity -ne '1') 'complexity is off'
Write-Setting 'Remembered previous passwords' $v.PasswordHistorySize $false ''
$max = [int]$v.MaximumPasswordAge
Write-Setting 'Maximum age (days)' $(if ($max -le 0 -or $max -ge 999) { 'never expires' } else { $max }) $false ''
Write-Setting 'Minimum age (days)' $v.MinimumPasswordAge $false ''
Write-Setting 'Reversible encryption' $(if ($v.ClearTextPassword -eq '1') { 'ON' } else { 'off' }) ($v.ClearTextPassword -eq '1') 'passwords stored reversibly'
''
'=== Account lockout ==='
$th = [int]$v.LockoutBadCount
Write-Setting 'Lock after failed attempts' $(if ($th -eq 0) { 'never' } else { $th }) ($th -eq 0) 'no lockout: password guessing is unlimited'
if ($th -gt 0) {
  Write-Setting 'Lockout duration (minutes)' $v.LockoutDuration $false ''
  Write-Setting 'Reset counter after (minutes)' $v.ResetLockoutCount $false ''
}
''
'=== Accounts ==='
$guest = Get-CimInstance Win32_UserAccount -Filter "LocalAccount=True" | Where-Object { $_.SID -like '*-501' }
if ($guest) { Write-Setting "Guest account ($($guest.Name))" $(if ($guest.Disabled) { 'disabled' } else { 'ENABLED' }) (-not $guest.Disabled) 'Guest account is enabled' }
$wl = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -ErrorAction SilentlyContinue
$auto = $wl.AutoAdminLogon -eq '1'
Write-Setting 'Automatic sign-in' $(if ($auto) { "ON (as $($wl.DefaultUserName))" } else { 'off' }) $auto 'a user signs in automatically'
if ($null -ne $wl.DefaultPassword) { Write-Setting 'Stored sign-in password' 'present in the registry (not shown)' $true 'plain-text password stored in Winlogon' }
''
if ($warn.Count) { "$($warn.Count) setting(s) to review:"; $warn | ForEach-Object { "  - $_" } } else { 'No weak settings found.' }
