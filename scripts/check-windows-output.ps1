param([Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'

# Ask Windows for the label inherited by a new artifact, including in custom output directories.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class FileIntegrity {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetNamedSecurityInfoW(string path, int type, int info,
        IntPtr owner, IntPtr group, IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetAce(IntPtr acl, int index, out IntPtr ace);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    public static int Read(string path) {
        IntPtr acl, descriptor;
        uint error = GetNamedSecurityInfoW(path, 1, 0x10, IntPtr.Zero, IntPtr.Zero,
            IntPtr.Zero, out acl, out descriptor);
        if (error != 0) throw new Win32Exception((int)error);
        try {
            if (acl != IntPtr.Zero) {
                int count = (ushort)Marshal.ReadInt16(acl, 4);
                for (int i = 0; i < count; i++) {
                    IntPtr ace;
                    if (!GetAce(acl, i, out ace)) throw new Win32Exception();
                    if (Marshal.ReadByte(ace) == 0x11)
                        return Marshal.ReadInt32(ace, 16); // first RID of the mandatory label SID
                }
            }
            return 8192; // Unlabelled files run at Medium.
        } finally { LocalFree(descriptor); }
    }
}
'@
$directory = [IO.Directory]::CreateDirectory($OutputDirectory)
$probe = Join-Path $directory.FullName ([IO.Path]::GetRandomFileName())
[IO.File]::Open($probe, 'CreateNew', 'Write', 'None').Dispose()
try {
  if ([FileIntegrity]::Read($probe) -lt 8192) {
    throw "Windows release files would inherit Low integrity in '$($directory.FullName)'. Package from a normal user directory or set electron-builder directories.output to a normal release directory."
  }
} finally {
  [IO.File]::Delete($probe)
}
