# name: File hash and signature check
# category: Security
# description: Calculates the SHA256 hash (or MD5/SHA1/SHA512 via Algorithm) of a file, or of every file in a folder, with size, dates and signature. Set FilePath; set Expected to compare against a known hash (fails on mismatch).
# timeout: 600
# Settings: change here, or add script parameters with the same names
if (-not $FilePath) { $FilePath = '' }
if (-not $Algorithm) { $Algorithm = 'SHA256' }
if (-not $Expected) { $Expected = '' }
$Algorithm = "$Algorithm".ToUpper()
if ($Algorithm -notin 'MD5', 'SHA1', 'SHA256', 'SHA384', 'SHA512') { "Unsupported Algorithm '$Algorithm'. Use MD5, SHA1, SHA256, SHA384 or SHA512."; exit 1 }
if (-not $FilePath) { 'Set the FilePath parameter (a file, or a folder to hash every file in it).'; exit 1 }
$FilePath = [Environment]::ExpandEnvironmentVariables("$FilePath".Trim([char[]]'" '))
if (-not (Test-Path -LiteralPath $FilePath)) { "Not found: $FilePath"; exit 1 }
$item = Get-Item -LiteralPath $FilePath -Force
$files = if ($item.PSIsContainer) { @(Get-ChildItem -LiteralPath $FilePath -File -Force -ErrorAction SilentlyContinue | Select-Object -First 500) } else { @($item) }
$mismatch = $false
foreach ($f in $files) {
  try { $h = (Get-FileHash -LiteralPath $f.FullName -Algorithm $Algorithm -ErrorAction Stop).Hash } catch { "$($f.FullName): cannot read ($($_.Exception.Message))"; continue }
  $sig = Get-AuthenticodeSignature -LiteralPath $f.FullName -ErrorAction SilentlyContinue
  $signer = if ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -match 'CN=("?)([^,"]+)\1') { "valid, $($Matches[2])" } else { "$($sig.Status)" }
  $f.FullName
  "  $Algorithm  $h"
  "  Size      {0:N0} bytes" -f $f.Length
  "  Created   $($f.CreationTime.ToString('yyyy-MM-dd HH:mm'))   Modified $($f.LastWriteTime.ToString('yyyy-MM-dd HH:mm'))"
  "  Signature $signer"
  if ($f.VersionInfo -and $f.VersionInfo.CompanyName) { "  Version   $($f.VersionInfo.FileVersion) ($($f.VersionInfo.CompanyName))" }
  if ($Expected -and -not $item.PSIsContainer) {
    if ($h -eq "$Expected".Trim()) { '  MATCH: the hash equals the expected value.' } else { '  MISMATCH: the hash differs from the expected value!'; $mismatch = $true }
  }
  ''
}
if ($Expected -and $item.PSIsContainer) {
  $hit = $false
  foreach ($f in $files) { if ((Get-FileHash -LiteralPath $f.FullName -Algorithm $Algorithm -ErrorAction SilentlyContinue).Hash -eq "$Expected".Trim()) { "File matching the expected hash: $($f.FullName)"; $hit = $true } }
  if (-not $hit) { 'No file in the folder matches the expected hash.' }
}
'Tip: paste the SHA256 into virustotal.com to see if it is known malware.'
if ($mismatch) { exit 1 }
