# name: Serial number, model and BIOS
# category: Inventory
# description: Manufacturer, model, serial number, chassis type, BIOS/UEFI version and date, motherboard, CPU and every memory module (for warranty lookups and asset records)
# timeout: 60
$cs = Get-CimInstance Win32_ComputerSystem
$bios = Get-CimInstance Win32_BIOS
$prod = Get-CimInstance Win32_ComputerSystemProduct
$board = Get-CimInstance Win32_BaseBoard
$enc = Get-CimInstance Win32_SystemEnclosure
$chassis = @{ 3 = 'Desktop'; 4 = 'Low-profile desktop'; 5 = 'Pizza box'; 6 = 'Mini tower'; 7 = 'Tower'; 8 = 'Portable'; 9 = 'Laptop'; 10 = 'Notebook'
  11 = 'Handheld'; 12 = 'Docking station'; 13 = 'All-in-one'; 14 = 'Sub-notebook'; 15 = 'Space-saving'; 16 = 'Lunch box'; 17 = 'Server chassis'
  23 = 'Rack mount'; 24 = 'Sealed-case PC'; 30 = 'Tablet'; 31 = 'Convertible'; 32 = 'Detachable'; 35 = 'Mini PC'; 36 = 'Stick PC' }
$fw = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control' -Name PEFirmwareType -ErrorAction SilentlyContinue).PEFirmwareType
if ($env:firmware_type -eq 'UEFI') { $fw = 2 } elseif ($env:firmware_type -eq 'Legacy') { $fw = 1 }
function Write-Field($k, $v) { "{0,-18} {1}" -f $k, $v }
Write-Field -k 'Manufacturer' $cs.Manufacturer
Write-Field -k 'Model' $cs.Model
if ($cs.SystemFamily) { Write-Field -k 'Family' $cs.SystemFamily }
if ($cs.SystemSKUNumber) { Write-Field -k 'SKU / type' $cs.SystemSKUNumber }
Write-Field -k 'Serial number' $bios.SerialNumber
if ($enc.SMBIOSAssetTag -and $enc.SMBIOSAssetTag -notmatch '^\s*$|No Asset|Default') { Write-Field -k 'Asset tag' $enc.SMBIOSAssetTag }
Write-Field -k 'Chassis' (($enc.ChassisTypes | ForEach-Object { if ($chassis[[int]$_]) { $chassis[[int]$_] } else { "type $_" } }) -join ', ')
Write-Field -k 'UUID' $prod.UUID
''
Write-Field -k 'BIOS vendor' $bios.Manufacturer
Write-Field -k 'BIOS version' $bios.SMBIOSBIOSVersion
if ($bios.ReleaseDate) { Write-Field -k 'BIOS date' ("{0} ({1} years old)" -f $bios.ReleaseDate.ToString('yyyy-MM-dd'), [math]::Round(((Get-Date) - $bios.ReleaseDate).TotalDays / 365, 1)) }
Write-Field -k 'Firmware mode' $(switch ($fw) { 1 { 'Legacy BIOS' } 2 { 'UEFI' } default { 'unknown' } })
Write-Field -k 'Motherboard' ("{0} {1} (serial {2})" -f $board.Manufacturer, $board.Product, $board.SerialNumber)
''
Get-CimInstance Win32_Processor | ForEach-Object { Write-Field -k 'CPU' ("{0} ({1} cores, {2} threads)" -f $_.Name.Trim(), $_.NumberOfCores, $_.NumberOfLogicalProcessors) }
$slots = (Get-CimInstance Win32_PhysicalMemoryArray -ErrorAction SilentlyContinue | Measure-Object MemoryDevices -Sum).Sum
$mods = @(Get-CimInstance Win32_PhysicalMemory -ErrorAction SilentlyContinue)
Write-Field -k 'Memory' ("{0:N0} GB in {1} module(s){2}" -f ($cs.TotalPhysicalMemory / 1GB), $mods.Count, $(if ($slots) { ", $slots slot(s)" } else { '' }))
''
'=== Memory modules ==='
$mods | ForEach-Object {
  [pscustomobject]@{
    Slot   = $_.DeviceLocator
    SizeGB = [math]::Round($_.Capacity / 1GB)
    MHz    = $_.ConfiguredClockSpeed
    Maker  = $_.Manufacturer
    Part   = "$($_.PartNumber)".Trim()
    Serial = $_.SerialNumber
  }
} | Format-Table -AutoSize | Out-String -Width 200
