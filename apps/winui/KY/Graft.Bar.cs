using Kopuz.Controls;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;

namespace Kopuz.KY;

internal static partial class Graft
{
    /// <summary>The player bar as the GPUI app has it: the song left, our transport in the middle, the panels, output and volume right.</summary>
    public static void Bar(PlayerBar bar) => Do("bar", () =>
    {
        if (Part<Grid>(bar, "Root") is not { } root || Part<Grid>(bar, "TrackMetaGrid") is not { } meta || Part<StackPanel>(bar, "Extras") is not { } extras
            || Part<ColumnDefinition>(bar, "CenterColumn") is not { } centre) return;
        var look = Looks.Now;
        root.Height = look.BarHeight;
        root.Padding = new Thickness(16, 0, 16, 0);
        Paint(root, (Grid.BorderBrushProperty, "BorderBrush", "KyHairline"));
        // The app clears the bar's own background in this look, so the wash is a layer of its own.
        var wash = new Border { Margin = new Thickness(-16, -1, -16, 0), IsHitTestVisible = false };
        Grid.SetColumnSpan(wash, 3);
        Paint(wash, (Border.BackgroundProperty, "Background", "KyBar"));
        root.Children.Insert(0, wash);

        centre.MaxWidth = 640;
        void Widths(double width) => centre.Width = new GridLength(Math.Clamp(width * (width >= 1200 ? .4 : .28), 232, 640));
        bar.SizeChanged += (_, args) => Widths(args.NewSize.Width);
        Widths(1600);

        // ---- The song ----
        meta.HorizontalAlignment = HorizontalAlignment.Left;
        meta.ColumnSpacing = 16;
        if (Part<Button>(bar, "CoverButton") is { } cover)
        {
            cover.Width = cover.Height = 56;
            cover.CornerRadius = new CornerRadius(6);
            cover.BorderThickness = new Thickness(0);
        }
        Letter(Part<TextBlock>(bar, "TitleText"), 14, FontWeights.Bold, 20);
        Ink(Part<TextBlock>(bar, "TitleText"), "KyStrong");
        Letter(Part<TextBlock>(bar, "ArtistText"), 12, line: 16);
        var heart = Part<ToggleButton>(bar, "FavoriteButton");
        Round(heart, 36, 16, "RoundToggle");

        // ---- The transport ----
        if (Part<Transport>(bar, "TransportBar") is { } old && root.Children.Remove(old))
        {
            var transport = new KyTransport { Size = TransportSize.Bar, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(transport, 1);
            root.Children.Add(transport);
        }

        // ---- The right side ----
        extras.Spacing = 8;
        var more = Part<Button>(bar, "MoreButton");
        Free(root, more);
        foreach (var name in new[] { "QueueToggle", "LyricsToggle" })
        {
            if (Part<ToggleButton>(bar, name) is not { } toggle) continue;
            Round(toggle, 36, look.ToolGlyph);
            if (!look.ToolsLast) Lamp(toggle);
        }
        foreach (var name in new[] { "QuickControlsButton", "DevicesButton", "ExpandButton" }) Round(Part<Button>(bar, name), 36, look.ToolGlyph, "RoundButton");
        Round(more, 36, look.ToolGlyph, "RoundButton");
        foreach (var name in new[] { "QuickControlsButton", "DevicesButton", "ExpandButton" }) Quiet(Part<Button>(bar, name));
        Quiet(more);
        Quiet(heart);
        // It ends in a column that is empty here, and the gap before it.
        var volume = new KyVolume { SliderWidth = 108, Margin = new Thickness(0, 0, -8, 0) };
        var order = new FrameworkElement?[]
        {
            Part<Button>(bar, "SleepPill"), Part<Button>(bar, "SpeedPill"), Part<ToggleButton>(bar, "QueueToggle"), Part<ToggleButton>(bar, "LyricsToggle"),
            Part<Button>(bar, "QuickControlsButton"), Part<Button>(bar, "DevicesButton"), volume, more, Part<Button>(bar, "ExpandButton"),
        };
        if (look.ToolsLast)
        {
            // The old app's: the volume first, then the panels, and the two ways to a player of another size at the end.
            var mini = Part<Button>(bar, "MiniButton");
            Round(mini, 36, look.ToolGlyph, "RoundButton");
            Quiet(mini);
            volume.Margin = new Thickness(0, 0, 8, 0);
            extras.Spacing = 2;
            extras.Margin = new Thickness(0, 0, -8, 0);
            order = [order[0], order[1], volume, .. order[2..6], more, mini, order[8]];
        }
        var strangers = extras.Children.Where(child => child is not AppBarSeparator && !order.Contains(child as FrameworkElement)
            && (child as FrameworkElement)?.Name is not ("Volume" or "MiniButton")).ToList();
        extras.Children.Clear();
        foreach (var piece in order)
            if (piece is not null) extras.Children.Add(piece);
        // A button a newer version brings stands before the menu rather than nowhere.
        foreach (var stranger in strangers) extras.Children.Insert(Math.Max(0, extras.Children.Count - 2), stranger);
        bar.SizeChanged += (_, args) => volume.ShowSlider = args.NewSize.Width >= 900;

        // The mini player has no button here in the GPUI app; it is in the menu.
        if (!look.ToolsLast && Part<MenuFlyout>(bar, "MoreMenu") is { } menu)
            menu.Opening += (_, _) => Do("bar menu", () =>
            {
                if (menu.Items.Count == 0 || menu.Items.Any(item => item.Tag as string == "ky-mini")) return;
                var mini = new MenuFlyoutItem { Text = WireText.T("Mini player"), Icon = new FontIcon { Glyph = "\uE944" }, Tag = "ky-mini" };
                mini.Click += (_, _) => Session.Window.EnterMiniPlayer();
                menu.Items.Insert(0, mini);
                menu.Items.Insert(1, new MenuFlyoutSeparator());
            });
    });

    private static void Quiet(Control? button) => Paint(button, (Control.ForegroundProperty, "Foreground", "TextFillColorSecondaryBrush"));

    /// <summary>A lit panel button: the accent's glyph on a round wash, with a dot under it.</summary>
    private static void Lamp(ToggleButton toggle)
    {
        if (toggle.Content is not FontIcon icon) return;
        toggle.Content = null;
        var dot = new Border { Width = 4, Height = 4, CornerRadius = new CornerRadius(2), VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(0, 0, 0, 3), IsHitTestVisible = false };
        Paint(dot, (Border.BackgroundProperty, "Background", "AccentFillColorDefaultBrush"));
        toggle.Content = new Grid { Width = 36, Height = 36, Children = { icon, dot } };
        void Lit() => dot.Visibility = toggle.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        toggle.RegisterPropertyChangedCallback(ToggleButton.IsCheckedProperty, (_, _) => Lit());
        Lit();
    }
}
