# Signed-in user sessions: the agent runs as SYSTEM in session 0, so anything the user should see or hear has to be
# started in their session, as them. Used by session.lock / session.message / session.ring.
if (-not ('HostPilotSession.S' -as [type])) {
    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace HostPilotSession {
  public class Info { public int Id; public string User; public string Station; public override string ToString() { return User + " (" + (Station == "Console" ? "at the computer" : Station) + ")"; } }
  public static class S {
    [StructLayout(LayoutKind.Sequential)] struct WTS_SESSION_INFO { public int SessionId; public IntPtr pWinStationName; public int State; }
    // CharSet.Unicode: the W versions, whose strings are read with PtrToStringUni below
    [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool WTSEnumerateSessions(IntPtr server, int reserved, int version, out IntPtr info, out int count);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr p);
    [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool WTSQuerySessionInformation(IntPtr server, int session, int cls, out IntPtr buf, out int bytes);
    [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQueryUserToken(int session, out IntPtr token);
    [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool WTSSendMessage(IntPtr server, int session, string title, int titleLen, string msg, int msgLen, int style, int timeout, out int response, bool wait);
    [DllImport("userenv.dll", SetLastError = true)] static extern bool CreateEnvironmentBlock(out IntPtr env, IntPtr token, bool inherit);
    [DllImport("userenv.dll")] static extern bool DestroyEnvironmentBlock(IntPtr env);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUser(IntPtr token, string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
      public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
      public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
      public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    static string Query(int session, int cls) {
      IntPtr buf; int bytes;
      if (!WTSQuerySessionInformation(IntPtr.Zero, session, cls, out buf, out bytes)) return "";
      try { return Marshal.PtrToStringUni(buf) ?? ""; } finally { WTSFreeMemory(buf); }
    }

    /** Sessions where someone is signed in and connected (at the computer or over Remote Desktop). */
    public static Info[] Active() {
      IntPtr p; int n;
      var list = new List<Info>();
      if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out p, out n)) throw new Win32Exception();
      try {
        int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
        for (int i = 0; i < n; i++) {
          var s = (WTS_SESSION_INFO)Marshal.PtrToStructure(new IntPtr(p.ToInt64() + i * size), typeof(WTS_SESSION_INFO));
          if (s.State != 0 || s.SessionId == 0) continue; // 0 = WTSActive
          string user = Query(s.SessionId, 5); // WTSUserName
          if (user.Length == 0) continue;
          string domain = Query(s.SessionId, 7);
          list.Add(new Info { Id = s.SessionId, User = (domain.Length > 0 ? domain + "\\" : "") + user, Station = Marshal.PtrToStringUni(s.pWinStationName) ?? "" });
        }
      } finally { WTSFreeMemory(p); }
      return list.ToArray();
    }

    /** Starts a program in the session as its signed-in user (needs SYSTEM). Returns the process id. */
    public static int Run(int session, string cmd) {
      IntPtr token, env = IntPtr.Zero;
      if (!WTSQueryUserToken(session, out token)) throw new Win32Exception();
      try {
        CreateEnvironmentBlock(out env, token, false);
        var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); si.lpDesktop = "winsta0\\default";
        PROCESS_INFORMATION pi;
        // CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW
        if (!CreateProcessAsUser(token, null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x00000400 | 0x08000000, env, null, ref si, out pi)) throw new Win32Exception();
        CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        return pi.dwProcessId;
      } finally {
        if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
        CloseHandle(token);
      }
    }

    /** Shows a message box in the session without waiting for it to be closed. */
    public static void Message(int session, string title, string text) {
      int response;
      // MB_OK | MB_ICONINFORMATION | MB_SYSTEMMODAL (on top) | MB_SETFOREGROUND
      if (!WTSSendMessage(IntPtr.Zero, session, title, title.Length * 2, text, text.Length * 2, 0x40 | 0x1000 | 0x10000, 0, out response, false)) throw new Win32Exception();
    }
  }
}
'@
}
$IsSystem = [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem

# Starts a command line in the user's session: as them when the agent runs as SYSTEM, otherwise (testing by hand) here.
function Start-InSession($Session, [string]$Exe, [string]$Arguments) {
    if ($IsSystem) { [void][HostPilotSession.S]::Run($Session.Id, "`"$Exe`" $Arguments") }
    else { Start-Process -FilePath $Exe -ArgumentList $Arguments -WindowStyle Hidden }
}

function Get-SignedInSessions {
    $s = @([HostPilotSession.S]::Active())
    if (-not $s.Count) { throw 'Nobody is signed in to this computer.' }
    $s
}
