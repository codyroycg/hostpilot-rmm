# name: Clear Microsoft Teams cache
# category: Maintenance
# description: Closes Microsoft Teams (new and classic) for all users and clears its cache, which fixes many sign-in, loading and display problems. Chats and files are kept in the cloud; users may need to sign in again and reopen Teams themselves.
# timeout: 300
function Get-DirSize($p) { [int64](Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum }
$running = @(Get-Process ms-teams, msteams, Teams -ErrorAction SilentlyContinue)
if ($running.Count) { "Closing Teams ($($running.Count) process(es))..."; $running | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 3 }
$classic = 'Cache', 'Code Cache', 'GPUCache', 'blob_storage', 'databases', 'IndexedDB', 'Local Storage', 'tmp', 'Service Worker\CacheStorage', 'Service Worker\ScriptCache'
$total = 0; $done = 0
foreach ($prof in Get-CimInstance Win32_UserProfile | Where-Object { -not $_.Special -and $_.LocalPath -and (Test-Path -LiteralPath $_.LocalPath) }) {
  $user = Split-Path $prof.LocalPath -Leaf
  # new Teams (Teams 2.x, MSIX package)
  $new = Join-Path $prof.LocalPath 'AppData\Local\Packages\MSTeams_8wekyb3d8bbwe\LocalCache\Microsoft\MSTeams'
  if (Test-Path -LiteralPath $new) {
    $s = Get-DirSize $new
    Get-ChildItem -LiteralPath $new -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    $freed = $s - (Get-DirSize $new); $total += $freed; $done++
    "{0,-28} new Teams      {1,8:N1} MB cleared" -f $user, ($freed / 1MB)
  }
  # classic Teams (1.x)
  $old = Join-Path $prof.LocalPath 'AppData\Roaming\Microsoft\Teams'
  if (Test-Path -LiteralPath $old) {
    $freed = 0
    foreach ($c in $classic) {
      $p = Join-Path $old $c
      if (-not (Test-Path -LiteralPath $p)) { continue }
      $s = Get-DirSize $p
      Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
      $freed += $s - (Get-DirSize $p)
    }
    $total += $freed; $done++
    "{0,-28} classic Teams  {1,8:N1} MB cleared" -f $user, ($freed / 1MB)
  }
}
''
if (-not $done) { 'No Teams cache found for any user.' } else { "Done. {0:N1} MB cleared in total. Users can open Teams again now." -f ($total / 1MB) }
