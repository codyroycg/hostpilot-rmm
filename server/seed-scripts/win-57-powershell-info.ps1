# name: PowerShell versions and execution policy
# category: Inventory
# description: Windows PowerShell and PowerShell 7 versions, whether the insecure PowerShell 2.0 engine is installed, execution policy at every scope, script logging policies, language mode and the .NET Framework version
# timeout: 120
'=== Versions ==='
"Windows PowerShell:  $($PSVersionTable.PSVersion)"
$pw = @()
Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\PowerShellCore\InstalledVersions' -ErrorAction SilentlyContinue | ForEach-Object {
  $p = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
  if ($p.SemanticVersion) { $pw += "$($p.SemanticVersion) ($($p.InstallLocation))" }
}
if (-not $pw.Count) { Get-ChildItem "$env:ProgramFiles\PowerShell\*\pwsh.exe" -ErrorAction SilentlyContinue | ForEach-Object { $pw += "$($_.VersionInfo.ProductVersion) ($($_.DirectoryName))" } }
"PowerShell 7+:       $(if ($pw.Count) { $pw -join '; ' } else { 'not installed' })"
$v2 = try { Get-WindowsOptionalFeature -Online -FeatureName MicrosoftWindowsPowerShellV2Root -ErrorAction Stop } catch { $null }
if ($v2) { "PowerShell 2.0:      $($v2.State)$(if ($v2.State -eq 'Enabled') { '  <- old engine without logging; attackers use it to evade detection. Consider removing it.' })" }
$rel = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -ErrorAction SilentlyContinue).Release
$net = switch ($rel) { { $_ -ge 533320 } { '4.8.1 or later'; break } { $_ -ge 528040 } { '4.8'; break } { $_ -ge 461808 } { '4.7.2'; break } { $_ -ge 460798 } { '4.7'; break } { $_ -ge 394802 } { '4.6.2'; break } { $_ -ge 378389 } { '4.5 - 4.6.1'; break } default { 'older than 4.5 or missing' } }
".NET Framework:      $net (release $rel)"
"Language mode:       $($ExecutionContext.SessionState.LanguageMode)"
''
'=== Execution policy ==='
Get-ExecutionPolicy -List | ForEach-Object { "{0,-14} {1}" -f $_.Scope, $_.ExecutionPolicy }
'(Process scope is set by the HostPilot agent for its own scripts. CurrentUser here is the SYSTEM account.)'
''
'=== Logging and policy ==='
$base = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\PowerShell'
$sbl = (Get-ItemProperty "$base\ScriptBlockLogging" -ErrorAction SilentlyContinue).EnableScriptBlockLogging
$mod = (Get-ItemProperty "$base\ModuleLogging" -ErrorAction SilentlyContinue).EnableModuleLogging
$tr = Get-ItemProperty "$base\Transcription" -ErrorAction SilentlyContinue
"Script block logging: $(if ($sbl -eq 1) { 'on' } else { 'off' })"
"Module logging:       $(if ($mod -eq 1) { 'on' } else { 'off' })"
"Transcription:        $(if ($tr.EnableTranscripting -eq 1) { "on ($($tr.OutputDirectory))" } else { 'off' })"
$gp = (Get-ItemProperty $base -ErrorAction SilentlyContinue).ExecutionPolicy
if ($gp) { "Execution policy set by Group Policy: $gp" }
