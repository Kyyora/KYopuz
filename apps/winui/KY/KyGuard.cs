using System.Runtime.InteropServices;

namespace Kopuz.KY;

/// <summary>
/// Windows App SDK 1.6 ends the whole app when the mouse still moves over a menu, a tooltip or a web view that is just
/// going away: it asks the part that is gone whether a key waits, and takes no answer for a fault of the app
/// (microsoft-ui-xaml, issue 10127; the same in 1.6.250602001). Here that question is answered with "no key waits", which
/// is what the function itself answers whenever there is none. One jump in this process's copy of the function is
/// pointed there; where the code around it is not exactly the known one, nothing is touched.
/// </summary>
internal static unsafe class KyGuard
{
    private const string Library = "Microsoft.UI.Input.dll";

    // xor ebx,ebx; cmp [rsi+64h],bl; je <end the app>; mov rcx,[rsi+18h]
    private static ReadOnlySpan<byte> Known => [0x33, 0xDB, 0x38, 0x5E, 0x64, 0x74, 0x7D, 0x48, 0x8B, 0x4E, 0x18];
    // mov [rdi+4],bl; mov rbx,[rsp+..]: "no key waits", and back
    private static ReadOnlySpan<byte> Answer => [0x88, 0x5F, 0x04, 0x48, 0x8B, 0x9C, 0x24];
    private const int Jump = 5;
    private const byte ToAnswer = 0x63;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandleW(string name);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")][return: MarshalAs(UnmanagedType.Bool)] private static extern bool VirtualProtect(byte* at, nuint size, uint protect, out uint was);
    [DllImport("kernel32.dll")][return: MarshalAs(UnmanagedType.Bool)] private static extern bool FlushInstructionCache(IntPtr process, byte* at, nuint size);

    /// <summary>Whether the fault is taken care of; null where the app does not carry it.</summary>
    public static bool? On { get; private set; }

    public static void Begin()
    {
        if (On is not null || RuntimeInformation.ProcessArchitecture != Architecture.X64) return;
        if (Environment.GetEnvironmentVariable("KYOPUZ_NO_GUARD") == "1") return;
        try
        {
            var image = (byte*)GetModuleHandleW(Library);
            if (image is null) return;
            On = false;
            var header = image + *(int*)(image + 0x3C);
            var sections = header + 24 + *(ushort*)(header + 20);
            for (var section = 0; section < *(ushort*)(header + 6); section++)
            {
                var about = sections + section * 40;
                if ((*(uint*)(about + 36) & 0x20000000) == 0) continue;   // not code
                var code = new ReadOnlySpan<byte>(image + *(int*)(about + 12), *(int*)(about + 8));
                var at = code.IndexOf(Known);
                if (at < 0) continue;
                var answer = at + Jump + 2 + ToAnswer;
                if (code[(at + 1)..].IndexOf(Known) >= 0 || answer + Answer.Length > code.Length || !code.Slice(answer, Answer.Length).SequenceEqual(Answer)) break;
                var where = image + *(int*)(about + 12) + at + Jump + 1;
                if (!VirtualProtect(where, 1, 0x40, out var was)) break;
                *where = ToAnswer;
                VirtualProtect(where, 1, was, out _);
                FlushInstructionCache(GetCurrentProcess(), where, 1);
                On = true;
                break;
            }
            WindowLog.Write($"ky guard: {(On == true ? "on" : "not the known code, left alone")}");
        }
        catch (Exception error)
        {
            WindowLog.Write($"ky guard: {error.GetType().Name} {error.Message}");
        }
    }
}
