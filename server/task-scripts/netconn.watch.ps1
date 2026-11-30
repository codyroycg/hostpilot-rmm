# HostPilot task: network connection monitor. Every 2 s, lists TCP connections and listening ports and posts
# what changed until the server answers "stop". Loopback traffic is left out.
#__ARGS__
#__INCLUDE:_server.ps1__
$ErrorActionPreference = 'Continue'
$url = "$HP$($A['url'])"
$wc = New-Object Net.WebClient
$wc.Encoding = [Text.Encoding]::UTF8

# Read the TCP table straight from Windows (GetExtendedTcpTable): well under a millisecond and little memory.
# Get-NetTCPConnection does the same through WMI (~150 ms and ~100 MB more), so it is only the fallback.
$fast = $false
try {
    Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Net;
using System.Runtime.InteropServices;
public static class HPTcpTable {
    [DllImport("iphlpapi.dll")]
    static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int af, int tableClass, uint reserved);
    static readonly string[] States = { "", "Closed", "Listen", "SynSent", "SynReceived", "Established", "FinWait1", "FinWait2",
        "CloseWait", "Closing", "LastAck", "TimeWait", "DeleteTCB" };
    static int Port(uint v) { return (int)(((v & 0xFF) << 8) | ((v >> 8) & 0xFF)); }
    static string State(uint s) { return s < States.Length ? States[s] : s.ToString(); }
    static string Addr6(byte[] a) { var s = new IPAddress(a).ToString(); int p = s.IndexOf('%'); return p >= 0 ? s.Substring(0, p) : s; }
    static IntPtr Fetch(int af) {
        int size = 0;
        GetExtendedTcpTable(IntPtr.Zero, ref size, false, af, 5, 0);   // 5 = TCP_TABLE_OWNER_PID_ALL
        for (int tries = 0; tries < 5; tries++) {
            size += 4096;
            IntPtr buf = Marshal.AllocHGlobal(size);
            if (GetExtendedTcpTable(buf, ref size, false, af, 5, 0) == 0) return buf;
            Marshal.FreeHGlobal(buf);
        }
        return IntPtr.Zero;
    }
    // "state<TAB>laddr<TAB>lport<TAB>raddr<TAB>rport<TAB>pid" for every IPv4 and IPv6 TCP socket
    public static List<string> Get() {
        var list = new List<string>();
        IntPtr b = Fetch(2);
        if (b != IntPtr.Zero) {
            try {
                int n = Marshal.ReadInt32(b);
                for (int i = 0; i < n; i++) {
                    IntPtr r = new IntPtr(b.ToInt64() + 4 + i * 24);
                    list.Add(State((uint)Marshal.ReadInt32(r)) + "\t" + new IPAddress((uint)Marshal.ReadInt32(r, 4)) + "\t" + Port((uint)Marshal.ReadInt32(r, 8))
                        + "\t" + new IPAddress((uint)Marshal.ReadInt32(r, 12)) + "\t" + Port((uint)Marshal.ReadInt32(r, 16)) + "\t" + (uint)Marshal.ReadInt32(r, 20));
                }
            } finally { Marshal.FreeHGlobal(b); }
        }
        b = Fetch(23);
        if (b != IntPtr.Zero) {
            try {
                int n = Marshal.ReadInt32(b);
                var a = new byte[16];
                for (int i = 0; i < n; i++) {
                    IntPtr r = new IntPtr(b.ToInt64() + 4 + i * 56);
                    Marshal.Copy(r, a, 0, 16); string la = Addr6(a);
                    Marshal.Copy(new IntPtr(r.ToInt64() + 24), a, 0, 16); string ra = Addr6(a);
                    list.Add(State((uint)Marshal.ReadInt32(r, 48)) + "\t" + la + "\t" + Port((uint)Marshal.ReadInt32(r, 20)) + "\t" + ra
                        + "\t" + Port((uint)Marshal.ReadInt32(r, 44)) + "\t" + (uint)Marshal.ReadInt32(r, 52));
                }
            } finally { Marshal.FreeHGlobal(b); }
        }
        return list;
    }
}
'@
    [void][HPTcpTable]::Get()
    $fast = $true
} catch { Write-Output "Using Get-NetTCPConnection: $($_.Exception.Message)" }

function Get-TcpRows {
    if ($fast) { return [HPTcpTable]::Get() }
    Get-NetTCPConnection -ErrorAction Stop | ForEach-Object { "$($_.State)`t$($_.LocalAddress)`t$($_.LocalPort)`t$($_.RemoteAddress)`t$($_.RemotePort)`t$($_.OwningProcess)" }
}

$skip = @{ Bound = 1; Closed = 1; DeleteTCB = 1 }
$procs = @{}   # pid -> "name`tpath"
function Get-ProcInfo([int]$id) {
    if ($id -eq 0) { return "`t" }
    if ($id -eq 4) { return "System`t" }
    if (-not $procs.ContainsKey($id)) {
        $info = "`t"
        try {
            $p = [Diagnostics.Process]::GetProcessById($id)
            $path = ''; try { $path = [string]$p.MainModule.FileName } catch {}
            $info = "$($p.ProcessName)`t$path"
            $p.Dispose()
        } catch {}
        $procs[$id] = $info
    }
    $procs[$id]
}
$prev = @{}; $prevTw = @{}
$full = $true
$fails = 0
$deadline = (Get-Date).AddMinutes(55)
$tick = 0
while ((Get-Date) -lt $deadline -and $fails -lt 5) {
    $t0 = Get-Date
    try {
        $rows = @(Get-TcpRows | ForEach-Object { , $_.Split("`t") })   # state laddr lport raddr rport pid
        $listen = @{}
        foreach ($c in $rows) { if ($c[0] -eq 'Listen') { $listen[$c[2]] = 1 } }
        $cur = @{}; $tw = @{}
        foreach ($c in $rows) {
            $st = $c[0]
            if ($skip[$st]) { continue }
            $la = $c[1]
            if ($st -eq 'Listen') { $dir = 'listen'; $ra = ''; $rp = 0 }
            else {
                $ra = $c[3]; $rp = $c[4]
                if ($ra -eq '0.0.0.0' -or $ra -eq '::' -or $ra -match '^(127\.|::1$|::ffff:127\.)' -or $ra -eq $la) { continue }
                $dir = if ($listen[$c[2]]) { 'in' } else { 'out' }
            }
            $key = "tcp`t$dir`t$la`t$($c[2])`t$ra`t$rp"
            # TIME_WAIT = already closed (Windows keeps it listed ~2 min): it counts as ended
            if ($st -eq 'TimeWait') { $tw[$key] = 1; continue }
            if (-not $cur.ContainsKey($key)) { $cur[$key] = @($st, [int]$c[5]) }
        }
        $sb = New-Object Text.StringBuilder
        if ($full) { [void]$sb.Append("F`n") }
        foreach ($k in $cur.Keys) {
            if ($prev.ContainsKey($k)) { continue }
            $v = $cur[$k]
            [void]$sb.Append("+`t$k`t$($v[0])`t$($v[1])`t$(Get-ProcInfo $v[1])`n")
        }
        foreach ($k in $prev.Keys) { if (-not $cur.ContainsKey($k)) { [void]$sb.Append("-`t$k`n") } }
        # opened and closed between two samples: only its TIME_WAIT remains. Log it as a connection that already ended.
        foreach ($k in $tw.Keys) {
            if (-not $prev.ContainsKey($k) -and -not $prevTw.ContainsKey($k) -and -not $cur.ContainsKey($k)) { [void]$sb.Append("+`t$k`tTimeWait`t0`t`t`n-`t$k`n") }
        }
        $wc.Headers['Content-Type'] = 'text/plain; charset=utf-8'
        $r = $wc.UploadString($url, 'POST', $sb.ToString())
        # only now is the server up to date; after a failed post the next diff repeats what it missed
        $prev = $cur; $prevTw = $tw; $full = $false; $fails = 0
        if ($r.Trim() -eq 'stop') { break }
        # process IDs get reused: forget names now and then
        if ((++$tick % 150) -eq 0) { $procs = @{} }
    } catch { $fails++ }
    $left = 2000 - ((Get-Date) - $t0).TotalMilliseconds
    if ($left -gt 0) { Start-Sleep -Milliseconds $left }
}
'Connection monitoring ended'
