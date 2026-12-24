using Kopuz.V1;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Color = Windows.UI.Color;

namespace Kopuz.KY;

/// <summary>How a music source is drawn wherever it is named: its sign, and the dot that says whether it can be used.</summary>
internal static class KySource
{
    // Never from the theme: a theme made from a cover would turn the green one red.
    private static readonly SolidColorBrush Good = new(Color.FromArgb(255, 46, 194, 90)), Bad = new(Color.FromArgb(255, 232, 62, 62)), Waits = new(Color.FromArgb(255, 150, 150, 150));

    /// <summary>Green while its songs can be played, red while they cannot, grey while the app is still asking.</summary>
    public static SolidColorBrush Dot(bool connected, SourceInfo? source, bool offline) =>
        !connected ? Waits : source is null || source.State == SourceState.AuthExpired || source.State == SourceState.Offline || (offline && !source.WorksOffline) ? Bad : Good;

    /// <summary>A folder for the songs on this PC, and a server for the rest.</summary>
    public static string Glyph(SourceInfo? source) =>
        source?.Service?.Id == "folders" || source?.Service?.Icon?.Value.Contains("folder", StringComparison.Ordinal) == true || source?.Capabilities?.ScanFolders == true ? "\uE8B7" : "\uE753";

    public static IconElement Icon(SourceInfo source) => new FontIcon { Glyph = Glyph(source) };

    /// <summary>Beside items that can be ticked, the others stand as far in as those do.</summary>
    public static void Align(MenuFlyout menu)
    {
        if (!KyLook.On) return;
        foreach (var item in menu.Items)
        {
            if (item.GetType() != typeof(MenuFlyoutItem)) continue;
            item.Resources["MenuFlyoutItemPlaceholderThemeThickness"] = new Thickness(28, 0, 0, 0);
            item.Resources["MenuFlyoutItemDoublePlaceholderThemeThickness"] = new Thickness(48, 0, 0, 0);
        }
    }
}
