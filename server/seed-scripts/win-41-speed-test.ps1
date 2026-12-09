# name: Internet speed test (download)
# category: Network
# description: Measures download speed by fetching a test file for up to 20 seconds (default Cloudflare's speed test endpoint; set a Url parameter to use your own). Nothing is saved to disk.
# timeout: 120
# Settings: change here, or add script parameters with the same names
if (-not $Url) { $Url = 'https://speed.cloudflare.com/__down?bytes=25000000' }
if (-not $MaxSeconds) { $MaxSeconds = 20 }
$MaxSeconds = [int]$MaxSeconds
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$uri = [Uri]$Url
"Test URL: $Url"

# connection latency (TCP handshake to the server)
$lat = @()
for ($i = 0; $i -lt 3; $i++) {
  $c = New-Object Net.Sockets.TcpClient
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try { $iar = $c.BeginConnect($uri.Host, $uri.Port, $null, $null); if ($iar.AsyncWaitHandle.WaitOne(3000) -and $c.Connected) { $lat += $sw.ElapsedMilliseconds } } catch { }
  $c.Close()
}
if ($lat.Count) { "Connect time to $($uri.Host): {0:N0} ms (best of {1})" -f ($lat | Measure-Object -Minimum).Minimum, $lat.Count } else { "Could not connect to $($uri.Host):$($uri.Port)."; exit 1 }

$buf = New-Object byte[] 65536
$total = [int64]0; $files = 0
$sw = [Diagnostics.Stopwatch]::StartNew()
try {
  # fetch the test file repeatedly until the time is up, so fast lines are measured properly
  while ($sw.Elapsed.TotalSeconds -lt $MaxSeconds -and $files -lt 40) {
    $req = [Net.HttpWebRequest]::Create($Url)
    $req.Timeout = 15000; $req.ReadWriteTimeout = 15000; $req.UserAgent = 'HostPilot-SpeedTest'
    $resp = $req.GetResponse()
    $stream = $resp.GetResponseStream()
    while ($sw.Elapsed.TotalSeconds -lt $MaxSeconds) {
      $n = $stream.Read($buf, 0, $buf.Length)
      if ($n -le 0) { break }
      $total += $n
    }
    $stream.Close(); $resp.Close(); $files++
  }
  $sw.Stop()
} catch { if ($total -lt 1MB) { "Download failed: $($_.Exception.Message)"; exit 1 } }
$secs = [math]::Max($sw.Elapsed.TotalSeconds, 0.001)
''
"Downloaded:  {0:N1} MB in {1:N1} s" -f ($total / 1MB), $secs
"Speed:       {0:N1} Mbit/s  ({1:N1} MB/s)" -f ($total * 8 / $secs / 1e6), ($total / $secs / 1MB)
if ($total -lt 1MB) { 'Note: less than 1 MB was transferred, so this result is not reliable.' }
'(Speed tests over Wi-Fi, VPN or a busy line read lower than the line itself. Run it a few times for a fair picture.)'
