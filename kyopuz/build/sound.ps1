# ONLY for GitHub's throw-away test machines, never for a real PC: they have no sound card, and Kopuz's service
# does not start without one. Puts in VB-CABLE, a silent stand-in for a sound card (vb-audio.com), whose file
# must be exactly the one we looked at.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'this installs a driver: only for the test machines on GitHub' }
$sha = 'bc44e8974191a5a2427d6c979e2dab08dbb09925f3f435dfa2f0ba3e45b6eb90'
$dir = Join-Path $env:RUNNER_TEMP 'sound'; New-Item -ItemType Directory -Force $dir | Out-Null; $zip = "$dir\cable.zip"
Invoke-WebRequest 'https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip' -OutFile $zip -MaximumRetryCount 4 -RetryIntervalSec 5
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $sha) { throw 'the sound card file is not the one we know' }
Expand-Archive $zip "$dir\cable" -Force

# What Microsoft's devcon tool does for "devcon install": make a device by hand, then give it its driver.
Add-Type -TypeDefinition @'
using System; using System.ComponentModel; using System.Runtime.InteropServices; using System.Text;
public static class HandMade {
    [StructLayout(LayoutKind.Sequential)] struct Info { public int Size; public Guid Class; public uint Inst; public IntPtr Reserved; }
    const string S = "setupapi.dll";
    [DllImport(S, CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetupDiGetINFClassW(string inf, out Guid cls, StringBuilder name, int n, IntPtr need);
    [DllImport(S, SetLastError = true)] static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid cls, IntPtr w);
    [DllImport(S, CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetupDiCreateDeviceInfoW(IntPtr set, string name, ref Guid cls, string text, IntPtr w, int flags, ref Info d);
    [DllImport(S, SetLastError = true)] static extern bool SetupDiSetDeviceRegistryPropertyW(IntPtr set, ref Info d, int what, byte[] data, int n);
    [DllImport(S, SetLastError = true)] static extern bool SetupDiCallClassInstaller(int what, IntPtr set, ref Info d);
    [DllImport("newdev.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool UpdateDriverForPlugAndPlayDevicesW(IntPtr w, string id, string inf, int flags, out bool reboot);
    static void Must(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    public static void Make(string inf, string id) {
        var name = new StringBuilder(64); Guid cls; Must(SetupDiGetINFClassW(inf, out cls, name, 64, IntPtr.Zero));
        var set = SetupDiCreateDeviceInfoList(ref cls, IntPtr.Zero); var d = new Info(); d.Size = Marshal.SizeOf(d);
        Must(SetupDiCreateDeviceInfoW(set, name.ToString(), ref cls, null, IntPtr.Zero, 1, ref d));
        var ids = Encoding.Unicode.GetBytes(id + "\0\0"); Must(SetupDiSetDeviceRegistryPropertyW(set, ref d, 1, ids, ids.Length));
        Must(SetupDiCallClassInstaller(0x19, set, ref d));
    }
    public static void Drive(string inf, string id) { bool reboot; Must(UpdateDriverForPlugAndPlayDevicesW(IntPtr.Zero, id, inf, 1 | 4, out reboot)); }
}
'@
$id = 'VBAudioVACWDM'
function Test-Card { [bool](Get-PnpDevice -Class AudioEndpoint -ErrorAction Ignore | Where-Object { $_.Status -eq 'OK' -and $_.InstanceId -like '*{0.0.0.*' }) }
[HandMade]::Make("$dir\cable\vbMmeCable64_win10.inf", $id)
foreach ($kind in 'win10', 'win7') {   # Windows Server does not always load the newer one
    try {
        if ($kind -eq 'win7') {
            $who = (Get-AuthenticodeSignature "$dir\cable\vbaudio_cable64_win7.cat").SignerCertificate
            $store = [Security.Cryptography.X509Certificates.X509Store]::new('TrustedPublisher', 'LocalMachine'); $store.Open('ReadWrite'); $store.Add($who); $store.Close()
        }
        [HandMade]::Drive("$dir\cable\vbMmeCable64_$kind.inf", $id)
    } catch { "$kind driver: $($_.Exception.InnerException.Message)" }
    foreach ($s in 'AudioEndpointBuilder', 'AudioSrv') { try { Restart-Service $s -Force } catch { "$s : $_" } }
    foreach ($i in 1..10) { if (Test-Card) { break }; Start-Sleep 1 }
    if (Test-Card) { "a silent sound card is in place ($kind)"; exit 0 }
}
Get-PnpDevice | Where-Object { $_.Class -in 'MEDIA', 'AudioEndpoint' } | Format-Table -AutoSize Class, Status, FriendlyName, InstanceId
throw 'no sound card: the app cannot be tested'
