using Kopuz.Controls;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>Ctrl+K: the box with its keys along the foot, one line to a row, a ring around the chosen one.</summary>
internal static partial class Graft
{
    private const double PaletteRowHeight = 40;

    public static void Palette(CommandPalette palette) => Do("palette", () =>
    {
        if (palette.Children.OfType<Border>().FirstOrDefault() is not { Child: Grid layout } panel || layout.Children.OfType<TextBox>().FirstOrDefault() is not { } input
            || layout.Children.OfType<ScrollViewer>().FirstOrDefault() is not { Content: StackPanel list } scroll
            || layout.Children.OfType<Border>().FirstOrDefault() is not { Child: TextBlock } foot) return;
        panel.CornerRadius = new CornerRadius(12);
        foreach (var state in new[] { "", "PointerOver", "Focused" }) input.Resources[$"TextControlBackground{state}"] = Clear;
        input.PlaceholderText = WireText.T("Search, or type > for commands");
        Paint(input, (TextBox.PlaceholderForegroundProperty, "PlaceholderForeground", "TextFillColorSecondaryBrush"));
        input.Padding = new Thickness(36, 6, 16, 5);
        input.MinHeight = 34;
        layout.Children.Add(new FontIcon { Glyph = "\uE721", FontSize = 14, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(16, 0, 0, 0), IsHitTestVisible = false });
        var line = new Border { Height = 1, VerticalAlignment = VerticalAlignment.Bottom, IsHitTestVisible = false };
        Paint(line, (Border.BackgroundProperty, "Background", "KyHairline"));
        layout.Children.Add(line);
        list.Padding = new Thickness(8, 0, 8, 0);

        var keys = new StackPanel { Orientation = Orientation.Horizontal, Spacing = Looks.Now.Font is null ? 16 : 10, VerticalAlignment = VerticalAlignment.Center };
        foreach (var (names, does) in new (string[] Names, string Does)[] { (["Up", "Down"], "Move"), (["Enter"], "Open"), (["Esc"], "Close") }) keys.Children.Add(Key(does, names));
        var narrows = new StackPanel { Orientation = Orientation.Horizontal, Spacing = Looks.Now.Font is null ? 12 : 8, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
        foreach (var (name, does) in new[] { (">", "Commands"), ("@", "Artists"), ("#", "Albums"), (":", "Playlists") }) narrows.Children.Add(Key(does, name));
        foot.Child = new Grid { Height = 35, Padding = new Thickness(16, 0, 16, 0), Children = { keys, narrows } };
        panel.SizeChanged += (_, args) => narrows.Visibility = args.NewSize.Width < 560 ? Visibility.Collapsed : Visibility.Visible;

        // The app gives it 15 % of the window from the top and 60 % of its height; here it is whole rows, under the title strip.
        void Rows()
        {
            var room = palette.ActualHeight * .78 - 88;
            var most = Math.Min(Math.Clamp(Math.Floor(.6 * room / PaletteRowHeight), 11, 20) * PaletteRowHeight, Math.Max(160, room));
            if (scroll.MaxHeight > most) scroll.MaxHeight = most;
        }
        scroll.RegisterPropertyChangedCallback(FrameworkElement.MaxHeightProperty, (_, _) => Rows());
        void Down()
        {
            var top = Math.Round(32 + Math.Max(16, (palette.ActualHeight - 32) * .15));
            if (panel.Margin.Top != top) panel.Margin = new Thickness(0, top, 0, 0);
        }
        panel.RegisterPropertyChangedCallback(FrameworkElement.MarginProperty, (_, _) => Down());
    });

    private static StackPanel Key(string does, params string[] names)
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        foreach (var name in names) line.Children.Add(Keycap(name));
        var word = new TextBlock { Text = WireText.T(does), FontSize = 10, VerticalAlignment = VerticalAlignment.Center };
        Ink(word, "KyFaint");
        line.Children.Add(word);
        return line;
    }

    /// <summary>One result on one line: a small glyph or its cover, the name, what it is beside it, its keys.</summary>
    public static void PaletteRow(Border row, PaletteItem item) => Do("palette row", () =>
    {
        if (row.Child is not Grid grid || grid.Children.OfType<Border>().FirstOrDefault() is not { Child: Grid art } frame || grid.Children.OfType<StackPanel>().FirstOrDefault() is not { } text) return;
        row.Height = PaletteRowHeight;
        row.Padding = new Thickness(10, 0, 10, 0);
        row.CornerRadius = new CornerRadius(8);
        row.BorderThickness = new Thickness(2);
        var side = item.ArtKey is null ? 11d : 26d;
        grid.ColumnDefinitions[0].Width = new GridLength(side);
        frame.Width = frame.Height = side;
        frame.CornerRadius = new CornerRadius(item.ArtKey is null ? 0 : item.Round ? side / 2 : 5);
        var glyph = art.Children.OfType<FontIcon>().FirstOrDefault();
        if (glyph is not null) glyph.FontSize = 11;

        var words = new Grid { ColumnSpacing = 8 };
        words.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto, MaxWidth = 340 });
        words.ColumnDefinitions.Add(new ColumnDefinition());
        var lines = text.Children.OfType<TextBlock>().ToList();
        for (var at = 0; at < lines.Count; at++)
        {
            text.Children.Remove(lines[at]);
            lines[at].VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(lines[at], at);
            if (at < 2) words.Children.Add(lines[at]);
        }
        if (lines.Count > 0) lines[0].Foreground = Theme.Brush("KyStrong");
        text.Children.Add(words);
        if (item.Hint is { } hint && grid.Children.OfType<Border>().LastOrDefault() is { } old && !ReferenceEquals(old, frame))
        {
            grid.Children.Remove(old);
            var cap = Keycap(hint);
            Grid.SetColumn(cap, 2);
            grid.Children.Add(cap);
        }
        // The app tells a row that it is chosen by its fill alone.
        var chosen = Theme.Brush("KyChosen");
        var ring = Theme.Brush("AccentTextFillColorPrimaryBrush");
        row.RegisterPropertyChangedCallback(Border.BackgroundProperty, (_, _) =>
        {
            if (ReferenceEquals(row.Background, chosen)) return;
            var on = row.Background is SolidColorBrush { Color.A: > 0 };
            row.BorderBrush = on ? ring : null;
            if (glyph is not null) glyph.Foreground = on ? ring : Theme.Brush("KyFaint");
            if (on) row.Background = chosen;
        });
        if (glyph is not null) glyph.Foreground = Theme.Brush("KyFaint");
    });

    /// <summary>The names over the rows, as tall as a row.</summary>
    public static void PaletteHeads(StackPanel list) => Do("palette heads", () =>
    {
        foreach (var head in list.Children.OfType<TextBlock>())
        {
            head.FontSize = 10;
            head.FontWeight = FontWeights.SemiBold;
            head.LineHeight = 14;
            head.Height = PaletteRowHeight;
            head.Margin = new Thickness(0);
            head.Padding = new Thickness(12, 20, 0, 0);
            head.Foreground = Theme.Brush("KyFaint");
        }
    });
}
