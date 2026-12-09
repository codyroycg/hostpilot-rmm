# name: Running services
# category: Inventory
# description: Every running service, with third-party (non-Microsoft) services listed first together with their vendor, account and program path
# timeout: 120
function Get-ExePath([string]$cmd) {
  if (-not $cmd) { return $null }
  $cmd = [Environment]::ExpandEnvironmentVariables($cmd.Trim())
  if ($cmd.StartsWith('"')) { $end = $cmd.IndexOf('"', 1); if ($end -gt 1) { return $cmd.Substring(1, $end - 1) } }
  $m = [regex]::Match($cmd, '^(.+?\.(exe|com|bat|cmd))(\s|$)', 'IgnoreCase')
  if ($m.Success) { return $m.Groups[1].Value }
  return ($cmd -split ' ')[0]
}
$svc = Get-CimInstance Win32_Service -Filter "State='Running'" | ForEach-Object {
  $path = Get-ExePath $_.PathName
  $vi = if ($path -and (Test-Path -LiteralPath $path)) { (Get-Item -LiteralPath $path -ErrorAction SilentlyContinue).VersionInfo }
  [pscustomobject]@{
    Name    = $_.Name
    Display = $_.DisplayName
    Start   = $_.StartMode
    Account = $_.StartName
    PID     = $_.ProcessId
    Vendor  = $(if ($vi) { $vi.CompanyName } else { '' })
    Path    = $path
  }
}
$third = @($svc | Where-Object { $_.Vendor -notmatch 'Microsoft' })
$ms = @($svc | Where-Object { $_.Vendor -match 'Microsoft' })
"$(@($svc).Count) services running: $($third.Count) third-party, $($ms.Count) from Microsoft."
''
'=== Third-party services ==='
$third | Sort-Object Vendor, Display | Select-Object Display, Name, Vendor, Start, Account, Path | Format-Table -AutoSize -Wrap | Out-String -Width 240
'=== Microsoft services ==='
$ms | Sort-Object Display | Select-Object Display, Name, Start, Account, PID | Format-Table -AutoSize | Out-String -Width 200
