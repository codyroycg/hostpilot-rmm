# name: Clear browser caches
# category: Maintenance
# description: Deletes the cached web files of Chrome, Edge, Brave and Firefox for every user profile and reports the space freed. Cookies, passwords, history and bookmarks are not touched. Files in use by an open browser are skipped (set CloseBrowsers to yes to close them first).
# timeout: 900
# Settings: change here, or add script parameters with the same names
if (-not $CloseBrowsers) { $CloseBrowsers = 'no' }
$CloseBrowsers = "$CloseBrowsers" -match '^(1|y|yes|true|on)$'

function Get-DirSize($p) { (Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum }
if ($CloseBrowsers) {
  $b = @(Get-Process chrome, msedge, brave, firefox -ErrorAction SilentlyContinue)
  if ($b.Count) { "Closing $($b.Count) browser process(es)..."; $b | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 3 }
} else {
  $open = @(Get-Process chrome, msedge, brave, firefox -ErrorAction SilentlyContinue | ForEach-Object { $_.ProcessName } | Sort-Object -Unique)
  if ($open.Count) { "Note: $($open -join ', ') is open, so some cache files will be in use and skipped." ; '' }
}
$chromium = @{ 'Chrome' = 'Google\Chrome\User Data'; 'Edge' = 'Microsoft\Edge\User Data'; 'Brave' = 'BraveSoftware\Brave-Browser\User Data' }
$cacheDirs = 'Cache', 'Code Cache', 'GPUCache', 'Service Worker\CacheStorage', 'Service Worker\ScriptCache'
$total = 0
$profiles = Get-CimInstance Win32_UserProfile | Where-Object { -not $_.Special -and $_.LocalPath -and (Test-Path -LiteralPath $_.LocalPath) }
foreach ($prof in $profiles) {
  $local = Join-Path $prof.LocalPath 'AppData\Local'
  $targets = @()
  foreach ($name in $chromium.Keys) {
    $ud = Join-Path $local $chromium[$name]
    if (-not (Test-Path -LiteralPath $ud)) { continue }
    Get-ChildItem -LiteralPath $ud -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'Default' -or $_.Name -like 'Profile *' -or $_.Name -eq 'Guest Profile' } | ForEach-Object {
      foreach ($c in $cacheDirs) { $targets += [pscustomobject]@{ Browser = $name; Path = Join-Path $_.FullName $c } }
    }
    $targets += [pscustomobject]@{ Browser = $name; Path = Join-Path $ud 'ShaderCache' }
  }
  $ff = Join-Path $local 'Mozilla\Firefox\Profiles'
  if (Test-Path -LiteralPath $ff) {
    Get-ChildItem -LiteralPath $ff -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      $targets += [pscustomobject]@{ Browser = 'Firefox'; Path = Join-Path $_.FullName 'cache2' }
      $targets += [pscustomobject]@{ Browser = 'Firefox'; Path = Join-Path $_.FullName 'startupCache' }
    }
  }
  $byBrowser = @{}
  foreach ($t in $targets) {
    if (-not (Test-Path -LiteralPath $t.Path)) { continue }
    $s1 = [int64](Get-DirSize $t.Path)
    Get-ChildItem -LiteralPath $t.Path -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    $s2 = [int64](Get-DirSize $t.Path)
    $byBrowser[$t.Browser] = [int64]$byBrowser[$t.Browser] + ($s1 - $s2)
  }
  foreach ($k in $byBrowser.Keys) {
    "{0,-30} {1,-8} {2,9:N1} MB freed" -f (Split-Path $prof.LocalPath -Leaf), $k, ($byBrowser[$k] / 1MB)
    $total += $byBrowser[$k]
  }
}
''
"Total freed: {0:N1} MB" -f ($total / 1MB)
