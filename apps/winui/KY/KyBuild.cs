using System.Runtime.InteropServices;

namespace Kopuz.KY;

/// <summary>What this build is: KYopuz's own, built from Kopuz's source with this folder added.</summary>
internal static class KyBuild
{
    /// <summary>The official setup leaves its uninstaller beside the app. Without it this is our own build, which the
    /// official update would close and replace with the official app.</summary>
    public static bool Own { get; } = !File.Exists(Path.Combine(AppContext.BaseDirectory, "Uninstall.exe"));

    /// <summary>Whether no service runs at all. Then the app starts its own at once: asking first and waiting for an answer
    /// that can't come cost about four seconds of every start.</summary>
    public static bool NoService(string pipe) => !WaitNamedPipe($@"\\.\pipe\{pipe}", 1) && Marshal.GetLastPInvokeError() == 2;

    [DllImport("kernel32.dll", EntryPoint = "WaitNamedPipeW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool WaitNamedPipe(string name, uint milliseconds);
}
