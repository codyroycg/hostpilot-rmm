# name: BitLocker recovery key backup status
# category: Security
# description: For each BitLocker volume, lists the recovery-password protectors and whether Windows recorded a backup of each to Active Directory or Entra ID (Azure AD). Keys are NOT shown unless ShowKeys is set to yes. Set Backup to yes to back the keys up to AD / Entra ID now.
# timeout: 180
# Settings: change here, or add script parameters with the same names
if (-not $ShowKeys) { $ShowKeys = 'no' }
if (-not $Backup) { $Backup = 'no' }
$ShowKeys = "$ShowKeys" -match '^(1|y|yes|true|on)$'
$Backup = "$Backup" -match '^(1|y|yes|true|on)$'
$vols = @(Get-BitLockerVolume -ErrorAction SilentlyContinue)
if (-not $vols.Count) { 'BitLocker is not available on this computer (Home edition or the feature is missing).'; exit 0 }
$cs = Get-CimInstance Win32_ComputerSystem
$ds = (& dsregcmd.exe /status 2>$null) -join "`n"
$aad = $ds -match 'AzureAdJoined\s*:\s*YES'
"Joined to: $(if ($cs.PartOfDomain) { "Active Directory ($($cs.Domain))" } else { 'no AD domain' })$(if ($aad) { ', Entra ID (Azure AD)' })"
$pol = Get-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\FVE' -ErrorAction SilentlyContinue
if ($pol) { "Policy: back up to AD for OS drives = $(if ($pol.OSActiveDirectoryBackup -eq 1) { 'yes' } else { 'not set' }); required before enabling = $(if ($pol.OSRequireActiveDirectoryBackup -eq 1) { 'yes' } else { 'no' })" }
''
# Backup events carry the protector ID, so match on that (works on any Windows language)
# (784 = backed up to Active Directory, 845 = backed up to Entra ID; the message text is a fallback for other IDs)
$events = @(Get-WinEvent -LogName 'Microsoft-Windows-BitLocker/BitLocker Management' -MaxEvents 3000 -ErrorAction SilentlyContinue |
  Where-Object { $_.Level -ne 2 -and ($_.Id -in 784, 845 -or "$($_.Message)" -match 'backed up|sauvegard|gesichert|respald|copia de seguridad') })
$missing = 0
foreach ($v in $vols) {
  "=== $($v.MountPoint)  $($v.VolumeType), $($v.VolumeStatus), protection $($v.ProtectionStatus), $($v.EncryptionPercentage)% encrypted ==="
  $rp = @($v.KeyProtector | Where-Object { $_.KeyProtectorType -eq 'RecoveryPassword' })
  "  Protectors: $(($v.KeyProtector | ForEach-Object { $_.KeyProtectorType }) -join ', ')"
  if (-not $rp.Count) {
    if ($v.ProtectionStatus -eq 'On') { '  WARNING: no recovery password protector. If the TPM or PIN fails there is no way back in.'; $missing++ }
    continue
  }
  foreach ($k in $rp) {
    $id = $k.KeyProtectorId.Trim('{}')
    $ok = @($events | Where-Object { $_.ToXml() -match [regex]::Escape($id) })
    "  Recovery password $($k.KeyProtectorId)"
    if ($ok.Count) {
      $last = $ok | Sort-Object TimeCreated -Descending | Select-Object -First 1
      "    Backup recorded: yes, $($last.TimeCreated.ToString('yyyy-MM-dd HH:mm')) (event $($last.Id)): $((("$($last.Message)" -split "`n")[0]).Trim())"
    } else {
      "    Backup recorded: NO record found in the BitLocker event log (it may have been backed up before the log's oldest entry, or to a different system such as MBAM/RMM)."
      $missing++
    }
    if ($ShowKeys) { "    Recovery key: $($k.RecoveryPassword)" }
    if ($Backup) {
      if ($cs.PartOfDomain) {
        try { Backup-BitLockerKeyProtector -MountPoint $v.MountPoint -KeyProtectorId $k.KeyProtectorId -ErrorAction Stop | Out-Null; '    Backed up to Active Directory now.' }
        catch { "    AD backup failed: $($_.Exception.Message)" }
      }
      if ($aad) {
        try { BackupToAAD-BitLockerKeyProtector -MountPoint $v.MountPoint -KeyProtectorId $k.KeyProtectorId -ErrorAction Stop | Out-Null; '    Backed up to Entra ID now.' }
        catch { "    Entra ID backup failed: $($_.Exception.Message)" }
      }
      if (-not $cs.PartOfDomain -and -not $aad) { '    Not joined to AD or Entra ID, so there is nowhere to back up to automatically.' }
    }
  }
  ''
}
if ($ShowKeys) { 'Recovery keys were shown because ShowKeys is set. Treat this job output as sensitive.' }
if ($missing) { "$missing protector(s) without a recorded backup. Store the key somewhere safe, or run again with Backup set to yes." }
else { 'Every recovery password has a recorded backup.' }
