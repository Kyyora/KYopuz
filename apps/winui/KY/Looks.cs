using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Color = Windows.UI.Color;

namespace Kopuz.KY;

/// <summary>Where a look has the parts of the app: the app's own pane, tabs over the page, or a list beside it.</summary>
internal enum LookNav { Rail, Tabs, List }

/// <summary>How the player bar is put together: the app's own, the transport over its line in the middle, or everything in one row.</summary>
internal enum LookBar { Stock, Middle, Line }

/// <summary>The list beside the page. All sizes are the old app's.</summary>
internal sealed record SideOf
{
    /// <summary>Its usual width, the one it has folded up, below and above which a drag folds and unfolds it, and the widest.</summary>
    public double Width { get; init; } = 240;
    public double Shut { get; init; } = 72;
    public double ShutBelow { get; init; } = 150;
    public double OpenAbove { get; init; } = 180;
    public double Most { get; init; } = 450;
    /// <summary>One entry: its height, the gap after it, its corners, its glyph and the box that stands in, the room around and inside it.</summary>
    public double Height { get; init; } = 48;
    public double Gap { get; init; } = 4;
    public double Corner { get; init; } = 8;
    public double Glyph { get; init; } = 18;
    public double Box { get; init; } = 24;
    public double Edge { get; init; } = 12;
    public double Lead { get; init; } = 12;
    public double After { get; init; } = 16;
    /// <summary>A line at the open entry's front.</summary>
    public bool Bar { get; init; } = true;
    /// <summary>The entries under headings, without the list of playlists.</summary>
    public bool Groups { get; init; }
    public string LitFill { get; init; } = "KyLit";
    public string LitInk { get; init; } = "TextFillColorPrimaryBrush";
    public string Ink { get; init; } = "TextFillColorSecondaryBrush";
    /// <summary>What it stands on, and what it stands on while no picture is behind the window.</summary>
    public string Fill { get; init; } = "KyPanel";
    public string Plain { get; init; } = "KyPanel";
}

/// <summary>
/// One look, as a set of choices: <see cref="KyLook"/> and <see cref="Graft"/> read them here and never ask for a look by
/// its name, so another look is another record. What a record leaves out is as the Kopuz look has it.
/// </summary>
internal sealed record LookOf(string Id, string Name, string About, Look Base)
{
    public LookNav Nav { get; init; } = LookNav.Tabs;
    public SideOf Side { get; init; } = new();
    /// <summary>The letters, null for the system's own, and the drawings.</summary>
    public string? Font { get; init; }
    public string Icons { get; init; } = "ms-appx:///KY/KyIcons.ttf#KY Icons, Segoe Fluent Icons, Segoe MDL2 Assets";

    public double Title { get; init; } = 30;
    /// <summary>The height a page's title stands in; the larger ones need their whole line.</summary>
    public double TitleBox => Title > 30 ? Title + 10 : 36;
    public Windows.UI.Text.FontWeight TitleWeight { get; init; } = FontWeights.SemiBold;
    /// <summary>"Home" over the Home page, 0 for a page that starts with its first picture.</summary>
    public double HomeTitle { get; init; }
    public double Hero { get; init; } = 72;
    public double DetailCover { get; init; } = 256;
    /// <summary>Play and shuffle as words on small pills under an album's or an artist's name.</summary>
    public bool Pills { get; init; }
    /// <summary>A small word over each of a page's headings.</summary>
    public bool Eyebrows { get; init; }

    public double Row { get; init; } = 56;
    public double RowCover { get; init; } = 40;
    public double RowCorner { get; init; } = 6;
    public Windows.UI.Text.FontWeight RowWeight { get; init; } = FontWeights.SemiBold;
    /// <summary>The artist, the album and the length in a row, each fainter than the one before it.</summary>
    public bool RowFades { get; init; }
    /// <summary>The cards of "Listen now" with the cover to their edge.</summary>
    public bool BigCards { get; init; }

    public LookBar Bar { get; init; } = LookBar.Middle;
    public double BarHeight { get; init; } = 96;
    /// <summary>The bar stands free of the window's edges, and so do the page and what is beside it.</summary>
    public bool Floats { get; init; }
    /// <summary>The old app's order at the bar's right: the volume first, the mini player and the full one last.</summary>
    public bool ToolsLast { get; init; }
    public double ToolGlyph { get; init; } = 16;
    /// <summary>The song's line in ink and not in the accent.</summary>
    public bool InkLine { get; init; }
    /// <summary>A thick line with a bar for a handle, and the play button on a filled ground.</summary>
    public bool Thick { get; init; }

    /// <summary>"Enabled" and "Disabled" beside each other instead of a switch.</summary>
    public bool Words { get; init; }
    public bool Capitals { get; init; }
    /// <summary>The full player's words at the left of their column, its buttons beside them, half the window for what is at its side.</summary>
    public bool PlayerLeft { get; init; }
    /// <summary>The surfaces are tinted with the accent.</summary>
    public bool Tonal { get; init; }
    public double Corner { get; init; } = 8;
    public double Card { get; init; } = 12;
    public double Menu { get; init; } = 6;

    /// <summary>Kept out of every choice until it is done.</summary>
    public bool Offered { get; init; } = true;
}

/// <summary>
/// The looks there are and the one that shows. Kopuz's own choice stays the one of two it knows; the finer one is in a
/// file of ours beside it, so a version that has never heard of it starts in the look the finer one is made from.
/// </summary>
internal static class Looks
{
    private const string OldIcons = "ms-appx:///KY/KyLegacyIcons.ttf#KY Legacy Icons, ms-appx:///KY/KyIcons.ttf#KY Icons, Segoe Fluent Icons, Segoe MDL2 Assets";
    private const string Mono = "ms-appx:///KY/KyMono.ttc#KY Mono, Segoe UI";
    private const string Roboto = "ms-appx:///KY/KyRoboto.ttc#KY Roboto, Segoe UI";

    private static readonly LookOf Legacy = new("legacy", "Legacy", "The old Kopuz: a list at the left, big titles, JetBrains Mono.", Look.Kopuz)
    {
        Nav = LookNav.List, Font = Mono, Icons = OldIcons, HomeTitle = 36, RowCorner = 4, RowWeight = FontWeights.Medium, RowFades = true, BigCards = true,
        ToolsLast = true, ToolGlyph = 13, InkLine = true, Words = true, Capitals = true, PlayerLeft = true, Menu = 8,
    };

    public static readonly LookOf[] All =
    [
        new("windows", "Windows", "Windows 11 as you know it: Mica and your accent colour.", Look.Windows) { Nav = LookNav.Rail, Bar = LookBar.Stock },
        new("kopuz", "Kopuz", "The new Kopuz app: tabs along the top, all colour themes.", Look.Kopuz),
        Legacy,
        Legacy with
        {
            Id = "vaxry", Name = "Legacy Vaxry", About = "The old Kopuz made small: a grouped list and a slim player bar.",
            Side = new()
            {
                Width = 200, Shut = 56, ShutBelow = 130, OpenAbove = 160, Most = 400, Height = 32, Gap = 0, Glyph = 14, Box = 20, Edge = 4, Lead = 10, After = 12,
                Bar = false, Groups = true, LitFill = "KyChosen", LitInk = "AccentTextFillColorPrimaryBrush", Ink = "KyCaption",
            },
            Title = 24, HomeTitle = 0, Hero = 36, DetailCover = 176, Eyebrows = true, Row = 44, RowCover = 32, Bar = LookBar.Line, BarHeight = 64, ToolGlyph = 12, Pills = true,
        },
        Legacy with
        {
            Id = "material", Name = "Legacy Material 3", About = "The old Kopuz with Google's shapes: round, tinted, a floating player bar.",
            Side = new() { Height = 56, Gap = 0, Corner = 28, Lead = 16, After = 12, Bar = false, LitFill = "KyTone", LitInk = "TextFillColorPrimaryBrush", Fill = "KyClear", Plain = "KyClear" },
            Font = Roboto, Title = 32, HomeTitle = 32, Hero = 36, DetailCover = 192, Row = 56, RowFades = false, BarHeight = 104, TitleWeight = FontWeights.Normal, Floats = true, Thick = true, Tonal = true,
            Capitals = false, ToolGlyph = 14, Corner = 20, Card = 12, Menu = 4, InkLine = false,
        },
    ];

    private static string Kept => Path.Combine(App.SettingsPath, "ky-look");

    /// <summary>Settled when the app starts, as Kopuz's own choice is for us.</summary>
    public static LookOf Now { get; } = Read();

    /// <summary>The one for the next start.</summary>
    public static LookOf Next { get; private set; } = Now;

    public static event Action? Chosen;

    public static IEnumerable<LookOf> Offers => All.Where(look => look.Offered || ReferenceEquals(look, Now));

    /// <summary>The look that stands for one of Kopuz's own two.</summary>
    public static LookOf Of(Look look) => All.First(one => one.Base == look);

    /// <summary>Which of Kopuz's two a name in its own file means; the name of one of ours counts there too.</summary>
    public static Look Base(string id) => All.FirstOrDefault(look => look.Id == id)?.Base ?? Look.Windows;

    /// <summary>Asks the files and never <see cref="Theme"/>, which asks here while it is itself being made.</summary>
    private static LookOf Read()
    {
        var plain = All[0];
        try
        {
            if (Path.Combine(App.SettingsPath, "look") is var own && File.Exists(own) && File.ReadAllText(own).Trim() is var said && All.FirstOrDefault(look => look.Id == said) is { } named) plain = named;
            // Whoever changed Kopuz's own choice since, with an older version, meant that one.
            if (ReferenceEquals(plain, Of(plain.Base)) && File.Exists(Kept) && File.ReadAllText(Kept).Trim() is var id && All.FirstOrDefault(look => look.Id == id) is { } found && found.Base == plain.Base) return found;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        return plain;
    }

    public static void Keep(LookOf look)
    {
        Next = look;
        Theme.SaveLook(look.Base);
        try
        {
            Directory.CreateDirectory(App.SettingsPath);
            File.WriteAllText(Kept, look.Id);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            WindowLog.Write($"ky look: {error.Message}");
        }
        Chosen?.Invoke();
    }

    // ---- choosing one ----

    /// <summary>The look's entries of the command list.</summary>
    public static IEnumerable<Controls.PaletteItem> Commands() =>
        Offers.Where(look => !ReferenceEquals(look, Next)).Select(look => new Controls.PaletteItem(WireText.F("Use the { $name } look", look.Name), "\uE771", () => KyLook.Later(look)) { Id = $"look-{look.Id}" });

    /// <summary>The settings' card: every look with its picture.</summary>
    public static Border Card()
    {
        var title = new TextBlock { Text = WireText.T("Look"), FontWeight = FontWeights.SemiBold };
        var about = new TextBlock
        {
            Text = WireText.T("How the whole app is laid out. The colours are a choice of their own. A new look takes a second to show, and the music plays on."), TextWrapping = TextWrapping.Wrap,
            Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style, Foreground = Theme.Brush("TextFillColorSecondaryBrush"),
        };
        return new Border
        {
            Style = Application.Current.Resources["Card"] as Style, CornerRadius = new CornerRadius(4), Padding = new Thickness(16, 12, 16, 16),
            // The settings are searched by what this says.
            Tag = $"{title.Text} {about.Text} {string.Join(' ', Offers.Select(look => look.Name))}",
            Child = new StackPanel { Spacing = 4, Children = { title, about, Gallery() } },
        };
    }

    /// <summary>The looks side by side, as many in a row as fit.</summary>
    public static Grid Gallery()
    {
        var grid = new Grid { ColumnSpacing = 12, RowSpacing = 12, Margin = new Thickness(0, 12, 0, 0) };
        var cards = Offers.Select(look => (Look: look, Card: Choice(look))).ToList();
        foreach (var (_, card) in cards) grid.Children.Add(card);
        void Mark()
        {
            foreach (var (look, card) in cards)
            {
                var on = ReferenceEquals(look, Next);
                card.BorderBrush = Theme.Brush(on ? "AccentFillColorDefaultBrush" : "CardStrokeColorDefaultBrush");
                card.BorderThickness = new Thickness(on ? 2 : 1);
                card.Padding = new Thickness(on ? 9 : 10);
                AutomationProperties.SetItemStatus(card, on ? "Selected" : "");
            }
        }
        var columns = 0;
        void Lay(double width)
        {
            var fit = Math.Clamp((int)((width + 12) / 212), 1, cards.Count);
            // Not one alone in the last row where it can be helped.
            if (fit > 2 && fit < cards.Count && cards.Count % fit == 1) fit--;
            if (fit == columns) return;
            columns = fit;
            grid.ColumnDefinitions.Clear();
            grid.RowDefinitions.Clear();
            for (var column = 0; column < fit; column++) grid.ColumnDefinitions.Add(new ColumnDefinition());
            for (var row = 0; row * fit < cards.Count; row++) grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            for (var at = 0; at < cards.Count; at++)
            {
                Grid.SetColumn(cards[at].Card, at % fit);
                Grid.SetRow(cards[at].Card, at / fit);
            }
        }
        grid.SizeChanged += (_, args) => Lay(args.NewSize.Width);
        Lay(900);
        grid.Loaded += (_, _) =>
        {
            Chosen += Mark;
            Theme.Changed += Mark;
            Mark();
        };
        grid.Unloaded += (_, _) =>
        {
            Chosen -= Mark;
            Theme.Changed -= Mark;
        };
        Mark();
        return grid;
    }

    private static Button Choice(LookOf look)
    {
        var name = UiText.Skip(new TextBlock { Text = look.Name, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        var about = new TextBlock
        {
            Text = WireText.T(look.About), TextWrapping = TextWrapping.Wrap, Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style, Foreground = Theme.Brush("TextFillColorSecondaryBrush"),
        };
        var card = new Button
        {
            Style = Application.Current.Resources["SubtleButton"] as Style, CornerRadius = new CornerRadius(8), HorizontalAlignment = HorizontalAlignment.Stretch, VerticalAlignment = VerticalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch, VerticalContentAlignment = VerticalAlignment.Top, Content = new StackPanel { Spacing = 4, Children = { Frame(look), name, about } },
        };
        AutomationProperties.SetName(card, $"{look.Name}. {about.Text}");
        card.Click += (_, _) => KyLook.Later(look);
        return card;
    }

    // ---- the pictures ----

    /// <summary>The picture's place, which has its size at once; the picture is drawn when the page is up.</summary>
    private static Border Frame(LookOf look)
    {
        var frame = new Border { Height = 124 };
        frame.Loaded += (_, _) => frame.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () => frame.Child ??= Picture(look));
        return frame;
    }

    /// <summary>A look in small, drawn from its record in colours of its own, so that it is the same under every theme.</summary>
    private static Grid Picture(LookOf look)
    {
        var windows = look.Base == Look.Windows;
        static SolidColorBrush Of(byte r, byte g, byte b, byte a = 255) => new(Color.FromArgb(a, r, g, b));
        var ground = windows ? Of(32, 34, 40) : look.Tonal ? Of(27, 22, 18) : Of(8, 8, 10);
        var panel = windows ? Of(40, 43, 50) : look.Tonal ? Of(46, 38, 31) : Of(22, 22, 25);
        var accent = windows ? Of(96, 165, 250) : look.Tonal ? Of(236, 178, 122) : Of(217, 132, 47);
        var tone = look.Tonal ? Of(84, 62, 42) : Of(255, 255, 255, 30);
        var ink = Of(255, 255, 255, 200);
        var faint = Of(255, 255, 255, 90);
        static Border Bar(double width, double height, Brush fill, double corner = -1) => new()
        {
            Width = width, Height = height, Background = fill, CornerRadius = new CornerRadius(corner < 0 ? height / 2 : corner), HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center,
        };

        var page = new Grid { Padding = new Thickness(7), RowSpacing = 5, Background = look.Floats ? panel : null, CornerRadius = new CornerRadius(look.Floats ? 8 : 0), Margin = look.Floats ? new Thickness(0, 4, 4, 0) : new Thickness(0) };
        page.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        page.RowDefinitions.Add(new RowDefinition { Height = new GridLength(3, GridUnitType.Star) });
        page.RowDefinitions.Add(new RowDefinition { Height = new GridLength(4, GridUnitType.Star) });
        if (windows || look.HomeTitle > 0) page.Children.Add(Bar(30, 5, ink, 1));
        var hero = new Border
        {
            CornerRadius = new CornerRadius(look.Floats ? 6 : 3), Child = new StackPanel { Margin = new Thickness(6, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center, Spacing = 3, Children = { Bar(34, 4, ink, 1), Bar(16, 5, ink) } },
            Background = new LinearGradientBrush
            {
                StartPoint = new Windows.Foundation.Point(0, 0), EndPoint = new Windows.Foundation.Point(1, 0),
                GradientStops = { new GradientStop { Offset = .2, Color = Color.FromArgb(255, 44, 36, 40) }, new GradientStop { Offset = 1, Color = windows ? Color.FromArgb(255, 72, 110, 160) : Color.FromArgb(255, 168, 92, 48) } },
            },
        };
        Grid.SetRow(hero, 1);
        page.Children.Add(hero);
        var tiles = new Grid { ColumnSpacing = 5 };
        for (var at = 0; at < 4; at++)
        {
            tiles.ColumnDefinitions.Add(new ColumnDefinition());
            var tile = new Border { CornerRadius = new CornerRadius(3), Background = Of((byte)(58 + at * 9), (byte)(54 + at * 4), (byte)(66 - at * 5)) };
            Grid.SetColumn(tile, at);
            tiles.Children.Add(tile);
        }
        Grid.SetRow(tiles, 2);
        page.Children.Add(tiles);

        var whole = new Grid { Height = 118, Background = ground, CornerRadius = new CornerRadius(5), Margin = new Thickness(0, 0, 0, 6), FlowDirection = FlowDirection.LeftToRight };
        whole.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        whole.RowDefinitions.Add(new RowDefinition());
        whole.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var middle = new Grid();
        middle.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        middle.ColumnDefinitions.Add(new ColumnDefinition());
        Grid.SetColumn(page, 1);
        middle.Children.Add(page);
        Grid.SetRow(middle, 1);
        whole.Children.Add(middle);
        if (look.Nav == LookNav.Tabs)
        {
            var tabs = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5, Padding = new Thickness(7, 0, 7, 0), Height = 13, Background = panel };
            for (var at = 0; at < 4; at++) tabs.Children.Add(Bar(15, 5, at == 0 ? accent : faint));
            tabs.Children.Add(new Border { Width = 36, Height = 7, Margin = new Thickness(8, 0, 0, 0), CornerRadius = new CornerRadius(2), Background = tone, VerticalAlignment = VerticalAlignment.Center });
            whole.Children.Add(tabs);
            var lists = new StackPanel { Width = 34, Padding = new Thickness(6, 7, 6, 0), Spacing = 5, Background = panel };
            for (var at = 0; at < 4; at++) lists.Children.Add(Bar(22, 3, faint));
            middle.Children.Add(lists);
        }
        else
        {
            var side = new StackPanel { Width = look.Side.Groups ? 38 : 48, Padding = new Thickness(4, 6, 4, 0), Spacing = look.Side.Groups ? 1 : 2, Background = look.Floats ? null : panel };
            void Entry(bool on)
            {
                var row = new Grid { Height = look.Side.Groups ? 7 : 10, CornerRadius = new CornerRadius(look.Floats ? 5 : 2), Background = on ? look.Side.Groups ? Of(217, 132, 47, 60) : tone : null };
                if (on && look.Side.Bar) row.Children.Add(Bar(1.5, 6, windows ? accent : ink));
                row.Children.Add(new StackPanel
                {
                    Orientation = Orientation.Horizontal, Spacing = 3, Margin = new Thickness(5, 0, 0, 0),
                    Children = { Bar(4, 4, on && look.Side.Groups ? accent : on ? ink : faint, 1), Bar(look.Side.Groups ? 15 : 20, 3, on && look.Side.Groups ? accent : on ? ink : faint) },
                });
                side.Children.Add(row);
            }
            for (var at = 0; at < (look.Side.Groups ? 8 : 6); at++)
            {
                if (look.Side.Groups && (at == 0 || at == 3)) side.Children.Add(new Border { Height = 7, Padding = new Thickness(4, 0, 0, 0), Child = Bar(12, 2, Of(255, 255, 255, 60)) });
                Entry(at == 0);
            }
            middle.Children.Add(side);
        }

        var bar = new Grid { Height = look.Bar == LookBar.Line ? 13 : 20, Background = panel, Padding = new Thickness(6, 0, 6, 0) };
        if (look.Floats)
        {
            bar.CornerRadius = new CornerRadius(10);
            bar.Margin = new Thickness(4);
        }
        var play = new Border { Width = look.Thick ? 12 : 7, Height = look.Thick ? 9 : 7, CornerRadius = new CornerRadius(look.Thick ? 3 : 3.5), Background = look.Thick || windows ? accent : ink };
        if (look.Bar == LookBar.Line)
            bar.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5, Children = { play, new Border { Width = 9, Height = 9, CornerRadius = new CornerRadius(1), Background = accent }, Bar(70, 2, faint) } });
        else
        {
            bar.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, Children = { new Border { Width = 12, Height = 12, CornerRadius = new CornerRadius(2), Background = accent, VerticalAlignment = VerticalAlignment.Center }, Bar(18, 3, faint) } });
            var line = Bar(54, look.Thick ? 4 : 2, faint);
            line.HorizontalAlignment = HorizontalAlignment.Center;
            bar.Children.Add(new StackPanel { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, Spacing = 2, Children = { play, line } });
        }
        var volume = Bar(16, 2, faint);
        volume.HorizontalAlignment = HorizontalAlignment.Right;
        bar.Children.Add(volume);
        Grid.SetRow(bar, 2);
        whole.Children.Add(bar);
        AutomationProperties.SetAccessibilityView(whole, Microsoft.UI.Xaml.Automation.Peers.AccessibilityView.Raw);
        return whole;
    }
}
