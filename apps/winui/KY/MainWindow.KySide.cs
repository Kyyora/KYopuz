using Kopuz.KY;
using Kopuz.Pages;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Kopuz;

/// <summary>
/// The list at the left, for the looks that have one instead of tabs: the source on top, the parts of the app in an order
/// of one's own, the playlists under them and the settings at the foot. Its sizes come from the look's record.
/// </summary>
public sealed partial class MainWindow
{
    private sealed record SideEntry(string Tag, string Label, string Glyph, bool Library = false)
    {
        /// <summary>Under the line in a list with headings.</summary>
        public bool Last => Tag is "Downloader" or "Hub";
    }

    /// <summary>A grouped list has a note for the library and a disc for the albums, the other one a book and a note.</summary>
    private static readonly SideEntry[] SideEntries =
    [
        new("Home", "Home", "\uE80F"), new("Search", "Search", "\uE721"), new("Discover", "Discover", "\uE774"), new("Songs", "Library", SideLook.Groups ? "\uE8D6" : "\uE8F1", true), new("Albums", "Albums", SideLook.Groups || Looks.Now.Tonal ? "\uE93C" : "\uE8D6", true),
        new("Artists", "Artists", "\uE77B", true), new("Playlists", "Playlists", "\uE8FD", true), new("Favorites", "Favorites", "\uEB52", true), new("Radio", "Radio", "\uEC05"),
        new("Activity", "Activity", "\uE9D9", true), new("Downloader", "Downloads", "\uE896", true), new("Hub", "Kopuz Hub", "\uE753", true),
    ];

    private sealed class SideRow(SideEntry entry, Button button, TextBlock label, Border bar)
    {
        public SideEntry Entry { get; } = entry;
        public Button Button { get; } = button;
        public TextBlock Label { get; } = label;
        public Border Bar { get; } = bar;
        public InfoBadge? Badge { get; init; }
    }

    private Grid? _kySide;
    private StackPanel? _sideParts;
    private readonly List<SideRow> _sideRows = [];
    private readonly List<FrameworkElement> _sideWords = [];
    private TextBlock? _sideFold;
    private FontIcon? _sideArrow;
    private Grid? _sideHead;
    private KyEdge? _sideEdge;
    private bool _sideShut, _sideListsShut;

    private static SideOf SideLook => Looks.Now.Side;

    private static string SideFile(string name) => Path.Combine(App.SettingsPath, name);

    private static string SideRead(string name)
    {
        try { return File.Exists(SideFile(name)) ? File.ReadAllText(SideFile(name)) : ""; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return ""; }
    }

    private static void SideWrite(string name, string text)
    {
        try
        {
            Directory.CreateDirectory(App.SettingsPath);
            File.WriteAllText(SideFile(name), text);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { WindowLog.Write($"ky side: {error.Message}"); }
    }

    private void KySide()
    {
        // What has just been built says it has no parent until it is on the screen, so it is looked for from above.
        if (Nav.Content is not Grid around || around.Children.IndexOf(PlaylistsPanel) < 0 || PlaylistsPanel.Children.IndexOf(PlaylistsList) < 0) throw new InvalidOperationException("no place for the list");
        var look = SideLook;
        var side = new Grid { BorderThickness = new Thickness(0, 0, 1, 0), BackgroundSizing = BackgroundSizing.OuterBorderEdge };
        side.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        side.RowDefinitions.Add(new RowDefinition());
        side.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        AutomationProperties.SetName(side, "Main");
        void Ground() => Graft.Paint(side, (Panel.BackgroundProperty, "Background", BackdropPicture is null ? look.Plain : look.Fill), (Grid.BorderBrushProperty, "BorderBrush", look.Fill == "KyClear" ? "KyClear" : "KyHairline"));
        BackdropChanged += Ground;
        Ground();

        // ---- The source ----
        SideSource();
        KopuzTools.Children.Remove(KopuzSourceSlot);
        KopuzSourceSlot.Margin = new Thickness(look.Edge, 12, look.Edge, 8);
        side.Children.Add(KopuzSourceSlot);
        void Sourced() => KopuzSourceSlot.Visibility = SourceButton.Visibility;
        SourceButton.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Sourced());
        Sourced();

        // ---- The parts of the app, and the playlists, which scroll together ----
        _sideParts = new StackPanel { Padding = new Thickness(look.Edge, 4, look.Edge, 8), Spacing = look.Gap };
        PlaylistsPanel.Children.Remove(PlaylistsList);
        PlaylistsList.Header = _sideParts;
        PlaylistsList.Padding = new Thickness(0, 0, 0, 8);
        Grid.SetRow(PlaylistsList, 1);
        side.Children.Add(PlaylistsList);
        PlaylistsList.SizeChanged += (_, _) => SideRoom();
        _sideListsShut = SideRead("ky-side-lists") == "shut";
        SideFill();

        // ---- The foot ----
        var foot = new StackPanel { Padding = new Thickness(look.Edge, 8, look.Edge, look.Edge), Spacing = look.Gap };
        if (!look.Groups) foot.Children.Add(SideButton(new("Settings", "Settings", "\uE713"), moves: false));
        else foot.Visibility = Visibility.Collapsed;
        Grid.SetRow(foot, 2);
        side.Children.Add(foot);

        Grid.SetRowSpan(side, 3);
        around.Children.Add(side);
        _kySide = side;

        // ---- Its width ----
        _sideEdge = new KyEdge(() => side.ActualWidth, width =>
        {
            KyEdge.Choose(SideName, width is null ? null : width < look.ShutBelow ? look.Shut : Math.Clamp(width.Value, look.OpenAbove, look.Most));
            SideWidth();
        }, right: true) { HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 0, -5, 0) };
        Grid.SetRowSpan(_sideEdge, 3);
        Canvas.SetZIndex(_sideEdge, 1);
        around.Children.Add(_sideEdge);
        LibraryColumn.RegisterPropertyChangedCallback(ColumnDefinition.WidthProperty, (_, _) => SideWidth());
        Root.SizeChanged += (_, _) => SideWidth();

        // The app shows its own top bar and column again with every change of its frame.
        foreach (var gone in new FrameworkElement[] { KopuzTopBar, PlaylistsPanel })
        {
            gone.Visibility = Visibility.Collapsed;
            gone.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) =>
            {
                if (gone.Visibility == Visibility.Visible) gone.Visibility = Visibility.Collapsed;
            });
        }
        Session.PlaylistsChanged += SideLists;
        Session.SourceChanged += SideFill;
        ActivityBadge.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => SideBadge());
        ActivityBadge.RegisterPropertyChangedCallback(InfoBadge.ValueProperty, (_, _) => SideBadge());
        SideBack();
        SideSearch();
        SideWidth();
        SideLists();
    }

    private static string SideName => $"side-{Looks.Now.Id}";

    /// <summary>What was chosen, folded up while the window has no room for more.</summary>
    private void SideWidth()
    {
        var look = SideLook;
        var width = KyEdge.Chosen(SideName) ?? look.Width;
        if (Root.ActualWidth is > 0 and < 760) width = look.Shut;
        if (width > look.Shut) width = Math.Min(width, Math.Max(look.OpenAbove, Root.ActualWidth * .4));
        var shut = width <= look.Shut;
        if (Math.Abs(LibraryColumn.Width.Value - width) > .5 || !LibraryColumn.Width.IsAbsolute) LibraryColumn.Width = new GridLength(width);
        if (shut == _sideShut) return;
        _sideShut = shut;
        SideShape();
        SideLists();
    }

    /// <summary>Folded up it is its glyphs alone.</summary>
    private void SideShape()
    {
        var words = _sideShut ? Visibility.Collapsed : Visibility.Visible;
        foreach (var word in _sideWords) word.Visibility = words;
        foreach (var row in _sideRows)
        {
            row.Label.Visibility = words;
            row.Button.HorizontalContentAlignment = _sideShut ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
            row.Button.Padding = _sideShut ? new Thickness(0) : new Thickness(SideLook.Lead, 0, 8, 0);
            ToolTipService.SetToolTip(row.Button, _sideShut ? WireText.T(row.Entry.Label) : null);
        }
        if (SourceButton.Content is Grid face)
        {
            face.ColumnSpacing = _sideShut ? 0 : 10;
            if (face.ColumnDefinitions.Count > 1) face.ColumnDefinitions[1].Width = _sideShut ? GridLength.Auto : new GridLength(1, GridUnitType.Star);
            face.HorizontalAlignment = _sideShut ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
        }
        SourceButton.Padding = _sideShut ? new Thickness(0) : new Thickness(10, 0, 10, 0);
        SourceButton.HorizontalContentAlignment = _sideShut ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
    }

    /// <summary>A glyph for where the music is, its name, a light for the connection, an arrow.</summary>
    private void SideSource()
    {
        if (SourceButton.Content is not Panel old || old.Children.IndexOf(StatusDot) < 0 || old.Children.IndexOf(SourceText) < 0) throw new InvalidOperationException("the source button is another one");
        old.Children.Clear();
        SourceButton.Content = null;
        var glyph = new FontIcon { FontSize = 15 };
        Graft.Paint(glyph, (IconElement.ForegroundProperty, "Foreground", "AccentTextFillColorPrimaryBrush"));
        void Kind() => glyph.Glyph = Session.Capabilities.ScanFolders ? "\uE8B7" : "\uE753";
        Session.SourceChanged += Kind;
        Kind();
        var arrow = new FontIcon { Glyph = "\uE70D", FontSize = 10 };
        Graft.Paint(arrow, (IconElement.ForegroundProperty, "Foreground", "KyFaint"));
        StatusDot.Width = StatusDot.Height = 6;
        SourceText.FontSize = 13.5;
        SourceText.FontWeight = FontWeights.Medium;
        SourceText.MaxWidth = double.PositiveInfinity;
        var face = new Grid { ColumnSpacing = 10 };
        foreach (var width in new[] { GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto, GridLength.Auto }) face.ColumnDefinitions.Add(new ColumnDefinition { Width = width });
        var at = 0;
        foreach (var piece in new FrameworkElement[] { glyph, SourceText, StatusDot, arrow })
        {
            Grid.SetColumn(piece, at++);
            face.Children.Add(piece);
        }
        _sideWords.AddRange([SourceText, StatusDot, arrow]);
        SourceButton.Content = face;
        SourceButton.Width = double.NaN;
        SourceButton.Height = 40;
        SourceButton.MinHeight = 0;
        SourceButton.CornerRadius = new CornerRadius(Math.Min(20, SideLook.Corner));
        SourceButton.HorizontalAlignment = HorizontalAlignment.Stretch;
        SourceButton.BorderThickness = new Thickness(1);
        SourceMenu.Placement = Microsoft.UI.Xaml.Controls.Primitives.FlyoutPlacementMode.BottomEdgeAlignedLeft;
        Graft.Paint(SourceButton, (Control.BorderBrushProperty, "BorderBrush", "KyEdge"), (Control.ForegroundProperty, "Foreground", "TextFillColorPrimaryBrush"));
    }

    private static Border SideLine()
    {
        var line = new Border { Height = 1, Margin = new Thickness(4, 8, 4, 8) };
        Graft.Paint(line, (Border.BackgroundProperty, "Background", "KyHairline"));
        return line;
    }

    // ---- The entries ----

    /// <summary>In the order somebody gave them; what a newer version brings stands where it does by itself.</summary>
    private static List<SideEntry> SideOrder()
    {
        var usual = SideEntries.ToList();
        var kept = SideRead("ky-side-order").Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Distinct().Select(tag => usual.FirstOrDefault(entry => entry.Tag == tag)).OfType<SideEntry>().ToList();
        if (kept.Count == 0) return usual;
        foreach (var entry in usual)
            if (!kept.Contains(entry)) kept.Insert(Math.Min(kept.Count, usual.IndexOf(entry)), entry);
        return kept;
    }

    private void SideFill() => Graft.Do("side entries", () =>
    {
        if (_sideParts is not { } parts) return;
        parts.Children.Clear();
        _sideRows.RemoveAll(row => row.Entry.Tag != "Settings");
        _sideWords.RemoveAll(word => word.Tag as string == "ky-group");
        var entries = SideOrder().Where(entry => entry.Tag != "Discover" || Session.Capabilities.Discover || Session.Capabilities.CompletePlayHistory).ToList();
        if (SideLook.Groups)
        {
            foreach (var library in new[] { false, true })
            {
                parts.Children.Add(SideHeading(library ? "Library" : "Discover"));
                foreach (var entry in entries.Where(entry => entry.Library == library && !entry.Last).OrderBy(entry => !File.Exists(SideFile("ky-side-order")) && entry.Tag == "Playlists")) parts.Children.Add(SideButton(entry));
            }
            parts.Children.Add(SideLine());
            foreach (var entry in entries.Where(entry => entry.Last)) parts.Children.Add(SideButton(entry));
            _sideRows.RemoveAll(row => row.Entry.Tag == "Settings");
            parts.Children.Add(SideButton(new("Settings", "Settings", "\uE713"), moves: false));
        }
        else
        {
            foreach (var entry in entries) parts.Children.Add(SideButton(entry));
            parts.Children.Add(SideFoldHead());
        }
        SideShape();
        SideMark();
        SideBadge();
        SideRoom();
    });

    /// <summary>In a low window the entries stand closer, so that none is cut in half above the settings.</summary>
    private void SideRoom()
    {
        var look = SideLook;
        var rows = _sideRows.Where(row => look.Groups || row.Entry.Tag != "Settings").ToList();
        if (look.Groups || rows.Count == 0 || PlaylistsList.ActualHeight <= 0) return;
        var room = PlaylistsList.ActualHeight - 20;
        // Where even the closest does not hold them all, it holds a whole number of them.
        var fit = Math.Min(rows.Count, Math.Max(1, Math.Floor(room / (look.Height * .7 + look.Gap))));
        var height = Math.Min(look.Height, Math.Floor((fit < rows.Count ? room + 16 : room) / fit) - look.Gap);
        foreach (var row in rows)
            if (row.Button.Height != height) row.Button.Height = height;
    }

    private FrameworkElement SideHeading(string text)
    {
        var heading = new TextBlock { Text = WireText.T(text), FontSize = 10, FontWeight = FontWeights.Bold, Margin = new Thickness(12, 12, 12, 4), Tag = "ky-group", Opacity = .6 };
        Graft.Paint(heading, (TextBlock.ForegroundProperty, "Foreground", "KyFaint"));
        _sideWords.Add(heading);
        return heading;
    }

    /// <summary>"Playlists" over their names, which folds them away.</summary>
    private Grid SideFoldHead()
    {
        _sideFold = new TextBlock { Text = WireText.T("Playlists").ToUpper(System.Globalization.CultureInfo.CurrentCulture), FontSize = 11, FontWeight = FontWeights.SemiBold, CharacterSpacing = 40, VerticalAlignment = VerticalAlignment.Center };
        _sideArrow = new FontIcon { FontSize = 9, HorizontalAlignment = HorizontalAlignment.Right };
        var fold = new Button
        {
            Style = (Style)Application.Current.Resources["RoundButton"], Width = double.NaN, Height = 28, CornerRadius = new CornerRadius(6), Padding = new Thickness(12, 0, 12, 0), HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch, Content = new Grid { Children = { _sideFold, _sideArrow } },
        };
        Graft.Paint(fold, (Control.ForegroundProperty, "Foreground", "TextFillColorTertiaryBrush"));
        AutomationProperties.SetName(fold, WireText.T("Playlists"));
        fold.Click += (_, _) =>
        {
            _sideListsShut = !_sideListsShut;
            SideWrite("ky-side-lists", _sideListsShut ? "shut" : "open");
            SideLists();
        };
        _sideHead = new Grid { Children = { new StackPanel { Children = { SideLine(), fold } } } };
        return _sideHead;
    }

    private Button SideButton(SideEntry entry, bool moves = true)
    {
        var look = SideLook;
        var glyph = new FontIcon { Glyph = entry.Glyph, FontSize = look.Glyph };
        var label = new TextBlock { Text = WireText.T(entry.Label), FontSize = 14, FontWeight = FontWeights.Medium, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis, Margin = new Thickness(look.After, 0, 0, 0) };
        var box = new Grid { Width = look.Box, Height = look.Box, Children = { glyph } };
        InfoBadge? badge = null;
        if (entry.Tag == "Activity")
        {
            badge = new InfoBadge { HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, -6, -8, 0), Visibility = Visibility.Collapsed };
            box.Children.Add(badge);
        }
        var face = new Grid();
        face.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        face.ColumnDefinitions.Add(new ColumnDefinition());
        Grid.SetColumn(label, 1);
        face.Children.Add(box);
        face.Children.Add(label);
        var button = new Button { Content = face, Width = double.NaN, Height = look.Height, CornerRadius = new CornerRadius(look.Corner), HorizontalAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(button, WireText.T(entry.Label));
        AutomationProperties.SetAutomationId(button, $"KySide{entry.Tag}");
        button.Click += (_, _) => KyOpen(entry.Tag);
        if (moves)
            button.ContextRequested += (_, args) =>
            {
                args.Handled = true;
                var menu = new MenuFlyout();
                Actions.Add(menu, "Move up", "\uE70E", () => SideMove(entry.Tag, -1));
                Actions.Add(menu, "Move down", "\uE70D", () => SideMove(entry.Tag, 1));
                Actions.Separate(menu);
                Actions.Add(menu, "Reset order", "\uE7A7", () =>
                {
                    SideWrite("ky-side-order", "");
                    SideFill();
                });
                Actions.Show(menu, button, args.TryGetPosition(button, out var point) ? point : null);
            };
        var bar = new Border { Width = 2, Height = 24, CornerRadius = new CornerRadius(1), HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(-look.Lead, 0, 0, 0), IsHitTestVisible = false, Visibility = Visibility.Collapsed };
        Graft.Paint(bar, (Border.BackgroundProperty, "Background", "TextFillColorPrimaryBrush"));
        face.Children.Add(bar);
        _sideRows.Add(new SideRow(entry, button, label, bar) { Badge = badge });
        return button;
    }

    private void SideMove(string tag, int by)
    {
        var order = SideOrder();
        var at = order.FindIndex(entry => entry.Tag == tag);
        if (at < 0) return;
        var to = at + by;
        // Past what is not shown, and in its own group where there are groups.
        while (to >= 0 && to < order.Count && (_sideRows.All(row => row.Entry.Tag != order[to].Tag) || SideLook.Groups && (order[to].Library != order[at].Library || order[to].Last != order[at].Last))) to += by;
        if (to < 0 || to >= order.Count) return;
        var entry = order[at];
        order.RemoveAt(at);
        order.Insert(to, entry);
        SideWrite("ky-side-order", string.Join('\n', order.Select(one => one.Tag)));
        SideFill();
    }

    private void KyOpen(string tag)
    {
        if (tag == "Search") FocusSearch();
        else NavigateTo(tag);
    }

    private void SideBadge()
    {
        foreach (var row in _sideRows)
            if (row.Badge is { } badge) (badge.Visibility, badge.Value) = (ActivityBadge.Visibility, ActivityBadge.Value);
    }

    /// <summary>The entry whose page is open; an album or an artist stays in the part it was opened from.</summary>
    private string? _sideLit;

    private void SideMark()
    {
        var look = SideLook;
        foreach (var row in _sideRows)
        {
            var on = row.Entry.Tag == _sideLit;
            row.Button.Style = Graft.Worn("Button", "RoundButton", ("Background", on ? look.LitFill : "KyClear"), ("Foreground", on ? look.LitInk : look.Ink));
            row.Bar.Visibility = on && look.Bar ? Visibility.Visible : Visibility.Collapsed;
            AutomationProperties.SetItemStatus(row.Button, on ? "Selected" : "");
        }
    }

    private void SideChrome(object? page, string? section)
    {
        if (_kySide is null) return;
        var playlist = page is DetailPage && CurrentParameter is Detail.Playlist;
        if (playlist || page is not (DetailPage or ArtistPage or null))
            _sideLit = playlist ? "Playlists" : page switch { SearchPage => "Search", SettingsPage => "Settings", DownloaderPage => "Downloader", HubPage => "Hub", ActivityPage => "Activity", GenresPage => "Songs", _ => section };
        SideMark();
        SideLists();
        KopuzSearchSlot.Visibility = page is SearchPage ? Visibility.Visible : Visibility.Collapsed;
        BackShown();
    }

    // ---- The playlists ----

    private void SideLists() => Graft.Do("side playlists", () =>
    {
        if (_kySide is null) return;
        var shown = !SideLook.Groups && !_sideShut && Session.Playlists.Playlists.Count > 0;
        if (_sideHead is { } head) head.Visibility = shown ? Visibility.Visible : Visibility.Collapsed;
        if (_sideArrow is { } arrow) arrow.Glyph = _sideListsShut ? "\uE76C" : "\uE70D";
        if (!shown || _sideListsShut)
        {
            PlaylistsList.ItemsSource = null;
            return;
        }
        var open = ContentFrame.Content is DetailPage && CurrentParameter is Detail.Playlist here ? here.Id : null;
        PlaylistsList.ItemsSource = Session.Playlists.Playlists.Select(playlist => new Tile
        {
            Title = playlist.Name, Subtitle = "", Value = playlist, Glyph = playlist.Id == open ? KyOpenPlaylist : "",
            Open = () => Navigate(typeof(DetailPage), new Detail.Playlist(playlist.Id)), Menu = menu => Actions.PlaylistMenu(menu, playlist),
        }).ToList();
    });

    // ---- Back, and the search ----

    /// <summary>The old app had no way back but the mouse's own; it is in the title strip here, while there is one.</summary>
    private void SideBack()
    {
        Graft.Chrome(BackButton, 26, 12);
        BackButton.VerticalAlignment = VerticalAlignment.Center;
        BackButton.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => BackShown());
        NowPlayingHost.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => BackShown());
        BackShown();
    }

    private void BackShown()
    {
        var wanted = ContentFrame.CanGoBack && _firstRun is null && NowPlayingHost.Visibility != Visibility.Visible ? Visibility.Visible : Visibility.Collapsed;
        if (BackButton.Visibility == wanted) return;
        BackButton.Visibility = wanted;
        DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, UpdateDragRegions);
    }

    /// <summary>The search stands over its own page, wide and round.</summary>
    private void SideSearch()
    {
        KopuzTopBar.Children.Remove(KopuzSearchSlot);
        KopuzSearchSlot.MaxWidth = double.PositiveInfinity;
        KopuzSearchSlot.Margin = new Thickness(32, 32, 32, 16);
        KopuzSearchSlot.Visibility = ContentFrame.Content is SearchPage ? Visibility.Visible : Visibility.Collapsed;
        TopBars.Children.Insert(0, KopuzSearchSlot);
        SearchBox.QueryIcon = null;
        SearchBox.PlaceholderText = WireText.T("Search for artists, albums or tracks...");
        SearchBox.MaxWidth = 672;
        SearchBox.CornerRadius = new CornerRadius(24);
        SearchBox.HorizontalAlignment = HorizontalAlignment.Stretch;
        var glyph = new FontIcon { Glyph = "\uE721", FontSize = 16, HorizontalAlignment = HorizontalAlignment.Left, IsHitTestVisible = false };
        Graft.Paint(glyph, (IconElement.ForegroundProperty, "Foreground", "TextFillColorSecondaryBrush"));
        // It stands in the field's front, wherever the page's width puts that.
        void Place() => glyph.Margin = new Thickness(Math.Max(0, (KopuzSearchSlot.ActualWidth - 672) / 2) + 18, 0, 0, 0);
        KopuzSearchSlot.SizeChanged += (_, _) => Place();
        Place();
        KopuzSearchSlot.Children.Add(glyph);
        Graft.Inset(SearchBox, new Thickness(46, 13, 16, 8), 48);
    }

    /// <summary>Where the search has a page of its own to stand on, that comes first.</summary>
    private void KyToSearch()
    {
        if (_kySide is null || ContentFrame.Content is SearchPage) return;
        Navigate(typeof(SearchPage), "");
        DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () => SearchBox.Focus(FocusState.Keyboard));
    }
}
