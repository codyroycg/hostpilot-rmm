# name: Ping and trace route
# category: Network
# description: Pings a target (default 1.1.1.1; set a Target parameter to change it), shows packet loss and response times, then traces the route hop by hop
# timeout: 240
# Settings: change here, or add script parameters with the same names
if (-not $Target) { $Target = '1.1.1.1' }
if (-not $Count) { $Count = 10 }
$Count = [int]$Count
$Target = "$Target".Trim()

try { $ip = [Net.Dns]::GetHostAddresses($Target) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1 }
catch { "Could not resolve '$Target': $($_.Exception.Message)"; exit 1 }
if (-not $ip) { $ip = [Net.Dns]::GetHostAddresses($Target) | Select-Object -First 1 }
if (-not $ip) { "Could not resolve '$Target'."; exit 1 }
"Target: $Target ($ip)"
''
"=== Ping ($Count packets) ==="
$ping = New-Object System.Net.NetworkInformation.Ping
$times = @(); $lost = 0
for ($i = 1; $i -le $Count; $i++) {
  try { $r = $ping.Send($ip, 2000) } catch { $r = $null }
  if ($r -and $r.Status -eq 'Success') { $times += $r.RoundtripTime; "Reply from {0}: time={1} ms" -f $r.Address, $r.RoundtripTime }
  else { $lost++; "Request timed out or failed ($(if ($r) { $r.Status } else { 'error' }))" }
  Start-Sleep -Milliseconds 300
}
''
$m = $times | Measure-Object -Minimum -Maximum -Average
"Sent $Count, received $($times.Count), lost $lost ({0:N0}% loss)" -f (100 * $lost / [math]::Max($Count, 1))
if ($times.Count) { "Round trip: min {0} ms, avg {1:N1} ms, max {2} ms" -f $m.Minimum, $m.Average, $m.Maximum }
if ($times.Count -gt 1) {
  $jit = 0; for ($i = 1; $i -lt $times.Count; $i++) { $jit += [math]::Abs($times[$i] - $times[$i - 1]) }
  "Jitter: {0:N1} ms" -f ($jit / ($times.Count - 1))
}
''
'=== Trace route (max 30 hops) ==='
$buf = [byte[]](1..32)
$sw = New-Object System.Diagnostics.Stopwatch
for ($ttl = 1; $ttl -le 30; $ttl++) {
  $opt = New-Object System.Net.NetworkInformation.PingOptions($ttl, $true)
  $sw.Restart()
  try { $r = $ping.Send($ip, 3000, $buf, $opt) } catch { $r = $null }
  $sw.Stop()
  if (-not $r -or $r.Status -eq 'TimedOut') { "{0,3}  *" -f $ttl; continue }
  "{0,3}  {1,-16} {2,5} ms" -f $ttl, $r.Address, $sw.ElapsedMilliseconds
  if ($r.Status -eq 'Success') { break }
}
exit 0
