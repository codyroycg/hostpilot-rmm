# name: TPM, Secure Boot and Windows 11 readiness
# category: Hardware
# description: Checks the Windows 11 requirements (TPM 2.0, UEFI, Secure Boot, CPU, 4 GB RAM, 64 GB disk), shows TPM and Secure Boot state, and Microsoft's own upgrade-compatibility verdict when Windows has recorded one
# timeout: 120
$res = @()
function Add-Check($name, $pass, $detail) { $script:res += [pscustomobject]@{ Check = $name; Result = $(if ($pass -eq $true) { 'PASS' } elseif ($pass -eq $false) { 'FAIL' } else { 'CHECK' }); Detail = $detail } }
$os = Get-CimInstance Win32_OperatingSystem
$cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
"Current OS: $($os.Caption) $($cv.DisplayVersion) (build $($cv.CurrentBuild).$($cv.UBR))"
if ([int]$cv.CurrentBuild -ge 22000) { 'This computer is already running Windows 11.' }
''
# TPM
try {
  $tpm = Get-CimInstance -Namespace root\cimv2\Security\MicrosoftTpm -ClassName Win32_Tpm -ErrorAction Stop
  $spec = if ($tpm) { ("$($tpm.SpecVersion)" -split ',')[0].Trim() } else { '' }
  if (-not $tpm) { Add-Check 'TPM 2.0' $false 'no TPM found (it may be turned off in the firmware setup)' }
  else { Add-Check 'TPM 2.0' ([version]$spec -ge [version]'2.0') ("version $spec, maker $($tpm.ManufacturerIdTxt), enabled $($tpm.IsEnabled_InitialValue), activated $($tpm.IsActivated_InitialValue)") }
} catch { Add-Check 'TPM 2.0' $false "could not read the TPM: $($_.Exception.Message)" }
# firmware and Secure Boot
$fw = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control' -Name PEFirmwareType -ErrorAction SilentlyContinue).PEFirmwareType
if ($env:firmware_type -eq 'UEFI') { $fw = 2 } elseif ($env:firmware_type -eq 'Legacy') { $fw = 1 }
Add-Check 'UEFI firmware' ($fw -eq 2) $(if ($fw -eq 2) { 'UEFI' } elseif ($fw -eq 1) { 'legacy BIOS mode (disk must be converted to GPT with mbr2gpt first)' } else { 'unknown' })
try { $sb = Confirm-SecureBootUEFI -ErrorAction Stop; Add-Check 'Secure Boot' $sb $(if ($sb) { 'on' } else { 'supported but turned OFF in the firmware' }) }
catch { Add-Check 'Secure Boot' $false 'not supported or not in UEFI mode' }
# CPU
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$name = $cpu.Name.Trim()
$cpuOk = $null; $note = 'compare with Microsoft''s supported CPU list'
if ($name -match 'Core\(TM\) Ultra|Core Ultra') { $cpuOk = $true; $note = 'Intel Core Ultra' }
elseif ($name -match 'i[3579]-(\d{4,5})') { $g = $Matches[1]; $gen = if ($g.Length -eq 5) { [int]$g.Substring(0, 2) } else { [int]$g.Substring(0, 1) }; $cpuOk = $gen -ge 8; $note = "Intel Core generation $gen (8th gen or newer needed)" }
elseif ($name -match 'Ryzen \d+ (PRO )?(\d)\d{3}') { $gen = [int]$Matches[2]; $cpuOk = $(if ($gen -ge 3) { $true } elseif ($gen -le 1) { $false } else { $null }); $note = "AMD Ryzen $($gen)000 series (Zen+ / 2000 series or newer needed; some 2000 APUs are not supported)" }
Add-Check 'Processor' $cpuOk "$name - $note"
Add-Check '64-bit, 2+ cores, 1 GHz+' (($cpu.AddressWidth -eq 64) -and ($cpu.NumberOfCores -ge 2) -and ($cpu.MaxClockSpeed -ge 1000)) ("{0}-bit, {1} cores, {2} MHz" -f $cpu.AddressWidth, $cpu.NumberOfCores, $cpu.MaxClockSpeed)
$ram = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB
Add-Check 'Memory 4 GB+' ($ram -ge 3.8) ("{0:N1} GB" -f $ram)
$sys = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'"
Add-Check 'System disk 64 GB+' ($sys.Size / 1GB -ge 64) ("{0:N0} GB" -f ($sys.Size / 1GB))
$res | Format-Table -AutoSize -Wrap | Out-String -Width 220
$ind = Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\TargetVersionUpgradeExperienceIndicators' -ErrorAction SilentlyContinue
if ($ind) {
  "=== Windows' own upgrade assessment ==="
  foreach ($k in $ind) {
    $p = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction SilentlyContinue
    if ($p.UpgEx) { "{0,-10} {1,-7} {2}" -f $k.PSChildName, $p.UpgEx, $(if ($p.RedReason -and $p.RedReason -ne 'None') { "blocked by: $($p.RedReason)" } else { '' }) }
  }
  '(Green = can upgrade, Yellow = warnings, Red = blocked.)'
}
$fail = @($res | Where-Object { $_.Result -eq 'FAIL' })
''
if ($fail.Count) { "Result: NOT ready for Windows 11 ($($fail.Check -join ', '))." } else { 'Result: meets the Windows 11 requirements checked here.' }
