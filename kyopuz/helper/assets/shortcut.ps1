$ErrorActionPreference = 'Stop'
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($env:KY_AT)
$link.TargetPath = $env:KY_TO
$link.WorkingDirectory = Split-Path $env:KY_TO
$link.IconLocation = "$env:KY_TO,0"
$link.Description = 'KYopuz music player'
$link.Save()
try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential, Pack = 4)] public struct KyKey { public Guid Id; public uint Pid; }
[StructLayout(LayoutKind.Explicit, Size = 24)] public struct KyValue { [FieldOffset(0)] public ushort Type; [FieldOffset(8)] public IntPtr Text; }
[ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IKyStore {
    void GetCount(out uint count); void GetAt(uint i, out KyKey key); void GetValue(ref KyKey key, out KyValue value);
    void SetValue(ref KyKey key, ref KyValue value); void Commit();
}
public static class KyLink {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHGetPropertyStoreFromParsingName(string path, IntPtr context, int flags, ref Guid id, out IKyStore store);
    public static void Name(string path, string id) {
        var iid = typeof(IKyStore).GUID; IKyStore store;
        SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 2, ref iid, out store);
        var key = new KyKey { Id = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Pid = 5 };
        var value = new KyValue { Type = 31, Text = Marshal.StringToCoTaskMemUni(id) };
        store.SetValue(ref key, ref value); store.Commit();
        Marshal.FreeCoTaskMem(value.Text); Marshal.ReleaseComObject(store);
    }
}
'@
    [KyLink]::Name($env:KY_AT, $env:KY_ID)
} catch { Write-Output "the icon works, but it has no identity: $_" }
