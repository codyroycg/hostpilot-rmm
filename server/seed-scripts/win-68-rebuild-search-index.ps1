# name: Rebuild Windows Search index
# category: Maintenance
# description: Deletes and rebuilds the Windows Search index (fixes Start menu, Outlook and File Explorer search not finding things). Search results are incomplete for a while as the index is rebuilt in the background.
# timeout: 300
$svc = Get-Service WSearch -ErrorAction SilentlyContinue
if (-not $svc) { 'Windows Search is not installed on this computer.'; exit 0 }
if ($svc.StartType -eq 'Disabled') { 'Windows Search is disabled on this computer, so there is no index to rebuild.'; exit 0 }
$key = 'HKLM:\SOFTWARE\Microsoft\Windows Search'
$data = (Get-ItemProperty $key -ErrorAction SilentlyContinue).DataDirectory
if (-not $data) { $data = "$env:ProgramData\Microsoft\Search\Data\" }
$data = [Environment]::ExpandEnvironmentVariables($data)
$before = (Get-ChildItem $data -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
"Index location: $data ({0:N0} MB)" -f ($before / 1MB)
'Stopping Windows Search...'
Stop-Service WSearch -Force -ErrorAction SilentlyContinue
$t = 0; while ((Get-Service WSearch).Status -ne 'Stopped' -and $t -lt 30) { Start-Sleep 1; $t++ }
if ((Get-Service WSearch).Status -ne 'Stopped') {
  $p = Get-CimInstance Win32_Service -Filter "Name='WSearch'"
  if ($p.ProcessId) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Start-Sleep 2 }
}
# The documented way: mark setup as incomplete so the service recreates the index on start
Set-ItemProperty $key -Name SetupCompletedSuccessfully -Value 0 -Type DWord
$apps = Join-Path $data 'Applications\Windows'
Get-ChildItem $apps -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^Windows\.(edb|db)$|^Windows-gather\.db$|^Windows-usn\.db$' } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
'Starting Windows Search...'
Start-Service WSearch -ErrorAction SilentlyContinue
Start-Sleep 5
$s = (Get-Service WSearch).Status
"Windows Search is $s."
if ($s -ne 'Running') { 'The service did not start. Check the System event log.'; exit 1 }
'The index is being rebuilt. This can take from minutes to several hours depending on the amount of mail and files.'
