# name: Hosts file, proxy and DNS cache
# category: Network
# description: Active entries in the hosts file, system (WinHTTP) and per-user proxy settings, DNS suffixes, and the current DNS cache. Useful when some sites will not load or traffic is being redirected.
# timeout: 120
# Settings: change here, or add a script parameter with the same name
if (-not $MaxCacheEntries) { $MaxCacheEntries = 100 }
'=== Hosts file ==='
$hosts = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
$lines = @(Get-Content $hosts -ErrorAction SilentlyContinue | Where-Object { $_ -match '\S' -and $_ -notmatch '^\s*#' })
if ($lines.Count) { $lines | ForEach-Object { "  $($_.Trim())" } } else { '  (no active entries, only comments)' }
$f = Get-Item $hosts -ErrorAction SilentlyContinue
if ($f) { "  Last changed $($f.LastWriteTime.ToString('yyyy-MM-dd HH:mm')), $($f.Length) bytes" }
$sus = @($lines | Where-Object { $_ -match '(microsoft|windowsupdate|google|apple|bank|paypal|office|live\.com|defender)' })
if ($sus.Count) { "  WARNING: $($sus.Count) entry(s) redirect well-known sites. Check they were added on purpose." }
''
'=== System proxy (WinHTTP, used by services) ==='
(netsh winhttp show proxy) | Where-Object { $_ -match '\S' } | ForEach-Object { '  ' + $_.Trim() }
''
'=== User proxy settings (users whose profile is loaded) ==='
$any = $false
foreach ($k in Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^S-1-5-21-[\d-]+$' }) {
  $user = try { (New-Object Security.Principal.SecurityIdentifier $k.PSChildName).Translate([Security.Principal.NTAccount]).Value } catch { $k.PSChildName }
  $p = Get-ItemProperty "Registry::HKEY_USERS\$($k.PSChildName)\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction SilentlyContinue
  if (-not $p) { continue }
  $any = $true
  "  $user"
  "    Proxy:        $(if ($p.ProxyEnable -eq 1) { $p.ProxyServer } else { 'off' })"
  if ($p.ProxyEnable -eq 1 -and $p.ProxyOverride) { "    Bypass:       $($p.ProxyOverride)" }
  "    Setup script: $(if ($p.AutoConfigURL) { $p.AutoConfigURL } else { 'none' })"
}
if (-not $any) { '  No users signed in.' }
foreach ($n in 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY') { $e = [Environment]::GetEnvironmentVariable($n, 'Machine'); if ($e) { "  Machine environment $n = $e" } }
''
'=== DNS suffixes ==='
$g = Get-DnsClientGlobalSetting -ErrorAction SilentlyContinue
"  Search list: $(if ($g.SuffixSearchList) { $g.SuffixSearchList -join ', ' } else { '(none)' })"
Get-DnsClient -ErrorAction SilentlyContinue | Where-Object { $_.ConnectionSpecificSuffix } | ForEach-Object { "  $($_.InterfaceAlias): $($_.ConnectionSpecificSuffix)" }
''
$cache = @(Get-DnsClientCache -ErrorAction SilentlyContinue)
"=== DNS cache ($($cache.Count) records, first $MaxCacheEntries shown) ==="
$typeName = @{ 1 = 'A'; 5 = 'CNAME'; 28 = 'AAAA'; 12 = 'PTR'; 33 = 'SRV'; 15 = 'MX'; 16 = 'TXT' }
$cache | Sort-Object Entry | Select-Object -First ([int]$MaxCacheEntries) | ForEach-Object {
  "  {0,-50} {1,-6} {2,-40} ttl {3}" -f $_.Entry, $(if ($typeName[[int]$_.Type]) { $typeName[[int]$_.Type] } else { $_.Type }), $_.Data, $_.TimeToLive
}
