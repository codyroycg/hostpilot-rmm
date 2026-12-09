# name: Windows Update settings and source
# category: Patching
# description: Where this computer gets updates (Windows Update, WSUS or Intune/WUfB), deferral, pause and target-version policies, active hours, the state of the update services, and when it last searched for and installed updates
# timeout: 120
$cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
"Windows: $((Get-CimInstance Win32_OperatingSystem).Caption) $($cv.DisplayVersion), build $($cv.CurrentBuild).$($cv.UBR)"
''
'=== Update source ==='
$wu = Get-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate' -ErrorAction SilentlyContinue
$au = Get-ItemProperty 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' -ErrorAction SilentlyContinue
if ($au.UseWUServer -eq 1 -and $wu.WUServer) {
  "WSUS server:        $($wu.WUServer)"
  if ($wu.TargetGroup) { "WSUS target group:  $($wu.TargetGroup)" }
  if ($wu.DoNotConnectToWindowsUpdateInternetLocations -eq 1) { 'Internet Windows Update locations are blocked.' }
} else { 'Source:             Microsoft Windows Update (no WSUS server set)' }
try {
  $sm = New-Object -ComObject Microsoft.Update.ServiceManager
  $def = $sm.Services | Where-Object { $_.IsDefaultAUService } | Select-Object -First 1
  if ($def) { "Default service:    $($def.Name)" }
  if ($sm.Services | Where-Object { $_.ServiceID -eq '7971f918-a847-4430-9279-4a52d1efe18d' }) { 'Microsoft Update (updates for Office and other Microsoft products) is registered.' }
} catch { }
$mdm = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\PolicyManager\current\device\Update' -ErrorAction SilentlyContinue
if ($mdm) { 'Intune / MDM update policies are present (Windows Update for Business).' }
''
'=== Policies ==='
$opts = @{ 1 = 'disabled'; 2 = 'notify before download'; 3 = 'download, notify to install'; 4 = 'download and install on schedule'; 5 = 'local admin chooses'; 7 = 'download, notify to restart' }
$auMode = if ($au.NoAutoUpdate -eq 1) { 'automatic updates DISABLED by policy' } elseif ($au.AUOptions) { $opts[[int]$au.AUOptions] } else { 'not set (Windows default: automatic)' }
"Automatic updates:  $auMode"
if ($au.AUOptions -eq 4) { "Install schedule:   day $($au.ScheduledInstallDay) (0 = every day) at $($au.ScheduledInstallTime):00" }
$pairs = [ordered]@{
  'Feature update deferral (days)' = $(if ($null -ne $wu.DeferFeatureUpdatesPeriodInDays) { $wu.DeferFeatureUpdatesPeriodInDays } elseif ($mdm) { $mdm.DeferFeatureUpdatesPeriodInDays })
  'Quality update deferral (days)' = $(if ($null -ne $wu.DeferQualityUpdatesPeriodInDays) { $wu.DeferQualityUpdatesPeriodInDays } elseif ($mdm) { $mdm.DeferQualityUpdatesPeriodInDays })
  'Target version'                 = $(if ($wu.TargetReleaseVersion -eq 1) { "$($wu.ProductVersion) $($wu.TargetReleaseVersionInfo)".Trim() })
  'Driver updates excluded'        = $(if ($wu.ExcludeWUDriversInQualityUpdate -eq 1) { 'yes' })
  'No restart with users signed in' = $(if ($au.NoAutoRebootWithLoggedOnUsers -eq 1) { 'yes' })
  'Dual scan disabled'             = $(if ($wu.DisableDualScan -eq 1) { 'yes' })
}
foreach ($k in $pairs.Keys) { if ($null -ne $pairs[$k] -and "$($pairs[$k])" -ne '') { "{0,-34} {1}" -f $k, $pairs[$k] } }
$ux = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings' -ErrorAction SilentlyContinue
if ($ux.PauseUpdatesExpiryTime) {
  $exp = [datetime]$ux.PauseUpdatesExpiryTime
  if ($exp -gt (Get-Date)) { "Updates are PAUSED until $($exp.ToString('yyyy-MM-dd'))" }
}
if ($null -ne $ux.ActiveHoursStart) { "Active hours:       $($ux.ActiveHoursStart):00 - $($ux.ActiveHoursEnd):00 (no automatic restarts)" }
''
'=== Update services ==='
foreach ($n in 'wuauserv', 'UsoSvc', 'BITS', 'DoSvc', 'WaaSMedicSvc', 'TrustedInstaller', 'CryptSvc') {
  $s = Get-Service $n -ErrorAction SilentlyContinue
  if ($s) { "{0,-18} {1,-9} start: {2,-10} {3}" -f $n, $s.Status, $s.StartType, $s.DisplayName }
}
if ((Get-Service wuauserv -ErrorAction SilentlyContinue).StartType -eq 'Disabled') { 'WARNING: the Windows Update service is disabled, so no updates will install.' }
''
'=== Last activity ==='
try {
  $r = (New-Object -ComObject Microsoft.Update.AutoUpdate).Results
  "Last successful search:  $(if ($r.LastSearchSuccessDate) { ([datetime]$r.LastSearchSuccessDate).ToLocalTime().ToString('yyyy-MM-dd HH:mm') } else { 'never' })"
  "Last successful install: $(if ($r.LastInstallationSuccessDate) { ([datetime]$r.LastInstallationSuccessDate).ToLocalTime().ToString('yyyy-MM-dd HH:mm') } else { 'never' })"
} catch { "Could not read Windows Update status: $($_.Exception.Message)" }
