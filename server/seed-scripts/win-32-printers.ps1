# name: Printers and print queues
# category: Inventory
# description: Installed printers with driver, port and status, the jobs waiting in each queue, and the IP address behind each network printer port (report only)
# timeout: 120
$sp = Get-Service Spooler -ErrorAction SilentlyContinue
"Print Spooler: $($sp.Status) (start type $($sp.StartType))"
if ($sp.Status -ne 'Running') { 'The Print Spooler is not running, so printers cannot be listed.'; exit 0 }
''
$ports = @{}
Get-PrinterPort -ErrorAction SilentlyContinue | ForEach-Object { $ports[$_.Name] = $(if ($_.PrinterHostAddress) { $_.PrinterHostAddress } else { $_.Description }) }
'=== Printers ==='
$printers = @(Get-Printer -ErrorAction SilentlyContinue)
$printers | Sort-Object Name | ForEach-Object {
  $jobs = @(Get-PrintJob -PrinterName $_.Name -ErrorAction SilentlyContinue)
  [pscustomobject]@{
    Printer = $_.Name
    Status  = $_.PrinterStatus
    Driver  = $_.DriverName
    Port    = $_.PortName
    Address = $ports[$_.PortName]
    Shared  = $(if ($_.Shared) { "yes ($($_.ShareName))" } else { 'no' })
    Jobs    = $jobs.Count
  }
} | Format-Table -AutoSize -Wrap | Out-String -Width 220
'=== Jobs in the queues ==='
$all = foreach ($p in $printers) { Get-PrintJob -PrinterName $p.Name -ErrorAction SilentlyContinue | ForEach-Object {
  [pscustomobject]@{ Printer = $p.Name; Id = $_.Id; Document = $_.DocumentName; User = $_.UserName; Status = $_.JobStatus; Pages = $_.TotalPages
    Submitted = $(if ($_.SubmittedTime) { $_.SubmittedTime.ToString('yyyy-MM-dd HH:mm') }) } } }
if ($all) {
  $all | Format-Table -AutoSize -Wrap | Out-String -Width 220
  $old = @($all | Where-Object { $_.Submitted -and ([datetime]$_.Submitted) -lt (Get-Date).AddHours(-1) })
  if ($old.Count) { "$($old.Count) job(s) have been waiting more than an hour. The 'Clear stuck print jobs' script removes them." }
} else { 'No print jobs are waiting.' }
