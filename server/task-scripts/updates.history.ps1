# HostPilot task: installed-update history (Windows Update + installed hotfixes)
# Output: H<TAB>date (ISO)<TAB>KB<TAB>result (installed / failed / uninstalled)<TAB>title
#__ARGS__
$seen = @{}
try {
    $s = New-Object -ComObject Microsoft.Update.Session
    $searcher = $s.CreateUpdateSearcher()
    $n = $searcher.GetTotalHistoryCount()
    if ($n -gt 0) {
        foreach ($h in $searcher.QueryHistory(0, [Math]::Min($n, 300))) {
            if (-not $h.Title) { continue }
            $kb = if ($h.Title -match 'KB(\d{6,8})') { "KB$($Matches[1])" } else { '' }
            $op = if ($h.Operation -eq 2) { 'uninstalled' } else { switch ($h.ResultCode) { 2 { 'installed' } 3 { 'installed' } 4 { 'failed' } 5 { 'failed' } default { 'in progress' } } }
            "H`t$($h.Date.ToUniversalTime().ToString('s'))Z`t$kb`t$op`t$($h.Title -replace '\s+', ' ')"
            if ($kb) { $seen[$kb] = 1 }
        }
    }
} catch {}
foreach ($hf in Get-HotFix -ErrorAction SilentlyContinue) {
    if ($seen[$hf.HotFixID]) { continue }
    $d = if ($hf.InstalledOn) { ([datetime]$hf.InstalledOn).ToUniversalTime().ToString('s') + 'Z' } else { '' }
    "H`t$d`t$($hf.HotFixID)`tinstalled`t$($hf.Description) $($hf.HotFixID)"
}
