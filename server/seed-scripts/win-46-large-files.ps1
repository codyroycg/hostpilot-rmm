# name: Find large files
# category: Troubleshooting
# description: Lists the largest files (default: 500 MB or bigger on the system drive, top 30) to find what is filling a disk. Change SearchPath, MinSizeMB and Top with parameters. Report only, nothing is deleted.
# timeout: 900
# Settings: change here, or add script parameters with the same names
if (-not $SearchPath) { $SearchPath = "$env:SystemDrive\" }
if (-not $MinSizeMB) { $MinSizeMB = 500 }
if (-not $Top) { $Top = 30 }
$min = [int64]$MinSizeMB * 1MB; $Top = [int]$Top
if (-not (Test-Path -LiteralPath $SearchPath)) { "Path not found: $SearchPath"; exit 1 }
"Searching $SearchPath for files of $MinSizeMB MB or more..."
$found = New-Object System.Collections.Generic.List[object]
$stack = New-Object System.Collections.Generic.Stack[string]
$stack.Push($SearchPath)
$dirs = 0
while ($stack.Count) {
  $d = $stack.Pop(); $dirs++
  try {
    foreach ($i in (New-Object IO.DirectoryInfo $d).EnumerateFileSystemInfos()) {
      if ($i -is [IO.DirectoryInfo]) {
        if (-not ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stack.Push($i.FullName) }
      } elseif ($i.Length -ge $min) { $found.Add($i) }
    }
  } catch { }
}
"Scanned $dirs folders, found $($found.Count) file(s)."
''
$found | Sort-Object Length -Descending | Select-Object -First $Top | ForEach-Object {
  [pscustomobject]@{
    SizeGB   = [math]::Round($_.Length / 1GB, 2)
    Modified = $_.LastWriteTime.ToString('yyyy-MM-dd')
    File     = $_.FullName
  }
} | Format-Table -AutoSize -Wrap | Out-String -Width 260
$sum = ($found | Measure-Object Length -Sum).Sum
"Total size of these files: {0:N1} GB" -f ($sum / 1GB)
'(pagefile.sys, hiberfil.sys and swapfile.sys belong to Windows; do not delete them by hand.)'
