# name: Unsigned running programs
# category: Security
# description: Checks the digital signature of every running program and lists those that are unsigned or have a broken signature, with path, process IDs, command line and company; also summarises signers of everything else
# timeout: 600
$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath })
$byPath = $procs | Group-Object ExecutablePath
"$($procs.Count) processes, $(@($byPath).Count) different programs."
''
$bad = @(); $signers = @{}
foreach ($g in $byPath) {
  $path = $g.Name
  $sig = Get-AuthenticodeSignature -LiteralPath $path -ErrorAction SilentlyContinue
  $status = if ($sig) { "$($sig.Status)" } else { 'Unknown' }
  if ($status -eq 'Valid') {
    $cn = if ($sig.SignerCertificate.Subject -match 'CN=("?)([^,"]+)\1') { $Matches[2] } else { $sig.SignerCertificate.Subject }
    $signers[$cn] = [int]$signers[$cn] + 1
    continue
  }
  $vi = (Get-Item -LiteralPath $path -ErrorAction SilentlyContinue).VersionInfo
  $first = $g.Group | Select-Object -First 1
  $bad += [pscustomobject]@{
    Status  = $status
    Program = $path
    PIDs    = ($g.Group.ProcessId | Select-Object -First 6) -join ','
    Company = $vi.CompanyName
    Created = (Get-Item -LiteralPath $path -ErrorAction SilentlyContinue).CreationTime
    Command = "$($first.CommandLine)".Substring(0, [math]::Min(200, "$($first.CommandLine)".Length))
  }
}
if ($bad.Count) {
  "=== $($bad.Count) program(s) without a valid signature ==="
  $bad | Sort-Object Status, Program | ForEach-Object {
    "[$($_.Status)] $($_.Program)"
    "    PIDs $($_.PIDs); company: $(if ($_.Company) { $_.Company } else { '(none)' }); file created $(if ($_.Created) { $_.Created.ToString('yyyy-MM-dd') })"
    if ($_.Command) { "    $($_.Command)" }
  }
  ''
  'NotSigned is common for small or in-house tools; HashMismatch means the file was changed after signing and deserves a close look.'
  'Programs in AppData, Temp or Downloads that are unsigned are the most suspicious.'
} else { 'Every running program has a valid signature.' }
''
'=== Signers of the other programs ==='
$signers.GetEnumerator() | Sort-Object Value -Descending | ForEach-Object { "{0,4}  {1}" -f $_.Value, $_.Key }
