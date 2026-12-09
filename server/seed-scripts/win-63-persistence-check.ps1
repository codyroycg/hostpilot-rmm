# name: Suspicious persistence check
# category: Security
# description: Looks for ways malware keeps itself running: WMI event subscriptions, Run/RunOnce keys, Startup folders, Winlogon and AppInit hooks, debugger hijacks (IFEO), services and scheduled tasks that run from user-writable folders, use script hosts with encoded or downloaded code, or have unquoted paths. Report only.
# timeout: 600
$findings = New-Object System.Collections.Generic.List[object]
function Add-Finding($area, $item, $detail, $why) { $findings.Add([pscustomobject]@{ Area = $area; Item = $item; Why = $why; Detail = $detail }) }
function Get-ExePath([string]$cmd) {
  if (-not $cmd) { return $null }
  $cmd = [Environment]::ExpandEnvironmentVariables($cmd.Trim())
  if ($cmd.StartsWith('"')) { $end = $cmd.IndexOf('"', 1); if ($end -gt 1) { return $cmd.Substring(1, $end - 1) } }
  $m = [regex]::Match($cmd, '^(.+?\.(exe|com|bat|cmd|vbs|js|ps1|dll|scr))(\s|,|$)', 'IgnoreCase')
  if ($m.Success) { return $m.Groups[1].Value }
  return ($cmd -split ' ')[0]
}
$sigCache = @{}
function Test-Signed($path) {
  if (-not $path -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
  if (-not $sigCache.ContainsKey($path)) {
    $sigCache[$path] = try { (Get-AuthenticodeSignature -LiteralPath $path -ErrorAction Stop).Status -eq 'Valid' } catch { $false }
  }
  $sigCache[$path]
}
$writable = '\\(AppData|Temp|Tmp|Users\\Public|Downloads|\$Recycle\.Bin|Windows\\Tasks|Windows\\Temp|PerfLogs)\\|^[A-Z]:\\ProgramData\\[^\\]+\.(exe|dll|bat|ps1|vbs)$'
$lolbin = '(^|\\|\s|")(powershell|pwsh|mshta|wscript|cscript|rundll32|regsvr32|certutil|bitsadmin|msbuild|installutil)(\.exe)?(\s|"|$)'
$badArgs = '(?i)(\s-e(nc|ncodedcommand)?\s+[A-Za-z0-9+/=]{20,}|frombase64string|downloadstring|downloadfile|invoke-webrequest|\biwr\b|\biex\b|invoke-expression|https?://|javascript:|vbscript:|scrobj\.dll|\\\\[0-9.]+\\)'
function Test-Command($area, $item, $cmd) {
  if (-not $cmd) { return }
  $exe = Get-ExePath $cmd
  $why = @()
  if ($cmd -match $lolbin -and $cmd -match $badArgs) { $why += 'script host with encoded/downloaded code' }
  elseif ($cmd -match $badArgs) { $why += 'suspicious arguments' }
  # Store app execution aliases (AppData\Local\Microsoft\WindowsApps) cannot be signature-checked; skip them
  if ($exe -match $writable -and $exe -notmatch '\\AppData\\Local\\Microsoft\\WindowsApps\\' -and -not (Test-Signed $exe)) { $why += 'unsigned program in a user-writable folder' }
  if ($exe -and $item -notlike '\Microsoft\*' -and $exe -match '\\' -and -not (Test-Path -LiteralPath $exe) -and
      -not (Test-Path -LiteralPath ($exe -ireplace '\\system32\\', '\SysWOW64\'))) { $why += 'program file not found (probably a leftover entry)' }
  if ($why.Count) { Add-Finding $area $item $cmd ($why -join '; ') }
}

# 1. WMI event subscriptions
$filters = @(Get-CimInstance -Namespace root\subscription -ClassName __EventFilter -ErrorAction SilentlyContinue)
$consumers = @(Get-CimInstance -Namespace root\subscription -ClassName __EventConsumer -ErrorAction SilentlyContinue)
foreach ($c in $consumers) {
  if ($c.Name -in 'SCM Event Log Consumer', 'BVTConsumer') { continue }
  $flat = "$($c.ScriptText)" -replace '\s+', ' '
  $detail = if ($c.CommandLineTemplate) { $c.CommandLineTemplate } elseif ($flat) { 'script: ' + $flat.Substring(0, [math]::Min(200, $flat.Length)) } elseif ($c.ExecutablePath) { $c.ExecutablePath } else { $c.CimClass.CimClassName }
  Add-Finding 'WMI subscription' $c.Name $detail "$($c.CimClass.CimClassName) - WMI consumers are rarely legitimate"
}
"WMI: $($filters.Count) event filter(s), $($consumers.Count) consumer(s)."

# 2. Run keys (machine and every loaded user)
$runPaths = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\RunOnce',
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Explorer\Run')
Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^S-1-5-(21-[\d-]+|18|19|20)$' } | ForEach-Object {
  $runPaths += "Registry::HKEY_USERS\$($_.PSChildName)\Software\Microsoft\Windows\CurrentVersion\Run"
  $runPaths += "Registry::HKEY_USERS\$($_.PSChildName)\Software\Microsoft\Windows\CurrentVersion\RunOnce"
  $runPaths += "Registry::HKEY_USERS\$($_.PSChildName)\Software\Microsoft\Windows\CurrentVersion\Policies\Explorer\Run"
}
$runCount = 0
foreach ($rp in $runPaths) {
  $k = Get-Item -LiteralPath $rp -ErrorAction SilentlyContinue
  if (-not $k) { continue }
  foreach ($n in $k.GetValueNames()) { $runCount++; Test-Command 'Run key' "$($rp -replace '^Registry::HKEY_USERS\\', 'HKU\') : $n" ([string]$k.GetValue($n)) }
}
"Run keys: $runCount entr(ies) checked."

# 3. Startup folders
$startup = @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp")
Get-CimInstance Win32_UserProfile | Where-Object { -not $_.Special -and $_.LocalPath } | ForEach-Object { $startup += Join-Path $_.LocalPath 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup' }
foreach ($s in $startup) {
  Get-ChildItem -LiteralPath $s -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'desktop.ini' } | ForEach-Object {
    if ($_.Extension -in '.vbs', '.js', '.jse', '.vbe', '.wsf', '.hta', '.ps1', '.bat', '.cmd', '.scr') { Add-Finding 'Startup folder' $_.FullName "modified $($_.LastWriteTime.ToString('yyyy-MM-dd'))" "script file ($($_.Extension)) starts at sign-in" }
    elseif ($_.Extension -eq '.exe' -and -not (Test-Signed $_.FullName)) { Add-Finding 'Startup folder' $_.FullName '' 'unsigned program starts at sign-in' }
    elseif ($_.Extension -eq '.lnk') {
      try { $l = (New-Object -ComObject WScript.Shell).CreateShortcut($_.FullName); Test-Command 'Startup folder' $_.FullName "$($l.TargetPath) $($l.Arguments)" } catch { }
    }
  }
}

# 4. Winlogon, AppInit, IFEO, accessibility tools
$wl = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon' -ErrorAction SilentlyContinue
if ($wl.Shell -and $wl.Shell.Trim() -notmatch '^explorer\.exe,?$') { Add-Finding 'Winlogon' 'Shell' $wl.Shell 'shell is not explorer.exe' }
if ($wl.Userinit -and ($wl.Userinit.Trim().TrimEnd(',') -notmatch '^[A-Z]:\\Windows\\system32\\userinit\.exe$')) { Add-Finding 'Winlogon' 'Userinit' $wl.Userinit 'extra program added to Userinit' }
foreach ($ai in 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Windows', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows NT\CurrentVersion\Windows') {
  $p = Get-ItemProperty $ai -ErrorAction SilentlyContinue
  if ($p.AppInit_DLLs -and $p.LoadAppInit_DLLs -eq 1) { Add-Finding 'AppInit_DLLs' $ai $p.AppInit_DLLs 'DLL injected into every program' }
}
Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options' -ErrorAction SilentlyContinue | ForEach-Object {
  $d = (Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue).Debugger
  if ($d -and $d -notmatch 'vsjitdebugger|systemsettings') { Add-Finding 'IFEO debugger' $_.PSChildName $d 'starting this program runs something else instead' }
}
foreach ($acc in 'sethc.exe', 'utilman.exe', 'osk.exe', 'narrator.exe', 'magnify.exe') {
  $f = Join-Path $env:SystemRoot "System32\$acc"
  if ((Test-Path $f) -and -not (Test-Signed $f)) { Add-Finding 'Accessibility tool' $f '' 'not signed by Microsoft (classic sign-in screen backdoor)' }
}

# 5. Services
$svcs = @(Get-CimInstance Win32_Service -ErrorAction SilentlyContinue)
foreach ($s in $svcs) {
  $pn = [string]$s.PathName
  if (-not $pn) { continue }
  Test-Command 'Service' "$($s.Name) ($($s.StartMode), $($s.State))" $pn
  if (-not $pn.StartsWith('"') -and $pn -match '^[A-Za-z]:\\[^"]*\s[^"]*\.exe' -and ($pn -split '\.exe')[0] -match '\s') { Add-Finding 'Service' $s.Name $pn 'unquoted path with spaces (privilege escalation risk)' }
}
"Services: $($svcs.Count) checked."

# 6. Scheduled tasks (all, including Microsoft folders, since malware hides there)
$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue)
foreach ($t in $tasks) {
  foreach ($a in @($t.Actions)) {
    if ($a.Execute) { Test-Command 'Scheduled task' "$($t.TaskPath)$($t.TaskName)" ("$($a.Execute) $($a.Arguments)".Trim()) }
  }
}
"Scheduled tasks: $($tasks.Count) checked."
''
if ($findings.Count) {
  "=== $($findings.Count) item(s) to review ==="
  $findings | Sort-Object Area, Item | Format-List Area, Item, Why, Detail | Out-String -Width 260
  'Not every item is malicious: some vendors use these techniques too. Check the publisher and whether the user expects it.'
} else { 'Nothing suspicious found.' }
