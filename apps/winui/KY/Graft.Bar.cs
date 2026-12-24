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

        centre.MaxWidth = look.Bar == LookBar.Line ? double.PositiveInfinity : 640;
        void Widths(double width) => centre.Width = look.Bar == LookBar.Line ? new GridLength(0) : new GridLength(Math.Clamp(width * (width >= 1200 ? .4 : .28), look.ToolsLast && !look.Thick && width < 860 ? 200 : 232, 640));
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
        // Round corners would cut the first and the last letter of bare words.
        foreach (var link in new[] { "TitleLink", "ArtistLink" })
            if (look.Tonal && Part<HyperlinkButton>(bar, link) is { } words) words.CornerRadius = new CornerRadius(0);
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
        if (look.ToolsLast && look.Bar == LookBar.Middle && Part<ColumnDefinition>(bar, "RightColumn") is { } side)
        {
            // Six tools beside the volume: its line gives way before anything is cut off at the column's edge.
            void Room() => Do("bar room", () =>
            {
                // In a narrow window the song's name needs the heart's place; the menu has it too.
                var narrow = side.Width.IsAuto;
                if (heart is not null) heart.MaxWidth = narrow ? 0 : double.PositiveInfinity;
                if (heart is not null) heart.MinWidth = 0;
                meta.ColumnSpacing = narrow ? 10 : 16;
                if (look.Floats) (root.Padding, wash.Margin) = narrow ? (new Thickness(14, 0, 8, 0), new Thickness(-14, 0, -8, 0)) : (new Thickness(24, 0, 20, 0), new Thickness(-24, 0, -20, 0));
                if (narrow || side.ActualWidth <= 0) return;
                var others = extras.Children.OfType<FrameworkElement>().Where(piece => piece != volume && piece.Visibility == Visibility.Visible).Sum(piece => piece.ActualWidth + extras.Spacing);
                var line = side.ActualWidth - others - 42;
                volume.ShowSlider = line >= 56;
                if (line >= 56) volume.SliderWidth = Math.Min(108, line);
            });
            bar.SizeChanged += (_, _) => bar.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, Room);
            extras.SizeChanged += (_, _) => bar.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, Room);
        }
        if (look.ToolsLast && Part<FontIcon>(bar, "DevicesGlyph") is { } output)
        {
            // The app inks this one itself; where it means nothing by it, it is as quiet as the others.
            void Hush()
            {
                if (output.Foreground is Microsoft.UI.Xaml.Media.SolidColorBrush lit && Theme.Brush("TextFillColorPrimaryBrush") is Microsoft.UI.Xaml.Media.SolidColorBrush ink
                    && Theme.Brush("TextFillColorSecondaryBrush") is Microsoft.UI.Xaml.Media.SolidColorBrush quiet && lit.Color == ink.Color && quiet.Color != ink.Color) output.Foreground = quiet;
            }
            output.RegisterPropertyChangedCallback(IconElement.ForegroundProperty, (_, _) => Hush());
            Hush();
        }

        if (look.Bar == LookBar.Line) InLine(bar, root, meta, extras, heart);
        if (look.Floats)
        {
            root.Margin = new Thickness(12, 8, 12, 12);
            root.CornerRadius = new CornerRadius(28);
            root.BorderThickness = new Thickness(0);
            root.Padding = new Thickness(24, 0, 20, 0);
            wash.Margin = new Thickness(-24, 0, -20, 0);
            if (Part<Button>(bar, "CoverButton") is { } front) front.CornerRadius = new CornerRadius(12);
        }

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

    /// <summary>Everything in one row: the buttons, the cover, the song's one line over its time, then the tools.</summary>
    private static void InLine(PlayerBar bar, Grid root, Grid meta, StackPanel extras, ToggleButton? heart)
    {
        foreach (var old in root.Children.OfType<KyTransport>().ToList()) root.Children.Remove(old);
        if (Part<ColumnDefinition>(bar, "LeftColumn") is not { } left || Part<ColumnDefinition>(bar, "RightColumn") is not { } right
            || Part<HyperlinkButton>(bar, "TitleLink") is not { } title || Part<HyperlinkButton>(bar, "ArtistLink") is not { } artist || Holder(meta, title) is not StackPanel lines) return;
        static Border Rule()
        {
            var rule = new Border { Width = 1, Height = 20, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(12, 0, 12, 0) };
            Paint(rule, (Border.BackgroundProperty, "Background", "KyEdge"));
            return rule;
        }
        Letter(Part<TextBlock>(bar, "TitleText"), 12, FontWeights.SemiBold, 16);
        Letter(Part<TextBlock>(bar, "ArtistText"), 11, line: 16);
        root.ColumnSpacing = 0;
        Free(meta, heart);
        root.Children.Remove(meta);
        root.Children.Remove(extras);
        var row = new Grid();
        foreach (var width in new[] { GridLength.Auto, GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto, GridLength.Auto }) row.ColumnDefinitions.Add(new ColumnDefinition { Width = width });
        var at = 0;
        var tools = Rule();
        foreach (var piece in new FrameworkElement[] { new KyTransport { Size = TransportSize.Bar, Buttons = true, VerticalAlignment = VerticalAlignment.Center }, Rule(), meta, tools, extras })
        {
            Grid.SetColumn(piece, at++);
            Grid.SetRow(piece, 0);
            row.Children.Add(piece);
        }
        Grid.SetColumnSpan(row, 3);
        root.Children.Add(row);

        if (Part<Button>(bar, "CoverButton") is { } cover)
        {
            cover.Width = cover.Height = 44;
            cover.CornerRadius = new CornerRadius(4);
        }
        meta.HorizontalAlignment = HorizontalAlignment.Stretch;
        meta.ColumnSpacing = 12;
        lines.Children.Clear();
        lines.Spacing = 1;
        var said = new Grid { ColumnSpacing = 8 };
        said.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        said.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        said.ColumnDefinitions.Add(new ColumnDefinition());
        var dash = new TextBlock { Text = "—", FontSize = 11, VerticalAlignment = VerticalAlignment.Center };
        Ink(dash, "KyFaint");
        Grid.SetColumn(dash, 1);
        Grid.SetColumn(artist, 2);
        foreach (var piece in new UIElement[] { title, dash, artist }) said.Children.Add(piece);
        title.VerticalAlignment = artist.VerticalAlignment = VerticalAlignment.Center;
        said.SizeChanged += (_, args) => title.MaxWidth = Math.Max(60, args.NewSize.Width * .65);
        lines.Children.Add(said);
        lines.Children.Add(new KyTransport { Size = TransportSize.Bar, Buttons = false });
        if (heart is not null)
        {
            Round(heart, 32, 12);
            extras.Children.Insert(0, heart);
        }
        extras.HorizontalAlignment = HorizontalAlignment.Right;
        // The app gives its three columns widths of their own with every size of the window.
        void Whole()
        {
            if (left.MinWidth != 0) left.MinWidth = 0;
            if (!right.Width.IsAuto || right.MinWidth != 0) (right.Width, right.MinWidth) = (GridLength.Auto, 0);
        }
        bar.SizeChanged += (_, _) => Whole();
        Whole();
    }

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
