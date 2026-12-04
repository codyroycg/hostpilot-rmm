# HostPilot task: uninstall (roll back) a Windows update by its KB number
#__ARGS__
$kb = $A['kb']
$hf = Get-HotFix -Id "KB$kb" -ErrorAction SilentlyContinue
if (-not $hf) { "KB$kb is not installed on this computer."; exit 1 }
$p = Start-Process -FilePath "$env:SystemRoot\System32\wusa.exe" -ArgumentList "/uninstall /kb:$kb /quiet /norestart" -Wait -PassThru -WindowStyle Hidden
switch ($p.ExitCode) {
    0 { "KB$kb was uninstalled." }
    3010 { "KB$kb was uninstalled. A restart is needed to finish." }
    2359303 { "KB$kb is not installed."; exit 1 }
    -2145116156 { "Windows doesn't allow KB$kb to be uninstalled (servicing stack and some cumulative updates can't be removed)."; exit 1 }
    default { "wusa exited with code $($p.ExitCode); KB$kb may not be removable."; exit 1 }
}
if ($A['reboot'] -eq '1' -and $p.ExitCode -in 0, 3010) {
    Start-Process -FilePath "$env:SystemRoot\System32\shutdown.exe" -ArgumentList '/r /t 60 /c "Restarting to finish removing an update (HostPilot)"' -WindowStyle Hidden
    'Restarting in 60 seconds.'
}
