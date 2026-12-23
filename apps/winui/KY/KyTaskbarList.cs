using System.Runtime.InteropServices;

namespace Kopuz.KY;

/// <summary>
/// Windows' ITaskbarList3, called by hand: a native build has none of .NET's own COM support, which the app's taskbar
/// buttons were written for. Every failure is a COMException, which its callers expect: without a taskbar (Explorer is
/// starting again) Windows answers "not implemented", and .NET would make another exception of that.
/// </summary>
internal sealed class KyTaskbarList
{
    private readonly IntPtr _it;

    public KyTaskbarList()
    {
        var (type, face) = (new Guid("56FDF344-FD6D-11d0-958A-006097C9A090"), new Guid("ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf"));
        Check(CoCreateInstance(ref type, IntPtr.Zero, 1 /* in this process */, ref face, out _it));
    }

    public void HrInit() => Check(Slot<Plain>(3)(_it));

    public void SetProgressValue(IntPtr window, ulong completed, ulong total) => Check(Slot<Value>(9)(_it, window, completed, total));

    public void SetProgressState(IntPtr window, int flags) => Check(Slot<State>(10)(_it, window, flags));

    public int ThumbBarAddButtons<T>(IntPtr window, uint count, T[] buttons) where T : struct => Send(15, window, count, buttons);

    public int ThumbBarUpdateButtons<T>(IntPtr window, uint count, T[] buttons) where T : struct => Send(16, window, count, buttons);

    private int Send<T>(int slot, IntPtr window, uint count, T[] buttons) where T : struct
    {
        var size = Marshal.SizeOf<T>();
        var block = Marshal.AllocHGlobal(size * buttons.Length);
        try
        {
            for (var i = 0; i < buttons.Length; i++) Marshal.StructureToPtr(buttons[i], block + i * size, false);
            return Slot<Buttons>(slot)(_it, window, count, block);
        }
        finally { Marshal.FreeHGlobal(block); }
    }

    private static void Check(int result)
    {
        if (result < 0) throw new COMException(null, result);
    }

    private T Slot<T>(int at) where T : Delegate => Marshal.GetDelegateForFunctionPointer<T>(Marshal.ReadIntPtr(Marshal.ReadIntPtr(_it), at * IntPtr.Size));

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int Plain(IntPtr it);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int Value(IntPtr it, IntPtr window, ulong completed, ulong total);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int State(IntPtr it, IntPtr window, int flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int Buttons(IntPtr it, IntPtr window, uint count, IntPtr buttons);

    [DllImport("ole32.dll")]
    private static extern int CoCreateInstance(ref Guid type, IntPtr outer, uint where, ref Guid face, out IntPtr made);
}
