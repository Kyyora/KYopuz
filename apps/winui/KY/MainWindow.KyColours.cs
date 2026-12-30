using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media;

namespace Kopuz;

/// <summary>
/// Other colours for the window that is already there. Kopuz makes new brushes and turns the whole window to its other
/// theme and back, so that every part of it looks them up again: with a theme that follows the cover, twice for every
/// song. Here the brushes that are in use take the new colours, and nothing has to be looked up or laid out.
/// </summary>
public sealed partial class MainWindow
{
    /// <summary>While the colours change in place: whoever listens and only holds the app's brushes has nothing to do.</summary>
    internal static bool KyInPlace { get; private set; }

    private bool KyRecolour(Palette? palette, bool dark, ElementTheme requested)
    {
        if (palette is null || !_kyPainted || Root.RequestedTheme != requested || Root.Background is not SolidColorBrush ground) return false;
        var (shown, make) = global::Kopuz.Theme.KyColours;
        if (shown is null) return false;
        var pairs = new List<(SolidColorBrush Old, SolidColorBrush New)>(320);
        var plain = new List<(object Key, object Value)>();
        foreach (var (key, value) in make(palette, dark))
        {
            if (!shown.TryGetValue(key, out var has)) return false;
            if (value is SolidColorBrush fresh && has is SolidColorBrush old) pairs.Add((old, fresh));
            else if (value is Windows.UI.Color && has is Windows.UI.Color) plain.Add((key, value));
            else return false;
        }
        if (pairs.Count + plain.Count != shown.Count) return false;
        foreach (var (key, value) in plain) shown[key] = value;
        foreach (var (old, fresh) in pairs)
            if (old.Color != fresh.Color) old.Color = fresh.Color;
        ground.Color = Palette.Parse(palette.Bg);
        KyInPlace = true;
        try { global::Kopuz.Theme.NotifyChanged(); }
        finally { KyInPlace = false; }
        UpdateBackdrop();
        return true;
    }

    /// <summary>Whether the brushes in use are those of a palette.</summary>
    private bool _kyPainted;
}
