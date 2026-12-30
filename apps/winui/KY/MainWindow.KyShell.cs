using Kopuz.Controls;
using Kopuz.KY;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;

namespace Kopuz;

/// <summary>The Kopuz look's frame as the GPUI app draws it: title strip, top bar, playlists column, side panel.</summary>
public sealed partial class MainWindow
{
    private bool _kyShell;
    private readonly Dictionary<string, Border> _kyLines = new();
    private string? _kyLit;

    /// <summary>Once, after the app has put its Kopuz shell together.</summary>
    private void KyShell()
    {
        if (!KyLook.On || _kyShell || !_shellBuilt) return;
        _kyShell = true;
        Graft.Do("title strip", KyTitleStrip);
        if (Looks.Now.Nav == LookNav.List)
        {
            Graft.Do("playlists", KyPlaylistsColumn);
            Graft.Do("side list", KySide);
        }
        else
        {
            Graft.Do("top bar", KyTopBar);
            Graft.Do("search", KySearch);
            Graft.Do("playlists", KyPlaylistsColumn);
        }
        Graft.Do("side column", () =>
        {
            Graft.Side(Side);
            PaneHost.BackgroundSizing = BackgroundSizing.OuterBorderEdge;
            Graft.Paint(PaneHost, (Border.BackgroundProperty, "Background", "KyPanel"), (Border.BorderBrushProperty, "BorderBrush", "KyHairline"));
        });
        if (Looks.Now.Floats) Graft.Do("cards", KyCards);
        KyChrome((ContentFrame.Content as Pages.KopuzPage)?.Section);
    }

    /// <summary>The page and what is beside it as round cards on the look's own ground, which gives way to a picture behind the window.</summary>
    private void KyCards()
    {
        if (Nav.Content is not Grid around) return;
        var ground = new Border { IsHitTestVisible = false };
        Graft.Paint(ground, (Border.BackgroundProperty, "Background", "KyGround"));
        Grid.SetRowSpan(ground, 3);
        Root.Children.Insert(Root.Children.IndexOf(_backdrop) + 1, ground);
        void Ground() => ground.Visibility = BackdropPicture is null ? Visibility.Visible : Visibility.Collapsed;
        BackdropChanged += Ground;
        Ground();
        var card = new Border { Margin = new Thickness(8, 8, 12, 0), CornerRadius = new CornerRadius(28) };
        Graft.Paint(card, (Border.BackgroundProperty, "Background", "KyContainer"));
        Grid.SetColumn(card, 1);
        Grid.SetRow(card, 1);
        Grid.SetRowSpan(card, 2);
        around.Children.Insert(0, card);
        FrameHost.Margin = card.Margin;
        PaneHost.Margin = new Thickness(0, 8, 12, 0);
        Graft.Paint(PaneHost, (Border.BackgroundProperty, "Background", "KyContainer"));
        void Shape()
        {
            foreach (var host in new[] { FrameHost, PaneHost })
            {
                if (host.CornerRadius.BottomLeft != 28) host.CornerRadius = new CornerRadius(28);
                if (host.BorderThickness != default) host.BorderThickness = default;
            }
        }
        foreach (var host in new[] { FrameHost, PaneHost })
        {
            host.RegisterPropertyChangedCallback(Border.CornerRadiusProperty, (_, _) => Shape());
            host.RegisterPropertyChangedCallback(Border.BorderThicknessProperty, (_, _) => Shape());
        }
        Shape();
    }

    // ---- the side pane's width ----

    /// <summary>
    /// The app gives its side pane at most 360 and no way to change it. Here its edge can be dragged, for the lyrics and
    /// for the queue each on its own, and the lyrics start wider: they are the one thing in it that is read from afar.
    /// </summary>
    private void KyPane()
    {
        if (PaneHost.Parent is not Grid around) return;
        var edge = new KyEdge(() => PaneHost.ActualWidth, width =>
        {
            KyEdge.Choose(KyPaneName, width);
            if (KyPaneWidth is not { } fits) return;
            if (width is not null) KyEdge.Choose(KyPaneName, fits);
            PaneColumn.Width = new GridLength(fits);
        }) { Margin = new Thickness(-4, 0, 0, 0), Visibility = PaneHost.Visibility };
        Grid.SetColumn(edge, Grid.GetColumn(PaneHost));
        Grid.SetRow(edge, Grid.GetRow(PaneHost));
        Canvas.SetZIndex(edge, 1);
        around.Children.Add(edge);
        PaneHost.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => edge.Visibility = PaneHost.Visibility);
        PaneColumn.RegisterPropertyChangedCallback(ColumnDefinition.WidthProperty, (_, _) =>
        {
            if (PaneColumn.Width is { IsAbsolute: true, Value: > 0 } set && KyPaneWidth is { } fits && Math.Abs(set.Value - fits) > 0.5) PaneColumn.Width = new GridLength(fits);
        });
    }

    private string KyPaneName => _pane == SidePane.Lyrics ? "lyrics" : "pane";

    /// <summary>What the open pane should have, within what the window can spare; null while there is no window yet.</summary>
    private double? KyPaneWidth => Root.ActualWidth <= 0 ? null
        : Math.Clamp(KyEdge.Chosen(KyPaneName) ?? (_pane == SidePane.Lyrics ? 400 : KyLook.On ? 320 : 360), 260, Math.Max(280, Math.Min(1000, Root.ActualWidth - LibraryColumn.Width.Value - 400)));

    private void KyTitleStrip()
    {
        Grid.SetColumn(Identity, 0);
        Grid.SetColumnSpan(Identity, 6);
        Identity.HorizontalAlignment = HorizontalAlignment.Center;
        if (Identity.Children.OfType<Image>().FirstOrDefault() is { } logo) logo.Visibility = Visibility.Collapsed;
        AppTitle.FontSize = 11;
        Graft.Paint(AppTitle, (TextBlock.ForegroundProperty, "Foreground", "KyFaint"));
        // The strip is the theme's own ground, clear of the cover, over the full player too, where the app would drop the name.
        var ground = new Border { IsHitTestVisible = false, BorderThickness = new Thickness(0, 0, 0, 1), BackgroundSizing = BackgroundSizing.OuterBorderEdge };
        Graft.Paint(ground, (Border.BackgroundProperty, "Background", "KyTitleRow"), (Border.BorderBrushProperty, "BorderBrush", "KyHairline"));
        Grid.SetColumnSpan(ground, 6);
        AppTitleBar.Children.Insert(0, ground);
        Identity.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) =>
        {
            if (Identity.Visibility != Visibility.Visible && NowPlayingHost.Visibility == Visibility.Visible) Identity.Visibility = Visibility.Visible;
        });
    }

    private void KyTopBar()
    {
        KopuzTopBar.Height = 44;
        KopuzTopBar.BackgroundSizing = BackgroundSizing.OuterBorderEdge;
        Graft.Paint(KopuzTopBar, (Panel.BackgroundProperty, "Background", "KyPanel"), (Grid.BorderBrushProperty, "BorderBrush", "KyHairline"));
        foreach (var button in new[] { KopuzBack, KopuzForward }) Graft.Chrome(button);
        KopuzTabs.Spacing = 4;
        KopuzTabs.Margin = new Thickness(4, 0, 0, 0);
        foreach (var (tag, button) in _kopuzTabs)
        {
            button.Height = 36;
            button.MinHeight = 0;
            button.VerticalContentAlignment = VerticalAlignment.Stretch;
            if (button.Content is not StackPanel face) continue;
            face.VerticalAlignment = VerticalAlignment.Center;
            if (face.Children.OfType<FontIcon>().FirstOrDefault() is { } icon) icon.FontSize = 16;
            button.Content = null;
            var line = new Border { Height = 2, CornerRadius = new CornerRadius(1), VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(-4, 0, -4, -7) };
            Graft.Paint(line, (Border.BackgroundProperty, "Background", "TextFillColorPrimaryBrush"));
            button.Content = new Grid { Children = { face, line } };
            _kyLines[tag] = line;
        }
        KopuzTools.Spacing = 2;
        foreach (var child in KopuzTools.Children)
            if (child is Control tool) Graft.Chrome(tool);
        if (SourceButton.Content is StackPanel source)
        {
            // Name, dot, arrow.
            source.Children.Remove(StatusDot);
            source.Children.Insert(1, StatusDot);
            StatusDot.Width = StatusDot.Height = 6;
            var sign = new FontIcon { FontSize = 14 };
            Graft.Paint(sign, (IconElement.ForegroundProperty, "Foreground", "TextFillColorPrimaryBrush"));
            source.Children.Insert(0, sign);
            void Kind() => sign.Glyph = KySource.Glyph(Session.Source);
            Session.SourceChanged += Kind;
            Kind();
            SourceText.FontSize = 14;
            SourceText.FontWeight = FontWeights.SemiBold;
        }
        SourceButton.Width = 186;
        SourceButton.HorizontalContentAlignment = HorizontalAlignment.Right;
        SourceButton.Height = 30;
        SourceButton.MinHeight = 0;
        SourceButton.CornerRadius = new CornerRadius(8);
    }

    /// <summary>The app's search box, drawn as the GPUI app's: the glyph in front, the palette's key at its end.</summary>
    private void KySearch()
    {
        KopuzSearchSlot.MaxWidth = 440;
        SearchBox.QueryIcon = null;
        SearchBox.PlaceholderText = WireText.T("Search for artists, albums or tracks...");
        SearchBox.MaxWidth = 440;
        var glyph = new FontIcon { Glyph = "\uE721", FontSize = 14, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(10, 0, 0, 0), IsHitTestVisible = false };
        Graft.Paint(glyph, (IconElement.ForegroundProperty, "Foreground", "KyFaint"));
        var key = Graft.Keycap(Shortcuts.Text("palette") is { Length: > 0 } set ? set : "Ctrl+K");
        key.HorizontalAlignment = HorizontalAlignment.Right;
        key.Margin = new Thickness(0, 0, 8, 0);
        key.Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent);
        key.Tapped += (_, args) =>
        {
            args.Handled = true;
            TogglePalette();
        };
        KopuzSearchSlot.Children.Add(glyph);
        KopuzSearchSlot.Children.Add(key);
        SearchBox.GotFocus += (_, _) => key.Visibility = Visibility.Collapsed;
        SearchBox.LostFocus += (_, _) => key.Visibility = Visibility.Visible;
        Graft.Inset(SearchBox, new Thickness(32, 5, 64, 2), 30);
    }

    private void KyPlaylistsColumn()
    {
        Graft.Paint(PlaylistsPanel, (Panel.BackgroundProperty, "Background", "KyPanel"), (Grid.BorderBrushProperty, "BorderBrush", "KyHairline"));
        PlaylistsPanel.BackgroundSizing = BackgroundSizing.OuterBorderEdge;
        PlaylistsPanel.Padding = new Thickness(0);
        PlaylistsPanel.RowSpacing = 0;
        if (PlaylistsPanel.Children.OfType<Grid>().FirstOrDefault() is { } head)
        {
            head.Height = 41;
            head.Padding = new Thickness(12, 0, 8, 0);
            head.BorderThickness = new Thickness(0, 0, 0, 1);
            Graft.Paint(head, (Grid.BorderBrushProperty, "BorderBrush", "KyHairline"));
            if (head.Children.OfType<TextBlock>().FirstOrDefault() is { } title)
            {
                title.FontSize = 12;
                Graft.Paint(title, (TextBlock.ForegroundProperty, "Foreground", "KyFaint"));
            }
            if (head.Children.OfType<Button>().FirstOrDefault() is { } close)
            {
                Graft.Chrome(close, 28, 13);
                // Making a playlist keeps a place of its own, in the head instead of under the list.
                var add = new Button { Style = close.Style, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 0, 32, 0), Content = new FontIcon { Glyph = "\uE710", FontSize = 13 } };
                Graft.Chrome(add, 28, 13);
                var label = WireText.T("New playlist");
                AutomationProperties.SetName(add, label);
                ToolTipService.SetToolTip(add, label);
                add.Click += OnPanelNewPlaylist;
                add.Tag = "ky-add";
                head.Children.Add(add);
            }
        }
        PlaylistsList.Padding = new Thickness(8, 4, 8, 4);
        if (PlaylistsList.ItemContainerStyle is { } old)
        {
            var row = new Style(typeof(ListViewItem)) { BasedOn = old };
            row.Setters.Add(new Setter(FrameworkElement.MinHeightProperty, 34d));
            row.Setters.Add(new Setter(FrameworkElement.HeightProperty, 34d));
            row.Setters.Add(new Setter(Control.CornerRadiusProperty, new CornerRadius(8)));
            PlaylistsList.ItemContainerStyle = row;
        }
        Graft.Icons(PlaylistsList);
        PlaylistsList.ContainerContentChanging += (_, args) =>
        {
            if (args.InRecycleQueue || args.ItemContainer is not { } container) return;
            var open = (args.Item as Tile)?.Glyph == KyOpenPlaylist;
            container.Background = open ? global::Kopuz.Theme.Brush("KyLit") : null;
            container.Foreground = global::Kopuz.Theme.Brush(open ? "TextFillColorPrimaryBrush" : "TextFillColorSecondaryBrush");
        };
        global::Kopuz.Theme.Changed += KyPlaylists;
    }

    internal void KyGo(string tag) => NavigateTo(tag);

    /// <summary>The palette's first section as the GPUI app has it: what can be done with the song that plays.</summary>
    private Controls.PaletteSection? KyCurrentTrack(bool searching)
    {
        if (!KyLook.On || searching || Daemon.Track is not { } track) return null;
        static Controls.PaletteItem Verb(string label, string glyph, Action run, string? hint = null) => new(WireText.T(label), Graft.Glyph(label, glyph), run) { Hint = hint };
        var single = new V1.QueueContext { Tracks = new V1.QueueContext.Types.TrackKeys { Keys = { track.Key } } };
        var verbs = new List<Controls.PaletteItem>
        {
            Verb(Daemon.Playing ? "Pause" : "Play", Daemon.Playing ? "\uE769" : "\uE768", Daemon.Toggle, Shortcuts.Text("toggle")),
            Verb("Play next", "\uE893", () => Daemon.ChangeQueue(single, V1.QueueMode.PlayNext)),
            Verb("Add to queue", "\uE710", () => Daemon.ChangeQueue(single, V1.QueueMode.Append)),
        };
        if (Session.FavoritesKnown)
        {
            var favorite = Session.IsFavorite(track.Key);
            verbs.Add(Verb(favorite ? "Remove from favorites" : "Add to favorites", favorite ? "\uEB52" : "\uEB51", () => Session.SetFavorite(track.Key, !favorite), Shortcuts.Text("like")));
        }
        if (track.Credits.FirstOrDefault(credit => credit.HasKey) is { } by)
            verbs.Add(Verb("Go to artist", "\uE77B", () => Navigate(typeof(Pages.ArtistPage), new V1.ArtistInfo { Key = by.Key, Name = by.Name })));
        if (track.AlbumId.Length > 0) verbs.Add(Verb("Go to album", "\uE93C", () => Navigate(typeof(Pages.DetailPage), new Detail.Album(track.AlbumId))));
        verbs.Add(Verb("Share", "\uE72D", () => _ = Actions.ShareAsync(track)));
        verbs.Add(Verb("Song info", "\uE946", () => _ = Actions.ShowInfoAsync(track)));
        verbs.Add(Verb("Now playing", "\uE740", () => ShowNowPlaying(true), Shortcuts.Text("now-playing")));
        return new($"{WireText.T("Current track")} · {track.Title}", verbs);
    }

    /// <summary>What the page that shows was opened with.</summary>
    internal object? KyParameter => CurrentParameter;

    /// <summary>The words are in their language, so the window can be looked at.</summary>
    internal bool KyShown => Root.Opacity >= 1;

    /// <summary>Writes down where the window is, for the one that opens in its place.</summary>
    internal void KyKeepPlace()
    {
        ExitMiniPlayerIfOpen();
        SaveWindowBounds();
    }

    /// <summary>Marks the row of the playlist whose page is open; a tile has no other field to say it with.</summary>
    private const string KyOpenPlaylist = "ky-open";

    /// <summary>The rows as "5 tracks", the open one lit, after the app has filled the list.</summary>
    private void KyPlaylists()
    {
        if (KyInPlace) return;
        if (_kySide is not null) SideLists();
        if (!_kyShell || PlaylistsPanel.Visibility != Visibility.Visible) return;
        Graft.Do("playlist rows", () =>
        {
            PanelNewPlaylist.Visibility = Visibility.Collapsed;
            if (PlaylistsPanel.Children.OfType<Grid>().FirstOrDefault()?.Children.OfType<Button>().FirstOrDefault(button => button.Tag as string == "ky-add") is { } add)
                add.Visibility = Session.CanEditPlaylists ? Visibility.Visible : Visibility.Collapsed;
            var open = ContentFrame.Content is Pages.DetailPage && CurrentParameter is Detail.Playlist here ? here.Id : null;
            PlaylistsList.ItemsSource = Session.Playlists.Playlists.Select(playlist => new Tile
            {
                Title = playlist.Name, Subtitle = Format.Count(playlist.TrackKeys.Count, "track"), Value = playlist,
                Glyph = playlist.Id == open ? KyOpenPlaylist : "",
                Open = () => Navigate(typeof(Pages.DetailPage), new Detail.Playlist(playlist.Id)),
                Menu = menu => Actions.PlaylistMenu(menu, playlist),
            }).ToList();
        });
    }

    /// <summary>After the app has marked where the window is.</summary>
    private void KyChrome(string? section)
    {
        if (!_kyShell) return;
        var page = ContentFrame.Content;
        // The app asks before the page has been told which playlist it is.
        var playlist = page is Pages.DetailPage && CurrentParameter is Detail.Playlist;
        var library = playlist || section is "Songs" or "Albums" or "Artists" or "Playlists" or "Genres";
        // An album or an artist stays in the part of the app it was opened from.
        var inside = !playlist && page is Pages.DetailPage or Pages.ArtistPage;
        if (!inside) _kyLit = library ? "Library" : section;
        foreach (var (tag, line) in _kyLines)
        {
            var on = tag == _kyLit;
            line.Visibility = on ? Visibility.Visible : Visibility.Collapsed;
            if (!on || !_kopuzTabs.TryGetValue(tag, out var tab)) continue;
            tab.Background = global::Kopuz.Theme.Brush("KyLit");
            tab.Foreground = global::Kopuz.Theme.Brush("TextFillColorPrimaryBrush");
            AutomationProperties.SetItemStatus(tab, "Selected");
        }
        // It always has the library's genres to show.
        if (_kopuzTabs.TryGetValue("Discover", out var discover)) discover.Visibility = Visibility.Visible;
        // The library's sections are at the head of its own pages, and the playlists button only matters while their column is shut.
        LibraryFacets.Visibility = Visibility.Collapsed;
        KopuzPlaylistsToggle.Visibility = PlaylistsPanel.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
        SideChrome(page, section);
        if (page is Pages.KopuzPage shown) Graft.Section(shown);
    }
}
