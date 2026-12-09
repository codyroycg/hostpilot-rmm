# name: Mapped drives and shared folders
# category: Inventory
# description: Network drives mapped by each signed-in user, folders this computer shares (with permissions) and who has them open right now
# timeout: 120
'=== Mapped network drives (users whose profile is loaded) ==='
$maps = foreach ($k in Get-ChildItem 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^S-1-5-21-[\d-]+$' }) {
  $sid = $k.PSChildName
  $user = try { (New-Object Security.Principal.SecurityIdentifier $sid).Translate([Security.Principal.NTAccount]).Value } catch { $sid }
  Get-ChildItem "Registry::HKEY_USERS\$sid\Network" -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
    [pscustomobject]@{ User = $user; Drive = "$($_.PSChildName.ToUpper()):"; Path = $p.RemotePath; ConnectAs = $p.UserName }
  }
}
if ($maps) { $maps | Sort-Object User, Drive | Format-Table -AutoSize | Out-String -Width 220 }
else { 'None found. (Only users who are signed in, or whose profile is loaded, can be checked.)'; '' }

'=== Folders shared by this computer ==='
$shares = @(Get-SmbShare -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch '^(ADMIN|IPC|[A-Z])\$$' -and $_.Name -ne 'print$' })
if (-not $shares.Count) { 'No shared folders (apart from the built-in admin shares).' }
foreach ($s in $shares) {
  "{0}  ->  {1}" -f $s.Name, $s.Path
  if ($s.Description) { "  Description: $($s.Description)" }
  Get-SmbShareAccess -Name $s.Name -ErrorAction SilentlyContinue | ForEach-Object { "  {0,-6} {1,-8} {2}" -f $_.AccessControlType, $_.AccessRight, $_.AccountName }
}
''
'=== Open sessions to this computer ==='
$sess = @(Get-SmbSession -ErrorAction SilentlyContinue)
if ($sess.Count) {
  $sess | Select-Object ClientComputerName, ClientUserName, NumOpens, Dialect, @{ n = 'ConnectedMin'; e = { [math]::Round($_.SecondsExists / 60) } } |
    Format-Table -AutoSize | Out-String -Width 200
} else { 'Nobody is connected to this computer''s shares.' }
