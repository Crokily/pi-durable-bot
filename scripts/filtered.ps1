# Start a program with the token UAC gives an administrator's normal window: the same user, Administrators only for
# deny, medium integrity. The runner's account is Windows' built-in Administrator, which UAC gives its full token also in
# a task with RunLevel Limited: https://learn.microsoft.com/en-us/windows/security/application-security/application-control/user-account-control/settings-and-configuration
#   powershell -File filtered.ps1 <command line>
param([string] $CommandLine)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
public static class Filtered {
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint a, IntPtr b, uint c, IntPtr d, uint e, IntPtr f, out IntPtr result);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int kind, IntPtr data, int size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern int GetLengthSid(IntPtr sid);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr token, string app, string line, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string r, desktop, title; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr process, thread; public int pid, tid; }
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  static IntPtr Bytes(byte[] bytes) { IntPtr p = Marshal.AllocHGlobal(bytes.Length); Marshal.Copy(bytes, 0, p, bytes.Length); return p; }
  static IntPtr Sid(SecurityIdentifier sid) { byte[] bytes = new byte[sid.BinaryLength]; sid.GetBinaryForm(bytes, 0); return Bytes(bytes); }
  public static uint Run(string line) {
    IntPtr own, token;
    Check(OpenProcessToken(GetCurrentProcess(), 0xF01FF, out own));
    Check(CreateRestrictedToken(own, 0x4 /* LUA_TOKEN */, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out token));
    SecurityIdentifier user = WindowsIdentity.GetCurrent().User;
    IntPtr owner = Marshal.AllocHGlobal(IntPtr.Size);
    Marshal.WriteIntPtr(owner, Sid(user));
    Check(SetTokenInformation(token, 4 /* TokenOwner */, owner, IntPtr.Size));
    RawAcl acl = new RawAcl(2, 3);
    foreach (SecurityIdentifier sid in new[] { user, new SecurityIdentifier("S-1-5-18"), new SecurityIdentifier("S-1-5-32-544") })
      acl.InsertAce(acl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x10000000, sid, false, null));
    byte[] aclBytes = new byte[acl.BinaryLength]; acl.GetBinaryForm(aclBytes, 0);
    IntPtr dacl = Marshal.AllocHGlobal(IntPtr.Size);
    Marshal.WriteIntPtr(dacl, Bytes(aclBytes));
    Check(SetTokenInformation(token, 6 /* TokenDefaultDacl */, dacl, IntPtr.Size));
    IntPtr medium = Sid(new SecurityIdentifier("S-1-16-8192"));
    IntPtr label = Marshal.AllocHGlobal(IntPtr.Size * 2);
    Marshal.WriteIntPtr(label, medium);
    Marshal.WriteIntPtr(label, IntPtr.Size, new IntPtr(0x20));
    Check(SetTokenInformation(token, 25 /* TokenIntegrityLevel */, label, IntPtr.Size * 2 + GetLengthSid(medium)));
    STARTUPINFO si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    PROCESS_INFORMATION pi;
    Check(CreateProcessAsUserW(token, null, line, IntPtr.Zero, IntPtr.Zero, false, 0x08000000 /* CREATE_NO_WINDOW */, IntPtr.Zero, null, ref si, out pi));
    WaitForSingleObject(pi.process, 0xFFFFFFFF);
    uint code; GetExitCodeProcess(pi.process, out code);
    return code;
  }
}
'@
exit [int][Filtered]::Run($CommandLine)
