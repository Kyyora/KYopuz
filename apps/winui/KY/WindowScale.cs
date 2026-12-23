using System.Runtime.InteropServices;
using Microsoft.UI.Content;

namespace Kopuz;

/// <summary>
/// Draws the whole window at a scale of its own: text, controls, menus and tooltips lay out again and stay sharp.
/// XAML draws a window inside an island, and the bridge that holds the island can override the monitor's scale. Only
/// islands an app creates itself expose their bridge, so this asks the window's island for it the way XAML does.
/// </summary>
internal sealed class WindowScale
{
    // IContentIslandPartner and its get_TEMP_DesktopSiteBridge, in the Windows App SDK this app ships with. Check both
    // when the package is updated: an unknown interface only turns the setting off.
    private static readonly Guid IslandPartner = new("70ce8275-8d05-5222-a00b-41f9f9b2150c");
    private const int SiteBridgeSlot = 7;

    private const uint SizeOnly = 0x0002 | 0x0004 | 0x0010; // SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left, Top, Right, Bottom;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetSiteBridge(IntPtr island, out IntPtr bridge);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr window, out Rect rect);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    private readonly DesktopChildSiteBridge _bridge;

    private WindowScale(DesktopChildSiteBridge bridge) => _bridge = bridge;

    /// <summary>The scale of the window on this thread, once its content has loaded, or null when it can't be changed.</summary>
    public static WindowScale? Find()
    {
        foreach (var island in ContentIsland.FindAllForCurrentThread())
            if (Bridge(island) is DesktopChildSiteBridge bridge) return new WindowScale(bridge);
        return null;
    }

    private static DesktopSiteBridge? Bridge(ContentIsland island)
    {
        var id = IslandPartner;
        if (Marshal.QueryInterface(((WinRT.IWinRTObject)island).NativeObject.ThisPtr, ref id, out var partner) < 0) return null;
        try
        {
            var entry = Marshal.ReadIntPtr(Marshal.ReadIntPtr(partner), SiteBridgeSlot * IntPtr.Size);
            if (Marshal.GetDelegateForFunctionPointer<GetSiteBridge>(entry)(partner, out var bridge) < 0 || bridge == IntPtr.Zero) return null;
            try { return DesktopSiteBridge.FromAbi(bridge); }
            finally { Marshal.Release(bridge); }
        }
        finally
        {
            Marshal.Release(partner);
        }
    }

    /// <summary>Replaces the monitor's scale, so it must include it. Windows offers no way back to following the monitor.</summary>
    public void Set(double scale)
    {
        if (_bridge.IsClosed) return;
        _bridge.OverrideScale = (float)scale;
        // The island keeps its old size until its window is resized; the pair reaches XAML as one change.
        var window = Microsoft.UI.Win32Interop.GetWindowFromWindowId(_bridge.WindowId);
        if (!GetWindowRect(window, out var rect)) return;
        var (width, height) = (rect.Right - rect.Left, rect.Bottom - rect.Top);
        if (width <= 0 || height <= 1) return;
        SetWindowPos(window, IntPtr.Zero, 0, 0, width, height - 1, SizeOnly);
        SetWindowPos(window, IntPtr.Zero, 0, 0, width, height, SizeOnly);
    }
}
