# HostPilot task: play an alarm at full volume for a while, to find the computer. A small window lets whoever is at
# it stop the sound; the volume and mute setting are put back afterwards.
#__ARGS__
#__INCLUDE:_session.ps1__
$secs = [int]$A['seconds']
if ($secs -lt 5 -or $secs -gt 300) { throw 'Ring for 5-300 seconds' }

# runs in the user's session, as them (audio and windows belong to the signed-in user)
$inner = @'
$secs = __SECS__
$cs = '
using System;
using System.Runtime.InteropServices;
namespace HPRing {
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int RegisterControlChangeNotify(IntPtr p); int UnregisterControlChangeNotify(IntPtr p); int GetChannelCount(out uint n);
    int SetMasterVolumeLevel(float l, IntPtr ctx); int SetMasterVolumeLevelScalar(float l, IntPtr ctx);
    int GetMasterVolumeLevel(out float l); int GetMasterVolumeLevelScalar(out float l);
    int SetChannelVolumeLevel(uint c, float l, IntPtr ctx); int SetChannelVolumeLevelScalar(uint c, float l, IntPtr ctx);
    int GetChannelVolumeLevel(uint c, out float l); int GetChannelVolumeLevelScalar(uint c, out float l);
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, IntPtr ctx); int GetMute([MarshalAs(UnmanagedType.Bool)] out bool m);
  }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice { int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator { int EnumAudioEndpoints(int flow, int state, out IntPtr list); int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice d); }
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator { }
  public static class Audio {
    static IAudioEndpointVolume Vol() {
      var e = (IMMDeviceEnumerator)new MMDeviceEnumerator(); IMMDevice d;
      Marshal.ThrowExceptionForHR(e.GetDefaultAudioEndpoint(0, 1, out d)); // speakers, multimedia
      Guid iid = typeof(IAudioEndpointVolume).GUID; object o;
      Marshal.ThrowExceptionForHR(d.Activate(ref iid, 23, IntPtr.Zero, out o));
      return (IAudioEndpointVolume)o;
    }
    public static float Level() { float l; Marshal.ThrowExceptionForHR(Vol().GetMasterVolumeLevelScalar(out l)); return l; }
    public static bool Muted() { bool m; Marshal.ThrowExceptionForHR(Vol().GetMute(out m)); return m; }
    public static void Set(float level, bool mute) {
      var v = Vol();
      Marshal.ThrowExceptionForHR(v.SetMasterVolumeLevelScalar(level, IntPtr.Zero));
      Marshal.ThrowExceptionForHR(v.SetMute(mute, IntPtr.Zero));
    }
  }
}'
Add-Type -TypeDefinition $cs
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$level = $null; $muted = $false
try { $level = [HPRing.Audio]::Level(); $muted = [HPRing.Audio]::Muted(); [HPRing.Audio]::Set(1.0, $false) } catch { }
$media = Join-Path $env:WINDIR 'Media'
$wav = @('Alarm01.wav', 'Ring06.wav', 'Ring01.wav', 'Windows Notify System Generic.wav') | ForEach-Object { Join-Path $media $_ } | Where-Object { Test-Path $_ } | Select-Object -First 1
$player = $null
if ($wav) { $player = New-Object Media.SoundPlayer $wav; $player.PlayLooping() }
try {
    $f = New-Object Windows.Forms.Form
    $f.Text = 'HostPilot'; $f.TopMost = $true; $f.StartPosition = 'CenterScreen'; $f.FormBorderStyle = 'FixedDialog'
    $f.MinimizeBox = $false; $f.MaximizeBox = $false; $f.ClientSize = New-Object Drawing.Size 380, 130
    $l = New-Object Windows.Forms.Label
    $l.Text = 'Your IT team is ringing this computer to find it.'; $l.AutoSize = $false
    $l.SetBounds(16, 18, 348, 44); $l.Font = New-Object Drawing.Font 'Segoe UI', 11
    $b = New-Object Windows.Forms.Button
    $b.Text = 'Stop'; $b.SetBounds(270, 80, 94, 32); $b.DialogResult = 'OK'
    $f.Controls.AddRange(@($l, $b)); $f.AcceptButton = $b
    $t = New-Object Windows.Forms.Timer; $t.Interval = $secs * 1000; $t.add_Tick({ $f.Close() }); $t.Start()
    if ($player) { [void]$f.ShowDialog() }
    else { for ($i = 0; $i -lt $secs; $i++) { [Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Seconds 1 } }
} finally {
    if ($player) { $player.Stop() }
    if ($null -ne $level) { try { [HPRing.Audio]::Set($level, $muted) } catch { } }
}
'@
$inner = $inner.Replace('__SECS__', [string]$secs)
$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))
$ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"

$sessions = @(Get-SignedInSessions)
# ring at the computer itself; only use Remote Desktop sessions when nobody is signed in at the console
$console = @($sessions | Where-Object { $_.Station -eq 'Console' })
if ($console.Count) { $sessions = $console }
$rung = 0
foreach ($s in $sessions) {
    try {
        Start-InSession $s $ps "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand $enc"
        "Ringing for $secs seconds in the session of $s"
        $rung++
    } catch { Write-Warning "Couldn't ring in the session of $s`: $($_.Exception.Message)" }
}
if (-not $rung) { throw 'Could not start the sound in any session.' }
