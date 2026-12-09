# name: Outlook data files (OST / PST)
# category: Troubleshooting
# description: Size and age of every Outlook data file (.ost and .pst) in each user profile, with a warning when one nears the 50 GB limit, plus the Outlook mail profiles of signed-in users
# timeout: 300
# Settings: change here, or add a script parameter with the same name
if (-not $WarnGB) { $WarnGB = 40 }
$WarnGB = [double]$WarnGB
$files = foreach ($prof in Get-CimInstance Win32_UserProfile | Where-Object { -not $_.Special -and $_.LocalPath -and (Test-Path -LiteralPath $_.LocalPath) }) {
  $dirs = @((Join-Path $prof.LocalPath 'AppData\Local\Microsoft\Outlook'), (Join-Path $prof.LocalPath 'Documents\Outlook Files'))
  $dirs += @(Get-ChildItem -LiteralPath $prof.LocalPath -Directory -Filter 'OneDrive*' -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'Documents\Outlook Files' })
  foreach ($d in $dirs) {
    Get-ChildItem -LiteralPath $d -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.ost', '.pst' } | ForEach-Object {
      [pscustomobject]@{
        User     = Split-Path $prof.LocalPath -Leaf
        Type     = $_.Extension.TrimStart('.').ToUpper()
        SizeGB   = [math]::Round($_.Length / 1GB, 2)
        Modified = $_.LastWriteTime.ToString('yyyy-MM-dd')
        File     = $_.FullName
      }
    }
  }
}
'=== Outlook data files ==='
if ($files) {
  $files | Sort-Object SizeGB -Descending | Format-Table -AutoSize -Wrap | Out-String -Width 240
  "Total: {0:N1} GB in {1} file(s)" -f (($files | Measure-Object SizeGB -Sum).Sum), @($files).Count
  $big = @($files | Where-Object { $_.SizeGB -ge $WarnGB })
  if ($big.Count) { "WARNING: $($big.Count) file(s) are $WarnGB GB or larger. Outlook stops working well near 50 GB; archive old mail or reduce the 'mail to keep offline' period." }
  $stale = @($files | Where-Object { $_.Type -eq 'OST' -and [datetime]$_.Modified -lt (Get-Date).AddDays(-90) })
  if ($stale.Count) { "$($stale.Count) OST file(s) have not changed in 90+ days; they are probably left over from an old mailbox and can be removed once Outlook is closed." }
} else { 'No Outlook data files found.' }
''
'=== Outlook profiles (users whose profile is loaded) ==='
foreach ($k in Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^S-1-5-21-[\d-]+$' }) {
  $user = try { (New-Object Security.Principal.SecurityIdentifier $k.PSChildName).Translate([Security.Principal.NTAccount]).Value } catch { $k.PSChildName }
  $base = "Registry::HKEY_USERS\$($k.PSChildName)\Software\Microsoft\Office\16.0\Outlook"
  $names = @(Get-ChildItem "$base\Profiles" -ErrorAction SilentlyContinue | ForEach-Object { $_.PSChildName })
  if ($names.Count) {
    $def = (Get-ItemProperty $base -ErrorAction SilentlyContinue).DefaultProfile
    "{0,-30} {1}" -f $user, (($names | ForEach-Object { if ($_ -eq $def) { "$_ (default)" } else { $_ } }) -join ', ')
  }
}
