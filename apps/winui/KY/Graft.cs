using Kopuz.Controls;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Markup;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>
/// Moves the pieces of the app's own controls to where the GPUI app has them, once, as each is built. Pieces are found
/// by name while the app runs: when a new version renames or drops one, only its adjustment is lost, and the control
/// shows as the app draws it.
/// </summary>
internal static partial class Graft
{
    private static readonly Dictionary<(string Type, Style? Base, string Setters), Style> Closet = new();
    private static readonly HashSet<string> Failed = [];
    private static readonly SolidColorBrush Clear = new(Microsoft.UI.Colors.Transparent);

    /// <summary>Runs one adjustment in the Kopuz look; whatever goes wrong in it stays in it.</summary>
    public static void Do(string what, Action work)
    {
        if (!KyLook.On) return;
        try
        {
            work();
        }
        catch (Exception error)
        {
            if (Failed.Add(what)) WindowLog.Write($"ky graft {what}: {error.GetType().Name} {error.Message}");
            KySelfTest.Fail($"look, {what}: {error.GetType().Name} {error.Message}");
        }
    }

    private static T? Part<T>(FrameworkElement owner, string name) where T : class
    {
        var part = owner.FindName(name) as T;
        if (part is null) KySelfTest.Fail($"look, {owner.GetType().Name} has no {name}");
        return part;
    }

    /// <summary>
    /// The panel a piece stands in, looked for from the top down: what has just been built says it has no parent until
    /// it is on the screen.
    /// </summary>
    private static Panel? Holder(object? from, UIElement? piece)
    {
        if (piece is null) return null;
        switch (from)
        {
            case Panel panel:
                if (panel.Children.IndexOf(piece) >= 0) return panel;
                foreach (var child in panel.Children)
                    if (Holder(child, piece) is { } found) return found;
                return null;
            case Border border: return Holder(border.Child, piece);
            case ListViewBase list: return Holder(list.Header, piece) ?? Holder(list.Footer, piece);
            case UserControl: return null;
            case ContentControl control: return Holder(control.Content, piece);
            default: return null;
        }
    }

    /// <summary>Takes a piece out of its place, so that it can stand somewhere else.</summary>
    private static void Free(object? from, UIElement? piece) => Holder(from, piece)?.Children.Remove(piece);

    /// <summary>Paints with named brushes of the theme, so the colours follow the palette on their own.</summary>
    public static void Paint(FrameworkElement? element, params (DependencyProperty Property, string Name, string Brush)[] paints)
    {
        if (element is null) return;
        foreach (var (property, _, _) in paints) element.ClearValue(property);
        // A control of the app's own has no name a style could be read by; the one it is made from has.
        var type = element.GetType();
        while (type.Namespace?.StartsWith("Microsoft.UI.Xaml", StringComparison.Ordinal) != true && type.BaseType is { } under) type = under;
        element.Style = Dress(type.Name, element.Style, paints);
    }

    /// <summary>A style of the given brushes over another one, made once for each such pair.</summary>
    private static Style Dress(string type, Style? under, params (DependencyProperty Property, string Name, string Brush)[] paints)
    {
        var setters = string.Concat(paints.Select(paint => $"<Setter Property=\"{paint.Name}\" Value=\"{{ThemeResource {paint.Brush}}}\" />"));
        if (Closet.TryGetValue((type, under, setters), out var style)) return style;
        // A style of its own takes an icon out of the reach of the one that names the font.
        if (type is nameof(FontIcon) or nameof(TextBlock) && under is null)
            under = Application.Current.Resources.TryGetValue(type == nameof(FontIcon) ? typeof(FontIcon) : typeof(TextBlock), out var usual) ? usual as Style : null;
        style = (Style)XamlReader.Load($"<Style xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" TargetType=\"{type}\">{setters}</Style>");
        if (under is not null) style.BasedOn = under;
        return Closet[(type, under, setters)] = style;
    }

    /// <summary>One of our styles with a few of its brushes named anew.</summary>
    public static Style Worn(string type, string under, params (string Name, string Brush)[] paints) => Dress(type, Look(under), [.. paints.Select(paint => (Control.BackgroundProperty, paint.Name, paint.Brush))]);

    /// <summary>What names no colour of its own takes it from here; the system's own white stands for it otherwise.</summary>
    public static void Words(Control? holder)
    {
        if (holder is null) return;
        holder.ClearValue(Control.ForegroundProperty);
        holder.Style = Dress("Control", holder.Style, (Control.ForegroundProperty, "Foreground", "TextFillColorPrimaryBrush"));
    }

    /// <summary>Our icon font on an icon a list made from its template, which no style of the app's reaches.</summary>
    public static void Icons(ListViewBase list) => list.ContainerContentChanging += (_, args) =>
    {
        if (!args.InRecycleQueue && args.ItemContainer?.ContentTemplateRoot is Panel panel) Icons(panel);
    };

    private static void Icons(Panel panel)
    {
        foreach (var child in panel.Children)
            switch (child)
            {
                case FontIcon icon when !ReferenceEquals(icon.FontFamily, KyLook.Icons): icon.FontFamily = KyLook.Icons; break;
                case Panel deeper: Icons(deeper); break;
                case Border { Child: Panel inside }: Icons(inside); break;
            }
    }

    /// <summary>The GPUI app's drawing for a command the app gives another one.</summary>
    public static string Glyph(string label, string glyph) => !KyLook.On ? glyph : label switch
    {
        "Play next" => "\uF141",
        "Add to queue" => "\uF142",
        _ => glyph,
    };

    private static Style? Look(string key) => Application.Current.Resources.TryGetValue(key, out var found) ? found as Style : null;

    private static void Ink(TextBlock? text, string brush) => Paint(text, (TextBlock.ForegroundProperty, "Foreground", brush));

    private static void Letter(TextBlock? text, double size, Windows.UI.Text.FontWeight? weight = null, double line = 0)
    {
        if (text is null) return;
        text.FontSize = size;
        if (weight is { } heavy) text.FontWeight = heavy;
        if (line > 0) text.LineHeight = line;
    }

    /// <summary>A round icon button of the given size, in our own quiet style.</summary>
    private static void Round(Control? button, double side, double glyph = 0, string? style = null)
    {
        if (button is null) return;
        if (style is not null && Look(style) is { } quiet) button.Style = quiet;
        button.Width = button.Height = side;
        button.MinWidth = button.MinHeight = 0;
        button.Padding = new Thickness(0);
        button.CornerRadius = new CornerRadius(side / 2);
        if (glyph > 0 && button is ContentControl { Content: FontIcon icon }) icon.FontSize = glyph;
    }

    /// <summary>A quiet square button of the top bar's tools.</summary>
    public static void Chrome(Control button, double side = 30, double glyph = 15)
    {
        button.Width = button.Height = side;
        button.MinWidth = button.MinHeight = 0;
        button.Padding = new Thickness(0);
        button.CornerRadius = new CornerRadius(side / 4);
        foreach (var state in new[] { "ButtonBackgroundDisabled", "ButtonBorderBrushDisabled" }) button.Resources[state] = Clear;
        if ((button as ContentControl)?.Content is FontIcon icon) icon.FontSize = glyph;
    }

    /// <summary>One of the app's buttons with words in it, at the GPUI app's height, round at its ends or cornered.</summary>
    private static void Pill(Control button, double height, double font, double corner, double glyph, double side)
    {
        button.Height = height;
        button.MinHeight = button.MinWidth = 0;
        button.Padding = new Thickness(side, 0, side, 0);
        button.CornerRadius = new CornerRadius(corner);
        button.BorderThickness = new Thickness(0);
        button.VerticalAlignment = VerticalAlignment.Center;
        button.FontSize = font;
        if ((button as ContentControl)?.Content is not StackPanel face) return;
        face.Spacing = 6;
        foreach (var icon in face.Children.OfType<FontIcon>()) icon.FontSize = glyph;
        foreach (var text in face.Children.OfType<TextBlock>()) text.FontSize = font;
    }

    /// <summary>A key's name in a small frame.</summary>
    public static Border Keycap(string text)
    {
        var name = UiText.Skip(new TextBlock { Text = text, FontSize = 10, VerticalAlignment = VerticalAlignment.Center });
        Ink(name, "TextFillColorSecondaryBrush");
        var cap = new Border { CornerRadius = new CornerRadius(4), BorderThickness = new Thickness(1), Padding = new Thickness(6, 1, 6, 2), VerticalAlignment = VerticalAlignment.Center, Child = name };
        Paint(cap, (Border.BackgroundProperty, "Background", "KyFill"), (Border.BorderBrushProperty, "BorderBrush", "KyEdge"));
        return cap;
    }

    /// <summary>The first element of a type in a tree that is up.</summary>
    public static T? Find<T>(DependencyObject root) where T : class
    {
        for (var index = 0; index < VisualTreeHelper.GetChildrenCount(root); index++)
        {
            var child = VisualTreeHelper.GetChild(root, index);
            if (child as T is { } found) return found;
            if (Find<T>(child) is { } deeper) return deeper;
        }
        return null;
    }

    /// <summary>A search or filter field, already out of its place, with its glyph in front.</summary>
    private static Grid Field(AutoSuggestBox box, double height = 32)
    {
        box.QueryIcon = null;
        box.Width = double.NaN;
        box.HorizontalAlignment = HorizontalAlignment.Stretch;
        box.VerticalAlignment = VerticalAlignment.Center;
        box.Margin = new Thickness(0);
        Grid.SetColumn(box, 0);
        Grid.SetRow(box, 0);
        var glyph = new FontIcon { Glyph = "\uE721", FontSize = 14, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(11, 0, 0, 0), IsHitTestVisible = false };
        Paint(glyph, (IconElement.ForegroundProperty, "Foreground", "TextFillColorPrimaryBrush"));
        Inset(box, new Thickness(31, 6, 8, 2), height, "TextFillColorSecondaryBrush");
        return new Grid { Height = height, Children = { box, glyph } };
    }

    /// <summary>Room inside a suggest box for what is drawn over it.</summary>
    public static void Inset(AutoSuggestBox box, Thickness padding, double height, string? hint = null)
    {
        box.MinHeight = box.Height = height;
        void Inner() => Do("field", () =>
        {
            if (Find<TextBox>(box) is not { } inner)
            {
                // Hidden so far, as behind the first start: it gets its parts together with its first size.
                box.SizeChanged += Later;
                return;
            }
            inner.Padding = padding;
            inner.MinHeight = height;
            inner.FontSize = 14;
            if (hint is not null) Paint(inner, (TextBox.PlaceholderForegroundProperty, "PlaceholderForeground", hint));
        });
        void Later(object sender, SizeChangedEventArgs args)
        {
            box.SizeChanged -= Later;
            Inner();
        }
        if (box.IsLoaded) Inner();
        box.Loaded += (_, _) => Inner();
    }

    private static void Column(FrameworkElement? element, int column, HorizontalAlignment? align = null, Thickness margin = default)
    {
        if (element is null) return;
        Grid.SetColumn(element, column);
        element.Margin = margin;
        if (align is { } side) element.HorizontalAlignment = side;
    }

    // ---- Rows ----

    /// <summary>20 for the number, 24 between columns, the cover inside the title's column, titles twice as wide as the rest.</summary>
    private static bool Columns(Grid root)
    {
        if (root.ColumnDefinitions.Count != 8) return false;
        root.ColumnDefinitions.RemoveAt(5);
        root.ColumnDefinitions.RemoveAt(1);
        root.ColumnSpacing = 24;
        root.ColumnDefinitions[0].Width = new GridLength(20);
        root.ColumnDefinitions[1].Width = new GridLength(4, GridUnitType.Star);
        root.ColumnDefinitions[4].Width = new GridLength(64);
        root.ColumnDefinitions[5].Width = new GridLength(40);
        return true;
    }

    public static void Row(TrackRow row) => Do("row", () =>
    {
        if (Part<Grid>(row, "Root") is not { } root || Part<TextBlock>(row, "TitleText") is not { } title
            || Part<Border>(row, "CoverFrame") is not { } cover || root.Children.OfType<StackPanel>().FirstOrDefault() is not { } lines) return;
        if (!Columns(root)) return;
        Column(cover, 1, HorizontalAlignment.Left);
        Column(lines, 1);
        var queued = false;
        void Indent() => lines.Margin = new Thickness((cover.Visibility == Visibility.Visible ? queued ? 52 : Looks.Now.RowCover + 16 : 0) + (queued ? 14 : 0), 0, 0, 0);
        cover.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Indent());
        Indent();
        Column(Part<FrameworkElement>(row, "ArtistLink"), 2);
        Column(Part<FrameworkElement>(row, "AlbumLink"), 3);
        // The GPUI app has no heart in its rows; it stays, for a pointer over the row, in the room beside the length.
        var heart = Part<ToggleButton>(row, "FavoriteButton");
        Round(heart, 28, 14, "RoundToggle");
        Column(heart, 4, HorizontalAlignment.Left, new Thickness(-8, 0, 0, 0));
        Column(Part<FrameworkElement>(row, "DurationText"), 4, HorizontalAlignment.Right);
        // The number's column is narrower than the round play button that takes its place under the pointer.
        if (root.Children.OfType<Grid>().FirstOrDefault() is { } first) first.Margin = new Thickness(-8, 0, -8, 0);
        var more = Part<Button>(row, "MoreButton");
        Round(more, 32, 16, "RoundSoftButton");
        Column(more, 5, HorizontalAlignment.Center);

        title.FontWeight = Looks.Now.RowWeight;
        if (Looks.Now.RowCorner != 6) cover.CornerRadius = new CornerRadius(Looks.Now.RowCorner);
        Letter(Part<TextBlock>(row, "IndexText"), 12);
        var length = Part<TextBlock>(row, "DurationText");
        Letter(length, 12);
        Ink(length, "KyFaint");
        if (Part<FontIcon>(row, "PlayingGlyph") is { } glyph) glyph.FontSize = 12;
        if (Looks.Now.RowFades)
        {
            foreach (var (name, faint) in new[] { ("ArtistLink", .9), ("AlbumLink", .65) })
            {
                if (Part<HyperlinkButton>(row, name) is not { } link) continue;
                Paint(link, (Control.ForegroundProperty, "Foreground", "KyFaint"));
                link.Opacity = faint;
            }
            if (length is not null) length.Opacity = .65;
        }
        if (Looks.Now.Row != 56)
        {
            root.Height = Looks.Now.Row;
            cover.Width = cover.Height = Looks.Now.RowCover;
            foreach (var button in new Control?[] { heart, more }) if (button is not null) Round(button, 28, 12);
        }

        // An album lists its artist beside every song, also when all are by the same one.
        var by = Part<HyperlinkButton>(row, "ArtistLink");
        by?.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) =>
        {
            if (queued || by.Visibility == Visibility.Visible || row.ActualWidth < 560 || (row.DataContext as TrackItem)?.Columns.Number != true) return;
            root.ColumnDefinitions[2].Width = new GridLength(2, GridUnitType.Star);
            by.Visibility = Visibility.Visible;
        });
        void Gaps(double width)
        {
            var gap = queued ? 0 : width < 560 ? 12 : 24;
            if (root.ColumnSpacing != gap) root.ColumnSpacing = gap;
        }
        row.SizeChanged += (_, args) => Gaps(args.NewSize.Width);
        // Up next is a list of its own kind: number, cover and two lines, the rest in its menu.
        void Kind(FrameworkElement sender, DataContextChangedEventArgs args)
        {
            if (args.NewValue is not TrackItem item) return;
            row.DataContextChanged -= Kind;
            if (!ReferenceEquals(item.Columns, TrackColumns.Queue)) return;
            queued = true;
            Gaps(0);
            cover.Width = cover.Height = 40;
            // A heading over it may already have made it taller.
            if (root.Padding.Top == 0) root.Height = 60;
            root.ColumnDefinitions[0].Width = new GridLength(14);
            root.ColumnDefinitions[4].Width = new GridLength(0);
            root.ColumnDefinitions[5].Width = new GridLength(32);
            if (root.Children.OfType<Grid>().FirstOrDefault() is { } number) number.Margin = new Thickness(-8, 0, -8, 0);
            cover.Margin = new Thickness(14, 0, 0, 0);
            lines.Spacing = 4;
            title.LineHeight = 20;
            if (Part<TextBlock>(row, "SubtitleText") is { } artist)
            {
                // However wide the panel is, the artist stays under the title.
                void Under()
                {
                    root.ColumnDefinitions[2].Width = new GridLength(0);
                    if (by is not null && by.Visibility == Visibility.Visible) by.Visibility = Visibility.Collapsed;
                    if (artist.Visibility != Visibility.Visible) artist.Visibility = Visibility.Visible;
                }
                artist.LineHeight = 16;
                by?.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Under());
                artist.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Under());
                Under();
            }
            Indent();
            var over = new Border { CornerRadius = new CornerRadius(8), Margin = new Thickness(-8, 0, -8, 0), IsHitTestVisible = false, Visibility = Visibility.Collapsed };
            Grid.SetColumnSpan(over, 6);
            Paint(over, (Border.BackgroundProperty, "Background", "KyFill"));
            root.Children.Insert(0, over);
            row.PointerEntered += (_, _) => over.Visibility = Visibility.Visible;
            row.PointerExited += (_, _) => over.Visibility = Visibility.Collapsed;
            row.PointerCanceled += (_, _) => over.Visibility = Visibility.Collapsed;
            row.PointerCaptureLost += (_, _) => over.Visibility = Visibility.Collapsed;
        }
        row.DataContextChanged += Kind;

        // The song that plays wears a wash over its whole row.
        Border? wash = null;
        void Wash()
        {
            var playing = (row.DataContext as TrackItem)?.Playing == true;
            if (!playing && wash is null) return;
            if (wash is null)
            {
                wash = new Border { CornerRadius = new CornerRadius(8), Margin = new Thickness(-8, 0, -8, 0), IsHitTestVisible = false };
                Grid.SetColumnSpan(wash, 6);
                Paint(wash, (Border.BackgroundProperty, "Background", "KyPlaying"));
                root.Children.Insert(0, wash);
            }
            wash.Visibility = playing ? Visibility.Visible : Visibility.Collapsed;
        }
        // The app paints the title when a row starts or stops playing, or comes to show another song.
        title.RegisterPropertyChangedCallback(TextBlock.ForegroundProperty, (_, _) => Wash());
    });

    public static void Header(TrackHeader header) => Do("header", () =>
    {
        if (Part<Grid>(header, "Root") is not { } root || header.Content is not Grid frame || !Columns(root)) return;
        frame.Margin = new Thickness(32, 0, 32, 0);
        frame.Padding = new Thickness(8, 0, 8, 0);
        frame.Height = 40;
        Paint(frame, (Grid.BorderBrushProperty, "BorderBrush", "KyHairline"));
        foreach (var spacer in new[] { "CoverSpacer", "FavoriteSpacer" })
            if (Part<Border>(header, spacer) is { } gone) root.Children.Remove(gone);
        foreach (var (name, column) in new[] { ("TitleButton", 1), ("ArtistButton", 2), ("AlbumButton", 3), ("DurationButton", 4) })
        {
            if (Part<Button>(header, name) is not { } button) continue;
            Column(button, column);
            Paint(button, (Control.ForegroundProperty, "Foreground", "KyFaint"));
            foreach (var text in (button.Content as StackPanel)?.Children.OfType<TextBlock>() ?? []) Letter(text, 14, FontWeights.SemiBold, 20);
        }
        foreach (var number in root.Children.OfType<TextBlock>())
        {
            Letter(number, 14, FontWeights.SemiBold, 20);
            Ink(number, "KyFaint");
        }
        foreach (var state in new[] { "ButtonBackgroundPointerOver", "ButtonBackgroundPressed" }) header.Resources[state] = Clear;
        header.SizeChanged += (_, args) =>
        {
            var gap = args.NewSize.Width < 640 ? 12 : 24;
            if (root.ColumnSpacing != gap) root.ColumnSpacing = gap;
        };
    });

    // ---- Cards ----

    /// <summary>The cover's side in a page's grid of cards; the grid works it out from its width.</summary>
    private static double CardCover = 138;

    public static void Tile(TileView view)
    {
        if (!KyLook.On) return;
        // Whether it stands in a shelf is only known once its first card arrives.
        var shaped = false;
        view.DataContextChanged += (_, _) =>
        {
            if (!shaped)
            {
                shaped = true;
                Do("tile", () => ShapeTile(view));
            }
            Do("card", () =>
            {
                if (!view.Clickable) SizeCard(view);
                MarkCard(view);
            });
        };
        view.Loaded += (_, _) =>
        {
            Session.Daemon.TrackChanged += Mark;
            Theme.Changed += Mark;
            Mark();
        };
        view.Unloaded += (_, _) =>
        {
            Session.Daemon.TrackChanged -= Mark;
            Theme.Changed -= Mark;
        };
        void Mark() => Do("card", () => MarkCard(view));
    }

    private static void ShapeTile(TileView view)
    {
        if (Part<StackPanel>(view, "Root") is not { } root || Part<StackPanel>(view, "Labels") is not { } labels
            || Part<Border>(view, "CoverFrame") is not { } frame || Part<TextBlock>(view, "TitleText") is not { } title
            || Part<TextBlock>(view, "SubtitleText") is not { } subtitle) return;
        var framed = !view.Clickable;
        frame.BorderThickness = new Thickness(0);
        var corner = framed ? 8 : 12;
        void Corner()
        {
            // The app sets its own 8 for a square cover and half the side for a round one.
            if (frame.CornerRadius.TopLeft <= 12 && frame.CornerRadius.TopLeft != corner) frame.CornerRadius = new CornerRadius(corner);
        }
        frame.RegisterPropertyChangedCallback(Border.CornerRadiusProperty, (_, _) => Corner());
        frame.RegisterPropertyChangedCallback(Border.BorderThicknessProperty, (_, _) =>
        {
            if (frame.BorderThickness.Left != 0) frame.BorderThickness = new Thickness(0);
        });
        root.Spacing = 12;
        labels.Spacing = 4;
        Letter(title, 16, framed ? FontWeights.SemiBold : FontWeights.Bold, 24);
        Letter(subtitle, 14, framed ? FontWeights.Normal : FontWeights.SemiBold, 20);
        if (!framed)
        {
            view.Size = 176;
            root.Padding = new Thickness(0);
            root.Width = 176;
            labels.Padding = new Thickness(4, 10, 4, 22);
            Corner();
            return;
        }
        SizeCard(view);
        root.Padding = new Thickness(16);
        root.CornerRadius = new CornerRadius(12);
        labels.Padding = new Thickness(0);
        Paint(root, (Panel.BackgroundProperty, "Background", "KyFill"));
        // The card's menu, which the app keeps to the right click.
        labels.Children.Remove(subtitle);
        var line = new Grid { Height = 32, ColumnSpacing = 8 };
        line.ColumnDefinitions.Add(new ColumnDefinition());
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        subtitle.VerticalAlignment = VerticalAlignment.Center;
        line.Children.Add(subtitle);
        var dots = new Button { Content = new FontIcon { Glyph = "\uE712", FontSize = 14 }, IsTabStop = false };
        Round(dots, 32, 14, "RoundSoftButton");
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(dots, WireText.T("More options"));
        dots.Click += (_, _) =>
        {
            if ((view.DataContext as Tile)?.Menu is not { } build) return;
            var menu = new MenuFlyout();
            build(menu);
            Actions.Show(menu, dots);
        };
        Grid.SetColumn(dots, 1);
        line.Children.Add(dots);
        labels.Spacing = 0;
        labels.Children.Add(line);
        void Dots() => dots.Visibility = (view.DataContext as Tile)?.Menu is null ? Visibility.Collapsed : Visibility.Visible;
        view.DataContextChanged += (_, _) => Dots();
        Dots();
        Corner();
    }

    private static void SizeCard(TileView view)
    {
        if (view.Size == CardCover && Part<StackPanel>(view, "Root") is { Width: var now } && now == CardCover + 32) return;
        view.Size = CardCover;
        if (Part<StackPanel>(view, "Root") is { } root) root.Width = CardCover + 32;
    }

    /// <summary>The album that plays lights its title and wears a small badge on its cover.</summary>
    private static void MarkCard(TileView view)
    {
        if (Part<TextBlock>(view, "TitleText") is not { } title || Part<Grid>(view, "CoverHost") is not { } host) return;
        var album = Session.Daemon.Track?.AlbumId;
        var playing = !view.Clickable && album is { Length: > 0 } && (view.DataContext as Tile)?.Value is V1.AlbumInfo info && info.Id == album;
        var badge = host.Children.OfType<Border>().FirstOrDefault(child => child.Tag as string == "ky-playing");
        if (!playing && badge is null) return;
        if (badge is null)
        {
            var glyph = new FontIcon { Glyph = "\uE995", FontSize = 12 };
            badge = new Border
            {
                Tag = "ky-playing", Width = 24, Height = 24, CornerRadius = new CornerRadius(12), Margin = new Thickness(8), IsHitTestVisible = false,
                HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Bottom, Child = glyph,
            };
            Paint(badge, (Border.BackgroundProperty, "Background", "AccentFillColorDefaultBrush"));
            Paint(glyph, (IconElement.ForegroundProperty, "Foreground", "TextOnAccentFillColorPrimaryBrush"));
            host.Children.Add(badge);
        }
        badge.Visibility = playing ? Visibility.Visible : Visibility.Collapsed;
        if (playing) title.Foreground = Theme.Brush("AccentTextFillColorPrimaryBrush");
        else title.ClearValue(TextBlock.ForegroundProperty);
    }

    public static void Shelf(Shelf shelf) => Do("shelf", () =>
    {
        if (Part<StackPanel>(shelf, "Strip") is not { } strip || Part<FrameworkElement>(shelf, "Viewport") is not { } viewport) return;
        // The strip is cut off where the page's column ends, not at the window's edge.
        viewport.Margin = new Thickness(32, 0, 32, 0);
        strip.Spacing = 20;
        strip.Padding = new Thickness(0);
        if (shelf.Content is Grid rows)
        {
            rows.RowSpacing = 32;
            if (rows.Children.OfType<Grid>().FirstOrDefault() is { } head) head.ColumnSpacing = 8;
        }
        foreach (var name in new[] { "LeftButton", "RightButton" })
        {
            var arrow = Part<Button>(shelf, name);
            Round(arrow, 36, 14, "RoundButton");
            Paint(arrow, (Control.BackgroundProperty, "Background", "KyFill"));
        }
        if (Part<TextBlock>(shelf, "HeaderText") is { } header)
        {
            // The first row of a page leads it, a size up from the ones below.
            shelf.DataContextChanged += (_, args) =>
            {
                var leads = Looks.Now.Nav != LookNav.List && args.NewValue is ShelfModel { Tag: "for_you" } or ShelfModel { Title: "Jump back in" };
                header.FontSize = leads ? 30 : 24;
                header.LineHeight = leads ? 40 : 32;
                header.Margin = new Thickness(0, leads ? 9 : 5, 0, 0);
            };
            header.LineHeight = 32;
            header.Margin = new Thickness(0, 5, 0, 0);
            if (Looks.Now.Eyebrows && Holder(shelf.Content, header) is { } around)
            {
                var word = Eyebrow("");
                shelf.DataContextChanged += (_, args) => word.Text = WireText.T(args.NewValue is ShelfModel { Title: var title } && title.Contains("rtist", StringComparison.Ordinal) ? "Artists" : "Music");
                word.Text = WireText.T("Music");
                if (around is StackPanel) around.Children.Insert(0, word);
                else
                {
                    Grid.SetColumn(word, Grid.GetColumn(header));
                    Grid.SetRow(word, Grid.GetRow(header));
                    word.VerticalAlignment = VerticalAlignment.Top;
                    word.Margin = new Thickness(0, -12, 0, 0);
                    around.Children.Add(word);
                }
            }
        }
    });

    /// <summary>The small word over a heading.</summary>
    private static TextBlock Eyebrow(string text)
    {
        var word = new TextBlock { Text = WireText.T(text), FontSize = 10, FontWeight = FontWeights.Bold, LineHeight = 14, Opacity = .7, HorizontalAlignment = HorizontalAlignment.Left };
        Ink(word, "KyFaint");
        return word;
    }

    /// <summary>One card and the gap after it, and what the strip's ends add to the cards' length.</summary>
    public const double ShelfSlot = 196, ShelfEnds = -16;
}
