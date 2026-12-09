# name: TLS / SSL protocol settings (harden)
# category: Security
# description: Reports which SSL/TLS versions are enabled for Windows (SCHANNEL) and .NET, plus weak cipher suites. Changes nothing unless Apply is set to yes, which turns off SSL 2/3 and TLS 1.0/1.1, turns on TLS 1.2 and strong crypto for .NET (registry backed up first; restart needed). Old software that only speaks TLS 1.0 will stop working.
# timeout: 120
# Settings: change here, or add a script parameter with the same name
if (-not $Apply) { $Apply = 'no' }
$Apply = "$Apply" -match '^(1|y|yes|true|on)$'
$base = 'HKLM:\SYSTEM\CurrentControlSet\Control\SecurityProviders\SCHANNEL\Protocols'
$protos = 'SSL 2.0', 'SSL 3.0', 'TLS 1.0', 'TLS 1.1', 'TLS 1.2', 'TLS 1.3'
$build = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuild
function Show-Protocols {
  '=== SCHANNEL protocols (Windows, IIS, RDP, SQL client...) ==='
  foreach ($p in $protos) {
    $line = "{0,-8}" -f $p
    foreach ($side in 'Server', 'Client') {
      $k = Get-ItemProperty "$base\$p\$side" -ErrorAction SilentlyContinue
      $st = if (-not $k -or ($null -eq $k.Enabled -and $null -eq $k.DisabledByDefault)) { 'OS default' }
            elseif ($k.Enabled -eq 0) { 'DISABLED' } elseif ($k.DisabledByDefault -eq 1) { 'off by default' } else { 'ENABLED' }
      $line += "  {0}: {1,-15}" -f $side, $st
    }
    $line
  }
  "(OS default: SSL 2/3 are off on every supported Windows version. TLS 1.0/1.1 are still on by default on most builds, newer builds are phasing them out. This build: $build.)"
  ''
  '=== .NET Framework ==='
  foreach ($nk in 'HKLM:\SOFTWARE\Microsoft\.NETFramework\v4.0.30319', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\.NETFramework\v4.0.30319') {
    $v = Get-ItemProperty $nk -ErrorAction SilentlyContinue
    "{0,-6} SchUseStrongCrypto={1}  SystemDefaultTlsVersions={2}" -f $(if ($nk -match 'WOW6432') { '32-bit' } else { '64-bit' }), $(if ($null -ne $v.SchUseStrongCrypto) { $v.SchUseStrongCrypto } else { 'not set' }), $(if ($null -ne $v.SystemDefaultTlsVersions) { $v.SystemDefaultTlsVersions } else { 'not set' })
  }
}
Show-Protocols
''
'=== Weak cipher suites enabled ==='
if (Get-Command Get-TlsCipherSuite -ErrorAction SilentlyContinue) {
  $weak = @(Get-TlsCipherSuite | Where-Object { $_.Name -match 'RC4|3DES|_DES_|NULL|EXPORT|_MD5' })
  if ($weak.Count) { $weak | ForEach-Object { "  $($_.Name)" } } else { '  None.' }
} else { '  (cannot list cipher suites on this Windows version)' }
''
if (-not $Apply) { '(Report only. Set Apply to yes to disable SSL 2/3 and TLS 1.0/1.1.)'; exit 0 }

'=== Hardening ==='
$bdir = Join-Path $env:ProgramData 'HostPilot\Backups'
New-Item -ItemType Directory -Force -Path $bdir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
& reg.exe export 'HKLM\SYSTEM\CurrentControlSet\Control\SecurityProviders\SCHANNEL' (Join-Path $bdir "schannel-$stamp.reg") /y | Out-Null
& reg.exe export 'HKLM\SOFTWARE\Microsoft\.NETFramework\v4.0.30319' (Join-Path $bdir "dotnet-$stamp.reg") /y | Out-Null
"Backup saved to $bdir (double-click the .reg files to undo)."
function Set-Proto($p, $on) {
  foreach ($side in 'Server', 'Client') {
    $k = "$base\$p\$side"
    New-Item -Path $k -Force | Out-Null
    Set-ItemProperty $k -Name Enabled -Value $(if ($on) { 1 } else { 0 }) -Type DWord
    Set-ItemProperty $k -Name DisabledByDefault -Value $(if ($on) { 0 } else { 1 }) -Type DWord
  }
}
foreach ($p in 'SSL 2.0', 'SSL 3.0', 'TLS 1.0', 'TLS 1.1') { Set-Proto $p $false; "  $p disabled" }
Set-Proto 'TLS 1.2' $true; '  TLS 1.2 enabled'
foreach ($nk in 'HKLM:\SOFTWARE\Microsoft\.NETFramework\v4.0.30319', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\.NETFramework\v4.0.30319', 'HKLM:\SOFTWARE\Microsoft\.NETFramework\v2.0.50727', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\.NETFramework\v2.0.50727') {
  if (Test-Path $nk) { Set-ItemProperty $nk -Name SchUseStrongCrypto -Value 1 -Type DWord; Set-ItemProperty $nk -Name SystemDefaultTlsVersions -Value 1 -Type DWord }
}
'  .NET strong crypto enabled'
''
Show-Protocols
''
'Done. Restart the computer for the change to take effect.'
