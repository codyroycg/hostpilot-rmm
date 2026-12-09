# name: Antivirus and security products
# category: Security
# description: Antivirus, antispyware and firewall products registered with Windows Security Center, whether each is on and up to date, plus Microsoft Defender's own state. Fails when no active, up-to-date antivirus is found.
# timeout: 60
function Get-State([uint32]$s) {
  $h = '{0:X6}' -f $s
  $on = switch ($h.Substring(2, 2)) { '10' { 'ON' } '11' { 'ON' } '00' { 'off' } '01' { 'snoozed' } default { "? ($($h.Substring(2,2)))" } }
  $upd = if ($h.Substring(4, 2) -eq '00') { 'up to date' } else { 'OUT OF DATE' }
  [pscustomobject]@{ On = $on; Signatures = $upd }
}
$ok = $false
$isServer = (Get-CimInstance Win32_OperatingSystem).ProductType -ne 1
foreach ($cls in 'AntiVirusProduct', 'AntiSpywareProduct', 'FirewallProduct') {
  $items = @(Get-CimInstance -Namespace root\SecurityCenter2 -ClassName $cls -ErrorAction SilentlyContinue)
  if (-not $items.Count) { continue }
  "=== $cls ==="
  $items | ForEach-Object {
    $st = Get-State $_.productState
    if ($cls -eq 'AntiVirusProduct' -and $st.On -eq 'ON' -and $st.Signatures -eq 'up to date') { $ok = $true }
    [pscustomobject]@{
      Product    = $_.displayName
      State      = $st.On
      Signatures = $(if ($cls -eq 'FirewallProduct') { '' } else { $st.Signatures })
      Updated    = $_.timestamp
      Program    = $_.pathToSignedProductExe
    }
  } | Format-Table -AutoSize -Wrap | Out-String -Width 220
}
if ($isServer) { 'Windows Server has no Security Center, so third-party products are not listed above. Checking Defender only.'; '' }
'=== Microsoft Defender ==='
try {
  $d = Get-MpComputerStatus -ErrorAction Stop
  "Running mode:       $($d.AMRunningMode)"
  "Real-time:          $($d.RealTimeProtectionEnabled)"
  "Tamper protection:  $($d.IsTamperProtected)"
  "Signatures:         $($d.AntivirusSignatureVersion), $($d.AntivirusSignatureAge) day(s) old"
  "Last quick scan:    $(if ($d.QuickScanEndTime) { $d.QuickScanEndTime.ToString('yyyy-MM-dd HH:mm') } else { 'never' })"
  if ($isServer -and $d.RealTimeProtectionEnabled -and $d.AntivirusSignatureAge -le 7) { $ok = $true }
} catch { 'Defender is not installed or not available.' }
''
if ($ok) { 'Result: an active, up-to-date antivirus is present.' }
elseif ($isServer) { 'Result: Defender is not active and up to date. If another antivirus is installed on this server, check it in its own console.'; exit 1 }
else { 'Result: WARNING - no active, up-to-date antivirus found.'; exit 1 }
