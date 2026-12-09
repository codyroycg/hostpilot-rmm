# name: Microsoft 365 / Office version and channel
# category: Inventory
# description: Installed Office / Microsoft 365 apps, version, 32/64-bit, update channel (and whether a policy sets it), whether automatic updates are on, and the Microsoft 365 accounts signed in to Office
# timeout: 60
$channels = @{
  '492350f6-3a01-4f97-b9c0-c7c6ddf67d60' = 'Current Channel'
  '64256afe-f5d9-4f86-8936-8840a6a4f5be' = 'Current Channel (Preview)'
  '55336b82-a18d-4dd6-b5f6-9e5095c314a6' = 'Monthly Enterprise Channel'
  '7ffbc6bf-bc32-4f92-8982-f9dd17fd3114' = 'Semi-Annual Enterprise Channel'
  'b8f9b850-328d-4355-9145-c59439a0c4cf' = 'Semi-Annual Enterprise Channel (Preview)'
  '5440fd1f-7ecb-4221-8110-145efaa6372f' = 'Beta Channel'
  'f2e724c1-748f-4b47-8fb8-8e0d210e9208' = 'Office LTSC 2019 (volume)'
  '5030841d-c919-4594-8d2d-84ae4f96e58e' = 'Office LTSC 2021 (volume)'
  '7983bac0-e531-40cf-be00-fd24fe66619c' = 'Office LTSC 2024 (volume)'
}
function Get-Channel($url) {
  if (-not $url) { return $null }
  $g = [regex]::Match($url, '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}').Value.ToLower()
  if ($channels[$g]) { $channels[$g] } else { $url }
}
$c2r = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Office\ClickToRun\Configuration' -ErrorAction SilentlyContinue
if ($c2r) {
  '=== Click-to-Run Office (Microsoft 365 / 2016 and later) ==='
  "Products:         $($c2r.ProductReleaseIds)"
  "Version:          $($c2r.VersionToReport)"
  "Architecture:     $($c2r.Platform)"
  $chan = if ($c2r.UpdateChannel) { $c2r.UpdateChannel } else { $c2r.CDNBaseUrl }
  "Update channel:   $(Get-Channel $chan)"
  $pol = Get-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\office\16.0\common\officeupdate' -ErrorAction SilentlyContinue
  if ($pol.updatebranch) { "Channel policy:   $($pol.updatebranch) (set by Group Policy / Intune)" }
  if ($pol.updatepath) { "Update source:    $($pol.updatepath) (policy)" }
  elseif ($c2r.UpdateUrl) { "Update source:    $($c2r.UpdateUrl)" }
  $upd = if ($pol -and $null -ne $pol.enableautomaticupdates) { $pol.enableautomaticupdates } else { $c2r.UpdatesEnabled }
  "Automatic updates: $(if ("$upd" -match '^(0|False)$') { 'OFF' } else { 'on' })"
  if ($c2r.SharedComputerLicensing -eq '1') { 'Shared computer activation: on (RDS / shared PCs)' }
  ''
}
'=== Office products in Programs and Features ==='
$keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
$apps = Get-ItemProperty $keys -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -match '^(Microsoft (Office|365|Project|Visio|Access|Outlook|Teams)|Office 16 Click-to-Run)' -and -not $_.SystemComponent -and $_.DisplayName -notmatch 'Language|MUI|Proofing|Components|Licensing' } |
  Sort-Object DisplayName -Unique | Select-Object DisplayName, DisplayVersion
if ($apps) { $apps | Format-Table -AutoSize | Out-String -Width 200 } else { 'No Office products found.'; '' }
if (-not $c2r -and $apps) { 'This looks like an MSI (volume) install of an older Office version, which uses Windows Update for patches.'; '' }

'=== Accounts signed in to Office (signed-in users only) ==='
$found = $false
foreach ($k in Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^S-1-5-21-[\d-]+$' }) {
  $user = try { (New-Object Security.Principal.SecurityIdentifier $k.PSChildName).Translate([Security.Principal.NTAccount]).Value } catch { $k.PSChildName }
  Get-ChildItem "Registry::HKEY_USERS\$($k.PSChildName)\Software\Microsoft\Office\16.0\Common\Identity\Identities" -ErrorAction SilentlyContinue | ForEach-Object {
    $i = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
    if ($i.EmailAddress) { "{0,-30} {1} ({2})" -f $user, $i.EmailAddress, $(if ($i.ProviderId -match 'AD') { 'work/school' } else { $i.ProviderId }); $found = $true }
  }
}
if (-not $found) { 'None found.' }
