# name: Oversized log files
# category: Troubleshooting
# description: Finds log and trace files of 50 MB or more (change with MinSizeMB) in Windows, ProgramData, Program Files, IIS and user profiles, and the folders where many log files pile up. Report only, nothing is deleted.
# timeout: 900
# Settings: change here, or add a script parameter with the same name
if (-not $MinSizeMB) { $MinSizeMB = 50 }
$min = [int64]$MinSizeMB * 1MB
$roots = @("$env:SystemRoot\Logs", "$env:SystemRoot\System32\LogFiles", "$env:SystemRoot\Temp", "$env:SystemRoot\Debug", "$env:SystemRoot\Panther", $env:ProgramData, $env:ProgramFiles, ${env:ProgramFiles(x86)}, "$env:SystemDrive\inetpub\logs", "$env:SystemDrive\Users")
$isLog = '(?i)(\.log(\.\d+)?$|\.etl$|\.trc$|\.evtx$|\.log\.old$|\.log\.bak$|log.*\.txt$|\\logs?\\.*\.(txt|\d+|old|bak|out)$)'
$big = New-Object System.Collections.Generic.List[object]
$byDir = @{}
foreach ($r in $roots | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Sort-Object -Unique) {
  $stack = New-Object System.Collections.Generic.Stack[string]; $stack.Push($r)
  while ($stack.Count) {
    $d = $stack.Pop()
    if ($d -match '\\winevt\\Logs$') { continue }   # event logs are covered by 'Event log sizes'
    try {
      foreach ($i in (New-Object IO.DirectoryInfo $d).EnumerateFileSystemInfos()) {
        if ($i -is [IO.DirectoryInfo]) { if (-not ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stack.Push($i.FullName) }; continue }
        if ($i.FullName -notmatch $isLog) { continue }
        if ($i.Length -ge $min) { $big.Add($i) }
        $e = $byDir[$d]; if (-not $e) { $e = @(0, [int64]0); $byDir[$d] = $e }
        $e[0]++; $e[1] += $i.Length
      }
    } catch { }
  }
}
"=== Log files of $MinSizeMB MB or more ==="
if ($big.Count) {
  $big | Sort-Object Length -Descending | Select-Object -First 40 | ForEach-Object { "{0,9:N0} MB  {1}  {2}" -f ($_.Length / 1MB), $_.LastWriteTime.ToString('yyyy-MM-dd'), $_.FullName }
} else { 'None.' }
''
'=== Folders holding the most log data (top 15) ==='
$byDir.GetEnumerator() | Sort-Object { $_.Value[1] } -Descending | Select-Object -First 15 | ForEach-Object {
  "{0,9:N0} MB  {1,7} file(s)  {2}" -f ($_.Value[1] / 1MB), $_.Value[0], $_.Key
}
''
$cbs = Get-ChildItem "$env:SystemRoot\Logs\CBS" -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum
if ($cbs.Sum -gt 1GB) { "Windows servicing logs (C:\Windows\Logs\CBS) use {0:N1} GB. They can be removed after stopping the TrustedInstaller service." -f ($cbs.Sum / 1GB) }
'Check with the owning application before deleting logs; some keep their logs open while running.'
