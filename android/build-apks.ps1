<#
  Builds the two HostPilot Android apps without Gradle, using only the Android SDK build tools and a JDK:
    app    -> server\agents\HostPilot.apk       (technician app: the console on a phone)
    agent  -> server\agents\HostPilotAgent.apk  (the agent installed on managed phones and tablets)

  Needs: JDK 17+ (javac, jar, keytool), Android SDK with platforms;android-34 and build-tools;34.0.0.
  Signing key: %USERPROFILE%\.hostpilot\android-signing.jks (created on the first run, password in
  android-signing.properties next to it). Keep a backup of both files: Android only installs an update
  over an existing app when it is signed with the same key.

  Usage:  powershell -ExecutionPolicy Bypass -File android\build-apks.ps1 [-Only agent|app]
#>
param(
  [string]$Sdk = $(if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA\Android\Sdk" }),
  [string]$KeyDir = "$env:USERPROFILE\.hostpilot",
  [ValidateSet('', 'agent', 'app')][string]$Only = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$out = Join-Path (Split-Path -Parent $root) 'server\agents'
$bt = Join-Path $Sdk 'build-tools\34.0.0'
$androidJar = Join-Path $Sdk 'platforms\android-34\android.jar'
foreach ($p in $bt, $androidJar) { if (-not (Test-Path $p)) { throw "Missing $p (install it with sdkmanager)" } }
$jdk = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME 'bin' } else { Split-Path (Get-Command javac).Source }

function Invoke-Tool([string]$exe, [string[]]$argv) {
  & $exe @argv
  if ($LASTEXITCODE -ne 0) { throw "$([IO.Path]::GetFileName($exe)) failed (exit $LASTEXITCODE)" }
}

# ---- signing key ----
$ks = Join-Path $KeyDir 'android-signing.jks'
$ksProps = Join-Path $KeyDir 'android-signing.properties'
if (-not (Test-Path $ks)) {
  New-Item -ItemType Directory -Force $KeyDir | Out-Null
  $pw = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
  Invoke-Tool (Join-Path $jdk 'keytool.exe') @('-genkeypair', '-keystore', $ks, '-storetype', 'PKCS12', '-alias', 'hostpilot', '-keyalg', 'RSA', '-keysize', '3072',
    '-validity', '12000', '-storepass', $pw, '-keypass', $pw, '-dname', 'CN=HostPilot RMM')
  Set-Content $ksProps "password=$pw" -Encoding ascii
  Write-Host "Created signing key $ks. Back it up together with $ksProps."
}
$ksPass = (@(Get-Content $ksProps) -match '^password=' | Select-Object -First 1).Substring(9)

# one version for both apps: minutes since 2024-01-01 (always increases, fits Android's versionCode)
$now = Get-Date
$versionCode = [int][math]::Floor(($now.ToUniversalTime() - [datetime]'2024-01-01').TotalMinutes)
$versionName = '1.' + $now.ToString('yyMMdd') + '.' + $now.ToString('HHmm')

function Build-Apk([string]$module, [string]$package, [string]$outName) {
  $src = Join-Path $root "$module\src\main"
  $b = Join-Path $root "$module\build\manual"
  if (Test-Path $b) { Remove-Item -Recurse -Force $b }
  $gen = Join-Path $b 'gen'; $cls = Join-Path $b 'classes'
  New-Item -ItemType Directory -Force $gen, $cls | Out-Null

  # the source manifest has no package attribute (Gradle sets it from 'namespace'), so add it here
  $manifest = Join-Path $b 'AndroidManifest.xml'
  $m = Get-Content (Join-Path $src 'AndroidManifest.xml') -Raw
  $m = $m -replace '<manifest xmlns:android="http://schemas.android.com/apk/res/android"', "<manifest xmlns:android=`"http://schemas.android.com/apk/res/android`" package=`"$package`""
  [IO.File]::WriteAllText($manifest, $m)

  Write-Host "[$module] resources"
  Invoke-Tool "$bt\aapt2.exe" @('compile', '--dir', (Join-Path $src 'res'), '-o', "$b\res.zip")
  Invoke-Tool "$bt\aapt2.exe" @('link', '-I', $androidJar, '--manifest', $manifest, '--min-sdk-version', '26', '--target-sdk-version', '34',
    '--version-code', "$versionCode", '--version-name', $versionName, '--java', $gen, '-o', "$b\base.apk", "$b\res.zip", '--auto-add-overlay')

  $pkgDir = Join-Path $gen ($package -replace '\.', '\')
  New-Item -ItemType Directory -Force $pkgDir | Out-Null
  [IO.File]::WriteAllText((Join-Path $pkgDir 'BuildConfig.java'), @"
package $package;
public final class BuildConfig {
  public static final boolean DEBUG = false;
  public static final String APPLICATION_ID = "$package";
  public static final String BUILD_TYPE = "release";
  public static final int VERSION_CODE = $versionCode;
  public static final String VERSION_NAME = "$versionName";
}
"@)

  Write-Host "[$module] compile"
  $files = @(Get-ChildItem (Join-Path $src 'java'), $gen -Recurse -Filter *.java | ForEach-Object { $_.FullName })
  $argFile = Join-Path $b 'sources.txt'
  [IO.File]::WriteAllLines($argFile, ($files | ForEach-Object { '"' + ($_ -replace '\\', '/') + '"' }))
  Invoke-Tool (Join-Path $jdk 'javac.exe') @('--release', '17', '-encoding', 'UTF-8', '-nowarn', '-Xlint:-options', '-classpath', $androidJar, '-d', $cls, "@$argFile")
  Invoke-Tool (Join-Path $jdk 'jar.exe') @('cf', "$b\classes.jar", '-C', $cls, '.')
  Invoke-Tool "$bt\d8.bat" @('--release', '--min-api', '26', '--lib', $androidJar, '--output', $b, "$b\classes.jar")

  Write-Host "[$module] package and sign"
  Copy-Item "$b\base.apk" "$b\unsigned.apk"
  Push-Location $b
  try { Invoke-Tool "$bt\aapt.exe" @('add', 'unsigned.apk', 'classes.dex') | Out-Null } finally { Pop-Location }
  Invoke-Tool "$bt\zipalign.exe" @('-p', '-f', '4', "$b\unsigned.apk", "$b\aligned.apk")
  $final = Join-Path $out $outName
  Invoke-Tool "$bt\apksigner.bat" @('sign', '--ks', $ks, '--ks-key-alias', 'hostpilot', '--ks-pass', "pass:$ksPass", '--key-pass', "pass:$ksPass",
    '--min-sdk-version', '26', '--out', $final, "$b\aligned.apk")
  Invoke-Tool "$bt\apksigner.bat" @('verify', '--min-sdk-version', '26', $final)
  Remove-Item "$final.idsig" -ErrorAction SilentlyContinue
  Write-Host ("[$module] {0} ({1:N0} KB, version {2} / {3})" -f $final, ((Get-Item $final).Length / 1KB), $versionName, $versionCode)
}

if ($Only -ne 'agent') { Build-Apk 'app' 'com.hostpilot.rmm' 'HostPilot.apk' }
if ($Only -ne 'app') {
  Build-Apk 'agent' 'com.hostpilot.agent' 'HostPilotAgent.apk'
  # the server tells enrolled phones about newer agent builds from this file
  [IO.File]::WriteAllText((Join-Path $out 'HostPilotAgent.json'), (@{ versionCode = $versionCode; versionName = $versionName } | ConvertTo-Json -Compress))
}
