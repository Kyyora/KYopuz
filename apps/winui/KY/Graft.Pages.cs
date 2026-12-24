using System.Runtime.CompilerServices;
using Grpc.Core;
using Kopuz.Controls;
using Kopuz.Pages;
using Kopuz.V1;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using ArtistPage = Kopuz.Pages.ArtistPage;

namespace Kopuz.KY;

/// <summary>The pages: a column of at most 1400 in the middle, its head, and what stands under it.</summary>
internal static partial class Graft
{
    /// <summary>What a page does when its width or its place in the app changes.</summary>
    private sealed class Hand
    {
        public Action<double>? Spread;
        public Action? Section;
    }

    private static readonly ConditionalWeakTable<KopuzPage, Hand> Hands = new();

    /// <summary>Whether a page was found as expected: what follows its width is set last.</summary>
    public static bool Fitted(KopuzPage page) => Hands.TryGetValue(page, out var hand) && hand.Spread is not null;

    /// <summary>The room beside the page's column, on top of its 32.</summary>
    private static double Beside(double width) => Math.Max(0, Math.Floor((width - 1400) / 2));

    /// <summary>Once per page, before it first shows.</summary>
    public static void Page(KopuzPage page)
    {
        KyStill.Begin();
        if (!KyLook.On || Hands.TryGetValue(page, out _)) return;
        var hand = new Hand();
        Hands.Add(page, hand);
        Do($"page {page.GetType().Name}", () =>
        {
            Words(page);
            switch (page)
            {
                case HomePage home: Home(home, hand); break;
                case SongsPage songs: Songs(songs, hand); break;
                case DetailPage detail: Detailed(detail, hand); break;
                case ArtistPage artist: Artist(artist, hand); break;
                case DiscoverPage discover: Discover(discover, hand); break;
                case SettingsPage settings: Settings(settings, hand); break;
                case RadioPage radio: Radio(radio, hand); break;
                case GridPage grid: Cards(grid, hand); break;
                case SearchPage search: Search(search, hand); break;
                case ActivityPage activity: Activity(activity, hand); break;
                default: Plain(page, hand); break;
            }
        });
        page.SizeChanged += (_, args) => Do("page width", () => hand.Spread?.Invoke(args.NewSize.Width));
        page.Loaded += (_, _) =>
        {
            Do("titles", () => Titles(page));
            Section(page);
            if (page.ActualWidth > 0) Do("page width", () => hand.Spread?.Invoke(page.ActualWidth));
        };
    }

    /// <summary>After a navigation: the same page can come back as another section.</summary>
    public static void Section(KopuzPage page)
    {
        if (Hands.TryGetValue(page, out var hand)) Do("section", () => hand.Section?.Invoke());
    }

    /// <summary>The app sets the Kopuz look's titles to 34 bold in code; the GPUI app's are 30 and semibold.</summary>
    private static void Titles(DependencyObject root)
    {
        var title = Look("PageTitle");
        for (var index = 0; index < VisualTreeHelper.GetChildrenCount(root); index++)
        {
            var child = VisualTreeHelper.GetChild(root, index);
            if (child is ItemsStackPanel or ItemsWrapGrid or ItemsRepeater or Controls.Shelf or SelectorItem) continue;
            if (child is TextBlock block && ReferenceEquals(block.Style, title)) Letter(block, Looks.Now.Title, Looks.Now.TitleWeight, 36);
            Titles(child);
        }
    }

    // ---- The library's pages ----

    private static readonly (string Tag, string Label, string Glyph)[] Facets =
    [
        ("Playlists", "Playlists", "\uE8FD"), ("Songs", "Tracks", "\uE8D6"), ("Albums", "Albums", "\uE93C"), ("Artists", "Artists", "\uE77B"), ("Genres", "Genres", "\uE8EC"),
    ];

    /// <summary>How much of each the library holds, kept until it changes.</summary>
    private static readonly Dictionary<string, uint> Totals = new();
    private static (long Generation, string? Source) _counted = (-1, null);
    private static Task? _counting;

    private static Task CountAsync()
    {
        var now = (Session.LibraryGeneration, Session.Source?.Id);
        if (_counted == now && _counting is not null) return _counting;
        _counted = now;
        return _counting = Run();

        async Task Run()
        {
            try
            {
                var api = Session.Daemon.Api;
                var one = new V1.Page { Limit = 1 };
                var tracks = api.GetTracksAsync(new TracksRequest { Filter = new TrackFilter(), Page = one }, cancellationToken: Session.Lifetime).ResponseAsync;
                var albums = api.GetAlbumsAsync(new AlbumsRequest { Query = new AlbumQuery(), Page = one }, cancellationToken: Session.Lifetime).ResponseAsync;
                var artists = api.GetArtistsAsync(new ArtistsRequest { Query = new ArtistQuery(), Page = one }, cancellationToken: Session.Lifetime).ResponseAsync;
                await Task.WhenAll(tracks, albums, artists);
                Totals["Songs"] = (await tracks).Total;
                Totals["Albums"] = (await albums).Total;
                Totals["Artists"] = (await artists).Total;
            }
            catch (Exception error) when (error is RpcException or OperationCanceledException or ObjectDisposedException)
            {
                // Asked again on the next visit.
                _counted = (-1, null);
            }
        }
    }

    /// <summary>The pieces of a page's head as the app made them.</summary>
    private sealed record Pieces(Grid Top, Grid Bar, TextBlock Title, TextBlock Count, FrameworkElement? Above, AutoSuggestBox Filter, ScrollViewer Commands, FrameworkElement? End, FrameworkElement[] Tools);

    /// <summary>
    /// Title, then the library's sections with their counts and the sorting beside them, then the filter with the page's
    /// commands. A page outside the library has its count beside the title and its sorting on the same line.
    /// </summary>
    private static void Head(KopuzPage page, Hand hand, Pieces piece)
    {
        var (top, bar) = (piece.Top, piece.Bar);
        Holder(top, piece.Title)?.Children.Clear();
        top.Children.Clear();
        top.ColumnDefinitions.Clear();
        top.ColumnDefinitions.Add(new ColumnDefinition());
        top.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        for (var row = 0; row < 3; row++) top.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        if (piece.Above is { } above)
        {
            Grid.SetColumnSpan(above, 2);
            top.Children.Add(above);
        }

        var library = new TextBlock { Text = WireText.T("Your Library"), Style = Look("PageTitle"), Height = Looks.Now.TitleBox };
        piece.Title.Height = Looks.Now.TitleBox;
        Letter(piece.Count, 14);
        piece.Count.VerticalAlignment = VerticalAlignment.Bottom;
        piece.Count.Margin = new Thickness(0, 0, 0, 5);
        var names = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, Children = { library, piece.Title, piece.Count } };
        Grid.SetRow(names, 1);
        top.Children.Add(names);

        var segments = Facets.Select(facet => (facet.Tag, facet.Label, Button: Segment(facet.Glyph, facet.Label, 6, () => Session.Window.KyGo(facet.Tag)))).ToList();
        var shelf = Segments(8, [.. segments.Select(segment => segment.Button)]);
        shelf.Margin = new Thickness(0, 13, 0, 0);
        Grid.SetRow(shelf, 2);
        top.Children.Add(shelf);

        // The old app's library has cards with its numbers instead, and its list beside the page leads to the rest.
        var own = Looks.Now.Nav == LookNav.List;
        var numbers = own ? Numbers() : null;
        if (numbers is not null)
        {
            Grid.SetRow(numbers.Row, 2);
            Grid.SetColumnSpan(numbers.Row, 2);
            top.Children.Add(numbers.Row);
        }
        if (Looks.Now.Eyebrows)
        {
            var word = Eyebrow("Library");
            word.VerticalAlignment = VerticalAlignment.Top;
            word.Margin = new Thickness(0, -13, 0, 0);
            Grid.SetRow(word, 1);
            top.Children.Add(word);
        }

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
        foreach (var tool in piece.Tools)
        {
            Free(bar, tool);
            if (tool is Control button) Pill(button, 30, 16, 8, 16, 12);
            tools.Children.Add(tool);
        }
        Grid.SetColumn(tools, 1);
        top.Children.Add(tools);

        // The second line: the filter first, then what can be done with the list.
        Free(top, piece.Filter);
        var filter = Field(piece.Filter);
        bar.ColumnDefinitions.Clear();
        bar.ColumnSpacing = 8;
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        bar.ColumnDefinitions.Add(new ColumnDefinition());
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        bar.Children.Insert(0, filter);
        Grid.SetColumn(piece.Commands, 1);
        piece.Commands.VerticalAlignment = VerticalAlignment.Center;
        if (piece.End is { } end) Grid.SetColumn(end, 2);

        var narrow = false;
        void Sync()
        {
            var section = page.Section;
            var inside = section is "Songs" or "Albums" or "Artists" or "Playlists" or "Genres";
            var whole = inside && (!own || section == "Songs");
            library.Visibility = whole ? Visibility.Visible : Visibility.Collapsed;
            shelf.Visibility = inside && !own ? Visibility.Visible : Visibility.Collapsed;
            piece.Title.Visibility = piece.Count.Visibility = whole ? Visibility.Collapsed : Visibility.Visible;
            if (numbers is not null)
            {
                numbers.Row.Visibility = whole ? Visibility.Visible : Visibility.Collapsed;
                numbers.Show();
            }
            // The facets need the whole line in a narrow window.
            var under = inside && !narrow && !own;
            Grid.SetRow(tools, under ? 2 : 1);
            Grid.SetColumnSpan(shelf, narrow ? 2 : 1);
            tools.VerticalAlignment = under ? VerticalAlignment.Bottom : VerticalAlignment.Center;
            tools.Margin = new Thickness(0, 0, 0, under ? 4 : 0);
            if (!inside) return;
            foreach (var (tag, label, button) in segments)
            {
                Choose(button, tag == section);
                button.Visibility = tag != "Genres" || Session.HasGenres ? Visibility.Visible : Visibility.Collapsed;
                var total = tag switch
                {
                    "Playlists" => (uint)Session.Playlists.Playlists.Count,
                    "Genres" => (uint)Session.Genres.Count,
                    _ => Totals.GetValueOrDefault(tag),
                };
                if ((button.Content as StackPanel)?.Children.OfType<TextBlock>().FirstOrDefault() is { } text)
                    text.Text = total > 0 ? $"{WireText.T(label)} {total}" : WireText.T(label);
            }
        }
        async void Recount()
        {
            Do("facets", Sync);
            await CountAsync();
            Do("facets", Sync);
        }
        hand.Section = Recount;
        page.Loaded += (_, _) =>
        {
            Session.LibraryChanged += Recount;
            Session.PlaylistsChanged += Recount;
        };
        page.Unloaded += (_, _) =>
        {
            Session.LibraryChanged -= Recount;
            Session.PlaylistsChanged -= Recount;
        };
        Sync();
        hand.Spread += width =>
        {
            var side = 32 + Beside(width);
            top.Padding = new Thickness(side, 32, side, 0);
            bar.Padding = new Thickness(side, 16, side, 0);
            filter.Width = Math.Clamp(width * .4, 180, 416);
            if (narrow == width < 800) return;
            narrow = width < 800;
            Sync();
        };
    }

    private sealed record NumberCards(Grid Row, Action Show);

    /// <summary>How much of each there is, on cards that open it.</summary>
    private static NumberCards Numbers()
    {
        var row = new Grid { ColumnSpacing = 16, RowSpacing = 16, Margin = new Thickness(0, 24, 0, 8) };
        var cards = new List<(string Tag, Button Card, TextBlock Value)>();
        foreach (var (tag, label, glyph) in new[] { ("Songs", "Tracks", "\uE8D6"), ("Albums", "Albums", "\uE93C"), ("Artists", "Artists", "\uE77B"), ("Playlists", "Playlists", "\uE8FD"), ("Genres", "Genres", "\uE8EC") })
        {
            var icon = new FontIcon { Glyph = glyph, FontSize = 18 };
            Paint(icon, (IconElement.ForegroundProperty, "Foreground", "KyCaption"));
            var box = new Border { Width = 44, Height = 44, CornerRadius = new CornerRadius(8), Child = icon };
            Paint(box, (Border.BackgroundProperty, "Background", "KyFill"));
            var name = new TextBlock { Text = WireText.T(label), FontSize = 12, FontWeight = FontWeights.Medium, TextTrimming = TextTrimming.CharacterEllipsis };
            Ink(name, "TextFillColorTertiaryBrush");
            var value = new TextBlock { FontSize = 24, FontWeight = FontWeights.SemiBold, LineHeight = 30 };
            Ink(value, "TextFillColorPrimaryBrush");
            var face = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 14, Children = { box, new StackPanel { VerticalAlignment = VerticalAlignment.Center, Children = { name, value } } } };
            var card = new Button
            {
                Style = Look("RoundButton"), Width = double.NaN, Height = 84, CornerRadius = new CornerRadius(12), Padding = new Thickness(16, 0, 8, 0), BorderThickness = new Thickness(1), Content = face,
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left, VerticalContentAlignment = VerticalAlignment.Center,
            };
            Paint(card, (Control.BorderBrushProperty, "BorderBrush", "KyHairline"));
            card.Click += (_, _) => Session.Window.KyGo(tag);
            cards.Add((tag, card, value));
            row.Children.Add(card);
        }
        void Lay()
        {
            var shown = cards.Where(card => card.Card.Visibility == Visibility.Visible).ToList();
            var fit = row.ActualWidth <= 0 ? shown.Count : Math.Clamp((int)((row.ActualWidth + 16) / 196), 1, shown.Count);
            // Five that need a second row stand three and two.
            if (fit < shown.Count) fit = Math.Min(fit, (shown.Count + 1) / 2);
            if (row.ColumnDefinitions.Count != fit)
            {
                row.ColumnDefinitions.Clear();
                for (var column = 0; column < fit; column++) row.ColumnDefinitions.Add(new ColumnDefinition());
            }
            row.RowDefinitions.Clear();
            for (var line = 0; line * fit < shown.Count; line++) row.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            for (var at = 0; at < shown.Count; at++)
            {
                Grid.SetColumn(shown[at].Card, at % fit);
                Grid.SetRow(shown[at].Card, at / fit);
            }
        }
        row.SizeChanged += (_, args) =>
        {
            if (Math.Abs(args.NewSize.Width - args.PreviousSize.Width) > .5) Do("numbers", Lay);
        };
        void Show()
        {
            foreach (var (tag, card, value) in cards)
            {
                value.Text = (tag switch { "Playlists" => (uint)Session.Playlists.Playlists.Count, "Genres" => (uint)Session.Genres.Count, _ => Totals.GetValueOrDefault(tag) }).ToString("N0");
                if (tag == "Genres") card.Visibility = Session.HasGenres ? Visibility.Visible : Visibility.Collapsed;
            }
            Lay();
        }
        return new NumberCards(row, Show);
    }

    /// <summary>The GPUI app's segmented box around a few choices.</summary>
    private static Border Segments(double corner, params Button[] choices)
    {
        if (Looks.Now.Tonal) corner = 19;
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
        foreach (var choice in choices) row.Children.Add(choice);
        var box = new Border
        {
            Height = 38, CornerRadius = new CornerRadius(corner), BorderThickness = new Thickness(1), Padding = new Thickness(4), HorizontalAlignment = HorizontalAlignment.Left, Child = row,
        };
        Paint(box, (Border.BackgroundProperty, "Background", "KyFill"), (Border.BorderBrushProperty, "BorderBrush", "KyHairline"));
        return box;
    }

    /// <summary>One choice of a segmented box, lit by <see cref="Choose"/>.</summary>
    private static Button Segment(string? glyph, string label, double corner, Action click)
    {
        if (Looks.Now.Tonal) corner = 14;
        var face = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 7, VerticalAlignment = VerticalAlignment.Center };
        if (glyph is not null) face.Children.Add(new FontIcon { Glyph = glyph, FontSize = 13 });
        face.Children.Add(new TextBlock { Text = WireText.T(label), FontSize = 12, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
        var button = new Button { Width = double.NaN, Height = 28, Padding = new Thickness(12, 0, 12, 0), CornerRadius = new CornerRadius(corner), Content = face };
        AutomationProperties.SetName(button, WireText.T(label));
        button.Click += (_, _) => click();
        Choose(button, false);
        return button;
    }

    private static void Choose(Button button, bool on)
    {
        button.Style = Dress("Button", Look("RoundButton"),
            (Control.BackgroundProperty, "Background", on ? Looks.Now.Tonal ? "KyTone" : "KyLit" : "KyClear"),
            (Control.ForegroundProperty, "Foreground", on ? "TextFillColorPrimaryBrush" : "KyFaint"));
        AutomationProperties.SetItemStatus(button, on ? "Selected" : "");
    }

    /// <summary>The page's commands as small round chips.</summary>
    private static void Chips(IEnumerable<UIElement> commands)
    {
        foreach (var button in commands.OfType<Control>())
            Pill(button, 28, 12, 14, 12, (button as ContentControl)?.Content is FontIcon ? 8 : 12);
    }

    private static void Songs(SongsPage page, Hand hand)
    {
        if (page.Content is not Grid root || Part<TextBlock>(page, "TitleText") is not { } title || Part<TextBlock>(page, "CountText") is not { } count
            || Part<AutoSuggestBox>(page, "FilterBox") is not { } filter || Holder(root, filter) is not Grid top || Part<StackPanel>(page, "PlayCommands") is not { } commands
            || Part<DropDownButton>(page, "SortButton") is not { } sort || Part<ListView>(page, "List") is not { } list || Part<TrackHeader>(page, "Header") is not { } header) return;
        if (root.Children.OfType<Grid>().FirstOrDefault(grid => !ReferenceEquals(grid, top)) is not { } bar
            || bar.Children.OfType<ScrollViewer>().FirstOrDefault() is not { } scroll) return;
        Head(page, hand, new Pieces(top, bar, title, count, null, filter, scroll, Part<Button>(page, "RefreshButton"), [sort]));
        Chips(commands.Children);
        if (Part<StackPanel>(page, "SelectionCommands") is { } chosen) Chips(chosen.Children);
        hand.Spread += width =>
        {
            var beside = Beside(width);
            header.Margin = new Thickness(beside, 16, beside, 0);
            list.Padding = new Thickness(beside, 8, beside, 32);
        };
    }

    // ---- Grids of cards ----

    private static void Cards(GridPage page, Hand hand)
    {
        if (page.Content is not Grid root || root.Children.Count < 3 || root.Children[0] is not Grid top || root.Children[1] is not Grid bar
            || root.Children.OfType<GridView>().FirstOrDefault() is not { } cards || top.Children.OfType<StackPanel>().FirstOrDefault() is not { } names
            || top.Children.OfType<AutoSuggestBox>().FirstOrDefault() is not { } filter
            || bar.Children.OfType<ScrollViewer>().FirstOrDefault() is not { Content: StackPanel left } scroll) return;
        var texts = names.Children.OfType<TextBlock>().ToList();
        if (texts.Count < 2) return;
        var tools = new List<FrameworkElement>();
        if (left.Children.OfType<DropDownButton>().FirstOrDefault() is { } sort) tools.Add(sort);
        var views = bar.Children.OfType<StackPanel>().FirstOrDefault();
        if (views?.Children.OfType<ToggleButton>().ToList() is { Count: 2 } pair)
        {
            bar.Children.Remove(views);
            tools.Add(View(pair[0], pair[1]));
        }
        Head(page, hand, new Pieces(top, bar, texts[0], texts[1], names.Children.OfType<BreadcrumbBar>().FirstOrDefault(), filter, scroll, null, [.. tools]));
        if (left.Children.OfType<StackPanel>().FirstOrDefault() is { } commands)
            // The app makes them anew with every load.
            commands.SizeChanged += (_, _) => Do("chips", () => Chips(commands.Children));

        var width = 0.0;
        var padding = cards.Padding;
        void Lay()
        {
            if (width <= 0) return;
            var beside = Beside(width);
            var rows = ReferenceEquals(cards.ItemContainerStyle, Look("TileRowItem"));
            padding = rows ? new Thickness(32 + beside, 16, 32 + beside, 32) : new Thickness(32 + beside, 16, 8 + beside, 32);
            if (cards.Padding != padding) cards.Padding = padding;
            if (rows || cards.ItemsPanelRoot is not ItemsWrapGrid wrap) return;
            var room = width - 2 * (32 + beside) + 24;
            var slot = room / Math.Max(2, Math.Floor(room / 184));
            CardCover = Math.Floor(slot - 24 - 32);
            wrap.ItemWidth = slot - .1;
            wrap.ItemHeight = CardCover + 32 + 12 + 24 + 32 + 24;
            foreach (var item in wrap.Children.OfType<GridViewItem>())
                if (item.ContentTemplateRoot is TileView view) SizeCard(view);
        }
        hand.Spread += now =>
        {
            width = now;
            Lay();
        };
        // The app sets its own padding whenever it changes between cards and rows.
        cards.RegisterPropertyChangedCallback(Control.PaddingProperty, (_, _) =>
        {
            if (cards.Padding != padding) cards.DispatcherQueue.TryEnqueue(() => Do("cards", Lay));
        });
        cards.ContainerContentChanging += First;
        void First(ListViewBase sender, ContainerContentChangingEventArgs args)
        {
            cards.ContainerContentChanging -= First;
            cards.DispatcherQueue.TryEnqueue(() => Do("cards", Lay));
        }
    }

    /// <summary>The GPUI app's one View button in place of the app's two toggles, which do the work.</summary>
    private static DropDownButton View(ToggleButton grid, ToggleButton list)
    {
        var menu = new MenuFlyout { Placement = FlyoutPlacementMode.BottomEdgeAlignedRight };
        RadioMenuFlyoutItem Item(string label, ToggleButton toggle)
        {
            var item = new RadioMenuFlyoutItem { Text = WireText.T(label), GroupName = "ky-view" };
            item.Click += (_, _) =>
            {
                if (toggle.IsChecked != true) new ToggleButtonAutomationPeer(toggle).Toggle();
            };
            menu.Items.Add(item);
            return item;
        }
        var cards = Item("Grid view", grid);
        var rows = Item("List view", list);
        menu.Opening += (_, _) => (list.IsChecked == true ? rows : cards).IsChecked = true;
        var label = WireText.T("View");
        var button = new DropDownButton
        {
            Flyout = menu,
            Content = new StackPanel { Orientation = Orientation.Horizontal, Children = { new FontIcon { Glyph = "\uE9E9" }, new TextBlock { Text = label } } },
        };
        AutomationProperties.SetName(button, label);
        return button;
    }

    // ---- Home ----

    private static void Home(HomePage page, Hand hand)
    {
        if (Part<ListView>(page, "List") is not { } list) return;
        foreach (var name in new[] { "Greeting", "Subtitle" })
            Free(list, Part<TextBlock>(page, name));
        if (Part<Button>(page, "CustomizeButton") is { } customize)
        {
            Pill(customize, 24, 14, 12, 13, 8);
            customize.VerticalAlignment = VerticalAlignment.Top;
        }
        if (Looks.Now.Nav == LookNav.List) Homed(page, list);
        if (list.Header is StackPanel head)
        {
            head.Spacing = 48;
            head.Margin = new Thickness(0, 0, 0, 48);
        }
        if (list.ItemContainerStyle is { } old)
        {
            var apart = new Style(typeof(ListViewItem)) { BasedOn = old };
            apart.Setters.Add(new Setter(FrameworkElement.MarginProperty, new Thickness(0, 0, 0, 48)));
            list.ItemContainerStyle = apart;
        }
        hand.Spread += width => list.Padding = new Thickness(Beside(width), 32, Beside(width), 32);
    }

    /// <summary>"Home" in the old app's heaviest letters, and what changes the page as a small pill at its right.</summary>
    private static void Homed(HomePage page, ListView list)
    {
        if (list.Header is not StackPanel head) return;
        var title = new TextBlock { Text = Looks.Now.HomeTitle > 0 ? WireText.T("Home") : "", FontSize = Math.Max(24, Looks.Now.HomeTitle), FontWeight = Looks.Now.Tonal ? FontWeights.Normal : FontWeights.ExtraBold, LineHeight = 40, VerticalAlignment = VerticalAlignment.Center };
        AutomationProperties.SetHeadingLevel(title, AutomationHeadingLevel.Level1);
        var top = new Grid { Margin = new Thickness(32, 0, 32, -28), Children = { title } };
        if (Part<Button>(page, "CustomizeButton") is { } customize)
        {
            // Its line held the greeting as well, and is empty without them.
            if (head.Children.FirstOrDefault(child => Holder(child, customize) is not null) is { } line)
            {
                Free(line, customize);
                head.Children.Remove(line);
            }
            if ((customize.Content as StackPanel)?.Children.OfType<FontIcon>().FirstOrDefault() is { } sliders) sliders.Glyph = "\uE9E9";
            customize.Style = Look("RoundButton");
            customize.Width = double.NaN;
            Pill(customize, 32, 12, 16, 12, 14);
            customize.HorizontalAlignment = HorizontalAlignment.Right;
            customize.BorderThickness = new Thickness(1);
            Paint(customize, (Control.BackgroundProperty, "Background", "KyFill"), (Control.BorderBrushProperty, "BorderBrush", "KyEdge"), (Control.ForegroundProperty, "Foreground", "TextFillColorPrimaryBrush"));
            foreach (var text in (customize.Content as StackPanel)?.Children.OfType<TextBlock>() ?? []) text.FontWeight = FontWeights.SemiBold;
            Grid.SetColumn(customize, 0);
            top.Children.Add(customize);
        }
        head.Children.Insert(0, top);
    }

    /// <summary>The album at the head of Home: its cover across the page, going dark to the left where the words stand.</summary>
    public static UIElement Hero(TrackInfo track)
    {
        var album = track.Album.Length > 0 ? track.Album : track.Title;
        var cover = new Image { Stretch = Stretch.UniformToFill, VerticalAlignment = VerticalAlignment.Center };
        Art.SetSize(cover, 640);
        Art.SetKey(cover, Art.For(track));
        var shade = new Border { IsHitTestVisible = false };
        void Shade()
        {
            var ground = Theme.Brush("KyGround") is SolidColorBrush { Color: var solid } ? solid : Windows.UI.Color.FromArgb(255, 0, 0, 0);
            GradientStop At(double offset, byte alpha) => new() { Offset = offset, Color = Windows.UI.Color.FromArgb(alpha, ground.R, ground.G, ground.B) };
            shade.Background = new LinearGradientBrush
            {
                StartPoint = new Windows.Foundation.Point(0, 0), EndPoint = new Windows.Foundation.Point(1, 0),
                GradientStops = { At(0, 242), At(.5, 242), At(1, 51) },
            };
        }
        Shade();

        var heading = UiText.Skip(new TextBlock
        {
            Text = album, FontSize = 48, FontWeight = Looks.Now.HomeTitle > 0 ? FontWeights.Bold : FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, MaxLines = 2, TextTrimming = TextTrimming.CharacterEllipsis,
        });
        AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level2);
        var by = UiText.Skip(new TextBlock { Text = WireText.F("By { $artist }", track.Artist), FontSize = 18, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 16, 0, 0) });
        Ink(by, "KyStrong");

        var play = new QueueContext { Album = new QueueContext.Types.Id { Id_ = track.AlbumId } };
        var start = new Button { Width = 194, Height = 44, CornerRadius = new CornerRadius(22), Style = Look("RoundButton") };
        Paint(start, (Control.BackgroundProperty, "Background", "TextFillColorPrimaryBrush"), (Control.ForegroundProperty, "Foreground", "KyGround"));
        start.Content = new StackPanel
        {
            Orientation = Orientation.Horizontal, Spacing = 8,
            Children = { new FontIcon { Glyph = "\uE768", FontSize = 16 }, new TextBlock { Text = WireText.T("Start listening"), FontSize = 16, FontWeight = FontWeights.Bold } },
        };
        start.Click += (_, _) => Session.Daemon.Play(play);
        var heart = new ToggleButton { Content = new FontIcon() };
        Round(heart, 44, 18, "RoundSoftToggle");
        var more = new Button { Content = new FontIcon { Glyph = "\uE712" } };
        Round(more, 44, 18, "RoundSoftButton");
        void Liked()
        {
            var liked = Session.IsFavorite(track.Key);
            heart.IsChecked = liked;
            ((FontIcon)heart.Content).Glyph = liked ? "\uEB52" : "\uEB51";
            var label = WireText.T(liked ? "Remove from favorites" : "Add to favorites");
            AutomationProperties.SetName(heart, label);
            ToolTipService.SetToolTip(heart, label);
        }
        heart.Click += (_, _) => Session.SetFavorite(track.Key, heart.IsChecked == true);
        AutomationProperties.SetName(more, WireText.T("More options"));
        more.Click += (_, _) =>
        {
            var menu = new MenuFlyout();
            Actions.Add(menu, "Shuffle album", "\uE8B1", () => Session.Daemon.Play(play, shuffle: true));
            Actions.Add(menu, "Play next", "\uE893", () => Session.Daemon.ChangeQueue(play, QueueMode.PlayNext));
            Actions.Add(menu, "Add to queue", "\uE710", () => Session.Daemon.ChangeQueue(play, QueueMode.Append));
            Actions.Separate(menu);
            Actions.Add(menu, "Go to album", "\uE93C", () => Session.Navigate(typeof(DetailPage), new Detail.Album(track.AlbumId)));
            if (track.Credits.FirstOrDefault(credit => credit.HasKey) is { } credit)
                Actions.Add(menu, "Go to artist", "\uE77B", () => Session.Navigate(typeof(ArtistPage), new ArtistInfo { Key = credit.Key, Name = credit.Name }));
            Actions.Show(menu, more);
        };

        var words = new StackPanel
        {
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(48, 0, 48, 0),
            Children = { Featured(), heading, by, new StackPanel { Orientation = Orientation.Horizontal, Spacing = 16, Margin = new Thickness(0, 33, 0, 0), Children = { start, heart, more } } },
        };
        var card = new Border
        {
            Height = HomeSections.HeroHeight, Margin = new Thickness(32, 0, 32, 0), CornerRadius = new CornerRadius(12), Child = new Grid { Children = { cover, shade, words } },
        };
        card.Loaded += (_, _) =>
        {
            Theme.Changed += Shade;
            Session.FavoritesChanged += Liked;
            Shade();
            Liked();
        };
        card.Unloaded += (_, _) =>
        {
            Theme.Changed -= Shade;
            Session.FavoritesChanged -= Liked;
        };
        card.SizeChanged += (_, args) => heading.FontSize = args.NewSize.Width < 700 ? 34 : 48;
        return card;
    }

    /// <summary>The old app's word over the album, nothing in the looks without one.</summary>
    private static StackPanel Featured()
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 0, 0, 16), Visibility = Looks.Now.Nav == LookNav.List ? Visibility.Visible : Visibility.Collapsed };
        var star = new FontIcon { Glyph = "\uE735", FontSize = 9 };
        var word = new TextBlock { Text = WireText.T("Featured Album"), FontSize = 10, FontWeight = FontWeights.Bold, VerticalAlignment = VerticalAlignment.Center };
        Paint(star, (IconElement.ForegroundProperty, "Foreground", "AccentTextFillColorSecondaryBrush"));
        Ink(word, "AccentTextFillColorSecondaryBrush");
        line.Children.Add(star);
        line.Children.Add(word);
        return line;
    }

    /// <summary>One draw of albums for as long as the app runs, so the row does not change with every visit.</summary>
    private static readonly int Draw = Environment.TickCount;

    /// <summary>The GPUI app's "Listen now": eight albums of the library as small cards, after "Jump back in".</summary>
    public static async Task ListenNow(List<object> items, CancellationToken token)
    {
        if (!KyLook.On || items.Count == 0) return;
        try
        {
            var found = await Session.Daemon.Api.GetAlbumsAsync(new AlbumsRequest { Query = new AlbumQuery(), Page = new V1.Page { Limit = 200 } }, cancellationToken: token);
            var dice = new Random(Draw);
            var tiles = found.Albums.Where(album => album.Title.Length > 0 && album.Artist.Length > 0).OrderBy(_ => dice.Next()).Take(8).Select(Tiles.Album).ToList();
            if (tiles.Count < 2) return;
            var after = items.FindIndex(item => item is ShelfModel { Title: "Jump back in" });
            items.Insert(after >= 0 ? after + 1 : Math.Min(1, items.Count), new HomeElementItem(() => Small("Listen now", tiles)));
        }
        catch (RpcException) when (!token.IsCancellationRequested)
        {
        }
    }

    /// <summary>A heading over small cards in one to three columns.</summary>
    private static UIElement Small(string title, IReadOnlyList<Tile> tiles)
    {
        var heading = new TextBlock { Text = WireText.T(title), Style = Look("SectionTitle"), LineHeight = 32, Margin = new Thickness(0, 4, 0, 0) };
        var grid = new Grid { ColumnSpacing = 16, RowSpacing = 16, Margin = new Thickness(0, 26, 0, 0) };
        var cards = tiles.Select(SmallCard).ToList();
        foreach (var card in cards) grid.Children.Add(card);
        var columns = 0;
        grid.SizeChanged += (_, args) => Lay(args.NewSize.Width);
        Lay(1336);
        var whole = new StackPanel { Margin = new Thickness(32, 0, 32, 0), Children = { heading, grid } };
        if (Looks.Now.Eyebrows) whole.Children.Insert(0, Eyebrow("Music"));
        return whole;

        void Lay(double width)
        {
            var fit = Math.Clamp((int)((width + 16) / (Looks.Now.BigCards ? 366 : 316)), 1, 3);
            if (fit == columns) return;
            columns = fit;
            grid.ColumnDefinitions.Clear();
            grid.RowDefinitions.Clear();
            for (var column = 0; column < fit; column++) grid.ColumnDefinitions.Add(new ColumnDefinition());
            for (var row = 0; row * fit < cards.Count; row++) grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(Looks.Now.BigCards ? 82 : 70) });
            for (var at = 0; at < cards.Count; at++)
            {
                Grid.SetColumn(cards[at], at % fit);
                Grid.SetRow(cards[at], at / fit);
            }
        }
    }

    private static FrameworkElement SmallCard(Tile tile)
    {
        var cover = new Image { Stretch = Stretch.UniformToFill };
        Art.SetSize(cover, 96);
        Art.SetKey(cover, tile.ArtKey);
        var frame = new Border { Width = 48, Height = 48, CornerRadius = new CornerRadius(6), Child = new Grid { Children = { new FontIcon { Glyph = tile.Glyph, FontSize = 18 }, cover } } };
        Paint(frame, (Border.BackgroundProperty, "Background", "KyFill"));
        var name = UiText.Skip(new TextBlock { Text = tile.Title, FontSize = 16, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis });
        var by = UiText.Skip(new TextBlock { Text = tile.Subtitle, FontSize = 14, TextTrimming = TextTrimming.CharacterEllipsis });
        Ink(by, "TextFillColorSecondaryBrush");
        var words = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 2, Children = { name, by } };
        var inside = new Grid { ColumnSpacing = 12, Padding = new Thickness(12, 0, 60, 0) };
        inside.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        inside.ColumnDefinitions.Add(new ColumnDefinition());
        Grid.SetColumn(words, 1);
        inside.Children.Add(frame);
        inside.Children.Add(words);
        if (Looks.Now.BigCards)
        {
            (frame.Width, frame.Height, frame.CornerRadius) = (80, 80, new CornerRadius(11, 0, 0, 11));
            Art.SetSize(cover, 160);
            inside.Padding = new Thickness(0, 0, 60, 0);
            inside.ColumnSpacing = 16;
            by.FontSize = 12;
        }
        var open = new Button
        {
            Style = Look("RoundButton"), Width = double.NaN, Height = double.NaN, CornerRadius = new CornerRadius(12), BorderThickness = new Thickness(1), Content = inside,
            HorizontalAlignment = HorizontalAlignment.Stretch, VerticalAlignment = VerticalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch, VerticalContentAlignment = VerticalAlignment.Center,
        };
        Paint(open, (Control.BackgroundProperty, "Background", "KyFill"), (Control.BorderBrushProperty, "BorderBrush", "KyHairline"));
        AutomationProperties.SetName(open, tile.Title);
        open.Click += (_, _) => tile.Open?.Invoke();
        var more = new Button { Content = new FontIcon { Glyph = "\uE712" }, IsTabStop = false };
        Round(more, 32, 14, "RoundSoftButton");
        more.HorizontalAlignment = HorizontalAlignment.Right;
        more.Margin = new Thickness(0, 0, 13, 0);
        AutomationProperties.SetName(more, WireText.T("More options"));
        void Menu(FrameworkElement anchor, Windows.Foundation.Point? at)
        {
            if (tile.Menu is not { } build) return;
            var menu = new MenuFlyout();
            build(menu);
            Actions.Show(menu, anchor, at);
        }
        more.Click += (_, _) => Menu(more, null);
        var card = new Grid { Children = { open, more } };
        card.ContextRequested += (_, args) =>
        {
            Menu(card, args.TryGetPosition(card, out var point) ? point : null);
            args.Handled = true;
        };
        return card;
    }

    // ---- An album, a playlist, an artist ----

    /// <summary>The name at the size that fits its room in two lines, from 72 down.</summary>
    private static void Fit(TextBlock title, double room, double most)
    {
        if (room <= 0) return;
        var probe = new TextBlock { Text = title.Text, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap };
        foreach (var size in new[] { 72.0, 60, 48, 40, 34, 28 })
        {
            if (size > most) continue;
            title.FontSize = size;
            title.LineHeight = Math.Round(size * 1.1);
            probe.FontSize = size;
            probe.LineHeight = title.LineHeight;
            probe.Measure(new Windows.Foundation.Size(room, double.PositiveInfinity));
            // Two lines, whatever the font adds to them.
            if (probe.DesiredSize.Height <= size * 1.4 * 2) return;
        }
    }

    /// <summary>"2 songs · 6 min" with the GPUI app's wide dots.</summary>
    private static void Dots(TextBlock? meta)
    {
        if (meta is null) return;
        Letter(meta, Looks.Now.Pills ? 14 : 16, line: 26);
        void Widen()
        {
            if (meta.Text.Contains(" · ", StringComparison.Ordinal)) meta.Text = meta.Text.Replace(" · ", "\u2003\u2002•\u2003\u2002");
        }
        meta.RegisterPropertyChangedCallback(TextBlock.TextProperty, (_, _) => Widen());
        Widen();
    }

    /// <summary>The big round buttons at the right of an album's or an artist's head.</summary>
    private static void Big(Button? button, string label, double side, double glyph, string? code, bool accent = false, bool ring = false)
    {
        if (button is null) return;
        if (Looks.Now.Pills)
        {
            Small(button, label, code, accent);
            return;
        }
        var icon = button.Content as FontIcon ?? (button.Content as StackPanel)?.Children.OfType<FontIcon>().FirstOrDefault();
        button.Content = new FontIcon { Glyph = code ?? icon?.Glyph ?? "" };
        Round(button, side, glyph, "RoundButton");
        button.VerticalAlignment = VerticalAlignment.Center;
        if (accent)
        {
            Paint(button, (Control.BackgroundProperty, "Background", "AccentFillColorDefaultBrush"), (Control.ForegroundProperty, "Foreground", "TextOnAccentFillColorPrimaryBrush"));
        }
        else if (ring)
        {
            button.BorderThickness = new Thickness(1);
            Paint(button, (Control.BackgroundProperty, "Background", "KyClear"), (Control.BorderBrushProperty, "BorderBrush", "KyEdge"),
                (Control.ForegroundProperty, "Foreground", "TextFillColorSecondaryBrush"));
        }
        else Quiet(button);
        AutomationProperties.SetName(button, WireText.T(label));
        ToolTipService.SetToolTip(button, WireText.T(label));
    }

    /// <summary>The same in the slim old look: words on pills for the two ways to play, small rings for the rest.</summary>
    private static void Small(Button button, string label, string? code, bool accent)
    {
        var icon = button.Content as FontIcon ?? (button.Content as StackPanel)?.Children.OfType<FontIcon>().FirstOrDefault();
        var glyph = new FontIcon { Glyph = code ?? icon?.Glyph ?? "" };
        var words = label is "Play" or "Shuffle";
        Round(button, 36, 14, "RoundButton");
        button.VerticalAlignment = VerticalAlignment.Center;
        if (words)
        {
            glyph.FontSize = 11;
            button.Content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { glyph, new TextBlock { Text = WireText.T(label), FontSize = 13, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center } } };
            button.Width = double.NaN;
            button.Padding = new Thickness(18, 0, 18, 0);
            Paint(button, (Control.BackgroundProperty, "Background", accent ? "AccentFillColorDefaultBrush" : "KyChosen"), (Control.ForegroundProperty, "Foreground", accent ? "TextOnAccentFillColorPrimaryBrush" : "AccentTextFillColorPrimaryBrush"));
        }
        else
        {
            button.Content = glyph;
            glyph.FontSize = 13;
            button.BorderThickness = new Thickness(1);
            Paint(button, (Control.BackgroundProperty, "Background", "KyClear"), (Control.BorderBrushProperty, "BorderBrush", "KyEdge"), (Control.ForegroundProperty, "Foreground", "TextFillColorSecondaryBrush"));
        }
        AutomationProperties.SetName(button, WireText.T(label));
        ToolTipService.SetToolTip(button, WireText.T(label));
    }

    /// <summary>A record of its own ground around an album's or an artist's head.</summary>
    private static Thickness Raise(Grid head, double foot)
    {
        if (!Looks.Now.Tonal) return new Thickness(32, 32, 32, foot);
        head.Margin = new Thickness(24, 24, 24, foot > 0 ? 24 : 0);
        head.CornerRadius = new CornerRadius(28);
        Paint(head, (Panel.BackgroundProperty, "Background", "KyFill"));
        return new Thickness(24);
    }

    /// <summary>The commands beside the words, or under them when the page is narrow.</summary>
    private static void Seat(Grid head, StackPanel facts, StackPanel commands, bool narrow)
    {
        Panel home = narrow ? facts : head;
        if (home.Children.IndexOf(commands) < 0)
        {
            facts.Children.Remove(commands);
            head.Children.Remove(commands);
            home.Children.Add(commands);
        }
        Grid.SetColumn(commands, narrow ? 0 : 2);
        commands.VerticalAlignment = VerticalAlignment.Bottom;
        commands.HorizontalAlignment = narrow ? HorizontalAlignment.Left : HorizontalAlignment.Right;
    }

    private static void Detailed(DetailPage page, Hand hand)
    {
        if (Part<ListView>(page, "List") is not { } list || Part<Grid>(page, "Hero") is not { } hero || Part<Grid>(page, "HeroContent") is not { } head
            || Part<Border>(page, "CoverFrame") is not { } cover || Part<StackPanel>(page, "Facts") is not { } facts || Part<TextBlock>(page, "TitleText") is not { } title
            || Part<StackPanel>(page, "Commands") is not { } commands || Holder(facts, commands) is not { } row || Part<AutoSuggestBox>(page, "FilterBox") is not { } filter
            || Part<TrackHeader>(page, "Header") is not { } header || Holder(list, hero) is not StackPanel stack) return;
        static bool Album() => Session.Window.KyParameter is Detail.Album;

        // The window has the cover behind it already.
        if (Part<Grid>(page, "Wash") is { } wash) hero.Children.Remove(wash);
        hero.MinHeight = 0;
        head.ColumnSpacing = 32;
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        cover.BorderThickness = new Thickness(0);
        if (Part<TextBlock>(page, "KindText") is { } kind) facts.Children.Remove(kind);
        if (Part<HyperlinkButton>(page, "ArtistLink") is { } artist)
        {
            facts.Children.Remove(artist);
            facts.Children.Insert(0, artist);
            artist.MinHeight = 0;
            artist.Margin = new Thickness(0, 0, 0, -8);
            Paint(artist, (Control.ForegroundProperty, "Foreground", "TextFillColorSecondaryBrush"));
            Letter(Part<TextBlock>(page, "ArtistText"), 14, line: 22.6);
        }
        facts.Spacing = 16;
        facts.Margin = new Thickness(0, 0, 0, -5);
        title.FontWeight = Looks.Now.TitleWeight;
        Dots(Part<TextBlock>(page, "MetaText"));

        row.Children.Remove(commands);
        commands.Spacing = 16;
        Big(Part<Button>(page, "PlayButton"), "Play", 56, 24, "\uE768", accent: true);
        Big(Part<Button>(page, "ShuffleButton"), "Shuffle", 56, 20, null);
        Big(Part<Button>(page, "QueueButton"), "Add to queue", 48, 18, null, ring: true);
        Big(Part<Button>(page, "MoreButton"), "More options", 48, 18, null, ring: true);

        Free(row, filter);
        var search = Field(filter);
        facts.Children.Remove(row);
        search.HorizontalAlignment = HorizontalAlignment.Left;
        search.Width = 416;
        search.Margin = new Thickness(32, 0, 32, 16);
        search.Visibility = filter.Visibility;
        stack.Children.Insert(1, search);
        header.Margin = new Thickness(0, 0, 0, 8);
        void Shape()
        {
            // An album says who and what above; its songs need no names over their columns.
            var album = Album();
            if (album && header.Visibility == Visibility.Visible) header.Visibility = Visibility.Collapsed;
            search.Visibility = filter.Visibility;
            cover.CornerRadius = new CornerRadius(album ? 18 : 12);
        }
        header.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Do("detail", Shape));
        filter.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Do("detail", Shape));
        if (Part<StackPanel>(page, "Footer") is { } footer) footer.Spacing = 48;
        if (Part<StackPanel>(page, "Shelves") is { } shelves) shelves.Spacing = 48;

        var width = 0.0;
        void Name() => Do("detail title", () => Fit(title, facts.ActualWidth, Math.Min(Looks.Now.Hero, width < 640 ? 34 : width < 900 ? 48 : 72)));
        title.RegisterPropertyChangedCallback(TextBlock.TextProperty, (_, _) => Name());
        facts.SizeChanged += (_, args) =>
        {
            if (Math.Abs(args.NewSize.Width - args.PreviousSize.Width) > 1) Name();
        };
        // After the app's own answer to the width, which sets its cover, padding and title.
        hand.Spread += now =>
        {
            width = now;
            var side = Math.Min(Looks.Now.DetailCover, now < 640 ? 140 : now < 900 ? 184 : 256);
            cover.Width = cover.Height = side;
            head.Padding = Raise(head, Album() ? 48 : 32);
            filter.HorizontalAlignment = HorizontalAlignment.Stretch;
            Seat(head, facts, commands, Looks.Now.Pills || now < 1000);
            list.Padding = new Thickness(Beside(now), 0, Beside(now), 0);
            Shape();
            Name();
        };
    }

    private static void Artist(ArtistPage page, Hand hand)
    {
        if (Part<ListView>(page, "List") is not { } list || Part<Grid>(page, "Hero") is not { } head || Holder(list, head) is not StackPanel stack
            || Part<Border>(page, "Portrait") is not { } portrait || Part<TextBlock>(page, "NameText") is not { } name || Holder(head, name) is not StackPanel facts
            || Part<Button>(page, "PlayButton") is not { } play || Holder(facts, play) is not StackPanel commands
            || Part<TrackHeader>(page, "Header") is not { } header || Holder(stack, header) is not StackPanel songs
            || Part<ContentPresenter>(page, "State") is not { } state || Part<StackPanel>(page, "Shelves") is not { } shelves) return;
        head.ColumnSpacing = 32;
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        portrait.BorderThickness = new Thickness(0);
        if (Part<TextBlock>(page, "KindText") is { } kind) facts.Children.Remove(kind);
        facts.VerticalAlignment = VerticalAlignment.Bottom;
        facts.Spacing = 16;
        facts.Margin = new Thickness(0, 0, 0, -5);
        name.FontWeight = Looks.Now.TitleWeight;
        Dots(Part<TextBlock>(page, "MetaText"));

        commands.Margin = new Thickness(0);
        commands.Spacing = 16;
        Big(Part<Button>(page, "RadioButton"), "Artist radio", 48, 18, null, ring: true);
        Big(Part<Button>(page, "MoreButton"), "More options", 48, 18, null, ring: true);
        Big(Part<Button>(page, "ShuffleButton"), "Shuffle", 56, 20, null);
        Big(play, "Play", 56, 24, "\uE768", accent: true);
        commands.Children.Remove(play);
        commands.Children.Add(play);

        // Songs, or everything else there is about them.
        var rest = new StackPanel { Spacing = 48, Visibility = Visibility.Collapsed };
        foreach (var part in new[] { Part<FrameworkElement>(page, "AboutCard"), Part<FrameworkElement>(page, "PluginBlocks"), shelves })
        {
            if (part is null) continue;
            stack.Children.Remove(part);
            part.Margin = ReferenceEquals(part, shelves) ? new Thickness(0) : new Thickness(32, 0, 32, 0);
            rest.Children.Add(part);
        }
        shelves.Spacing = 48;
        if (Part<TextBlock>(page, "SongsTitle") is { } heading) songs.Children.Remove(heading);
        Button? tracks = null, albums = null;
        tracks = Segment(null, "Tracks", 14, () => Do("artist", () => Show(false)));
        albums = Segment(null, "Albums", 14, () => Do("artist", () => Show(true)));
        void Show(bool other)
        {
            Choose(tracks!, !other);
            Choose(albums!, other);
            rest.Visibility = other ? Visibility.Visible : Visibility.Collapsed;
            songs.Visibility = other ? Visibility.Collapsed : Visibility.Visible;
            if (list.ItemsPanelRoot is { } rows) rows.Visibility = songs.Visibility;
            if (list.Footer is FrameworkElement end) end.Opacity = other ? 0 : 1;
        }
        var box = Segments(19, tracks, albums);
        box.Margin = new Thickness(32, 48, 32, 16);
        stack.Children.Insert(stack.Children.IndexOf(songs), box);
        stack.Children.Insert(stack.Children.IndexOf(songs), rest);
        stack.Spacing = 0;
        // Loaded: with songs they show first, without any the rest does.
        state.RegisterPropertyChangedCallback(ContentPresenter.ContentProperty, (_, _) => Do("artist", () =>
        {
            box.Visibility = state.Content is null ? Visibility.Visible : Visibility.Collapsed;
            if (state.Content is null) Show(list.Items.Count == 0 && shelves.Children.Count > 0);
        }));
        Show(false);

        var width = 0.0;
        void Name() => Do("artist name", () => Fit(name, facts.ActualWidth, Math.Min(Looks.Now.Hero, width < 640 ? 34 : width < 900 ? 48 : 72)));
        name.RegisterPropertyChangedCallback(TextBlock.TextProperty, (_, _) => Name());
        facts.SizeChanged += (_, args) =>
        {
            if (Math.Abs(args.NewSize.Width - args.PreviousSize.Width) > 1) Name();
        };
        hand.Spread += now =>
        {
            width = now;
            var side = Math.Min(Looks.Now.DetailCover, now < 640 ? 140 : now < 900 ? 184 : 256);
            portrait.Width = portrait.Height = side;
            portrait.CornerRadius = new CornerRadius(side / 2.0);
            head.Padding = Raise(head, 0);
            Seat(head, facts, commands, Looks.Now.Pills || now < 1000);
            list.Padding = new Thickness(Beside(now), 0, Beside(now), 32);
            Name();
        };
    }

    private static void Discover(DiscoverPage page, Hand hand)
    {
        if (page.Content is not ScrollViewer { Content: StackPanel stack } || stack.Children.FirstOrDefault() is not Grid head) return;
        head.Margin = new Thickness(32, 0, 32, 0);
        stack.Spacing = 48;
        if (stack.Children.OfType<StackPanel>().FirstOrDefault() is { } shelves) shelves.Spacing = 48;
        if (head.Children.OfType<Button>().FirstOrDefault() is { } refresh)
        {
            refresh.Content = new StackPanel { Orientation = Orientation.Horizontal, Children = { new FontIcon { Glyph = "\uE72C" }, new TextBlock { Text = WireText.T("Refresh") } } };
            Pill(refresh, 24, 14, 12, 13, 8);
        }
        Genres(page, stack);
        hand.Spread += width => stack.Padding = new Thickness(Beside(width), 32, Beside(width), 32);
    }
}
