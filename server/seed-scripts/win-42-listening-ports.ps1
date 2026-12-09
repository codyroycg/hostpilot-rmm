# name: Listening ports and owning programs
# category: Network
# description: Every TCP/UDP port this computer listens on, the program and service that owns it, and whether it is reachable from the network or only locally; plus the busiest remote connections
# timeout: 120
$procs = @{}; Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procs[$_.Id] = $_ }
$svcByPid = @{}
Get-CimInstance Win32_Service -Filter "State='Running'" | Where-Object { $_.ProcessId } | ForEach-Object {
  $k = [int]$_.ProcessId
  if (-not $svcByPid.ContainsKey($k)) { $svcByPid[$k] = @() }
  $svcByPid[$k] += $_.Name
}
function Get-Scope($addr) {
  if ($addr -match '^(127\.|::1$)') { 'local only' } elseif ($addr -in '0.0.0.0', '::') { 'all networks' } else { "only $addr" }
}
$rows = @()
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
  $rows += [pscustomobject]@{ Proto = 'TCP'; Port = $_.LocalPort; Address = $_.LocalAddress; ProcId = $_.OwningProcess }
}
Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -lt 49152 } | ForEach-Object {
  $rows += [pscustomobject]@{ Proto = 'UDP'; Port = $_.LocalPort; Address = $_.LocalAddress; ProcId = $_.OwningProcess }
}
'=== Listening ports ==='
$rows | ForEach-Object {
  $p = $procs[[int]$_.ProcId]
  [pscustomobject]@{
    Proto    = $_.Proto
    Port     = $_.Port
    Reach    = Get-Scope $_.Address
    PID      = $_.ProcId
    Program  = $(if ($_.ProcId -eq 4) { 'System (kernel: SMB, HTTP.sys, ...)' } elseif ($p) { $p.ProcessName } else { '?' })
    Services = ($svcByPid[[int]$_.ProcId] | Select-Object -First 4) -join ', '
  }
} | Sort-Object Proto, Port, Reach, PID -Unique | Format-Table -AutoSize -Wrap | Out-String -Width 220
'(UDP ports 49152 and above are temporary client ports and are left out.)'
''
'=== Established connections by remote address (top 15) ==='
Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Where-Object { $_.RemoteAddress -notmatch '^(127\.|::1$)' } |
  Group-Object RemoteAddress | Sort-Object Count -Descending | Select-Object -First 15 | ForEach-Object {
    $names = ($_.Group | ForEach-Object { $p = $procs[[int]$_.OwningProcess]; if ($p) { $p.ProcessName } } | Sort-Object -Unique) -join ', '
    $ports = ($_.Group | ForEach-Object { $_.RemotePort } | Sort-Object -Unique | Select-Object -First 5) -join ','
    "{0,4} x {1,-40} port {2,-16} {3}" -f $_.Count, $_.Name, $ports, $names
  }
