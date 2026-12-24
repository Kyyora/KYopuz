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

namespace Kopuz.KY;

/// <summary>What is neither a page of music nor the frame: the queue beside the page, the radio, the genres.</summary>
internal static partial class Graft
{
    // ---- Up next ----

    public static void Side(SidePanel panel) => Do("side panel", () =>
    {
        if (panel.Content is not Grid root || Part<Grid>(panel, "Header") is not { } head || Part<SelectorBar>(panel, "Tabs") is not { } tabs
            || Part<Button>(panel, "QueueMenu") is not { } menu || Part<Button>(panel, "CloseButton") is not { } close || Part<Grid>(panel, "QueueView") is not { } queue
            || Part<Grid>(panel, "Summary") is not { } summary || Part<TextBlock>(panel, "SummaryText") is not { } facts || Part<HyperlinkButton>(panel, "JumpButton") is not { } jump
            || Part<MenuFlyout>(panel, "QueueMenuFlyout") is not { } more || Part<ListView>(panel, "QueueList") is not { } list) return;
        root.RowSpacing = 0;
        root.Padding = new Thickness(0);
        Words(panel);

        head.Children.Remove(tabs);
        head.Children.Remove(menu);
        var next = Segment(null, "Up Next", 6, () => Session.Window.SetPane(SidePane.Queue));
        var lyrics = Segment(null, "Lyrics", 6, () => Session.Window.SetPane(SidePane.Lyrics));
        var box = Segments(8, next, lyrics);
        box.VerticalAlignment = VerticalAlignment.Center;
        head.Children.Add(box);
        head.Padding = new Thickness(16, 0, 16, 0);
        Paint(head, (Grid.BorderBrushProperty, "BorderBrush", "KyEdge"));
        Round(close, 36, 14, "RoundButton");
        Quiet(close);
        void Headed()
        {
            // The full player shows the queue without this head; the app says so by hiding its closing button.
            var on = close.Visibility == Visibility.Visible;
            head.Height = on ? 62 : 0;
            head.BorderThickness = new Thickness(0, 0, 0, on ? 1 : 0);
            box.Visibility = on ? Visibility.Visible : Visibility.Collapsed;
        }
        close.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Headed());
        Headed();
        void Chosen()
        {
            Choose(next, queue.Visibility == Visibility.Visible);
            Choose(lyrics, queue.Visibility != Visibility.Visible);
        }
        queue.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Chosen());
        Chosen();

        // Where the queue stands, and what can be done with it, in two lines.
        summary.Children.Remove(jump);
        summary.ColumnDefinitions.Clear();
        summary.RowDefinitions.Add(new RowDefinition { Height = new GridLength(16) });
        summary.RowDefinitions.Add(new RowDefinition { Height = new GridLength(24) });
        summary.Padding = new Thickness(8, 7, 8, 0);
        summary.RowSpacing = 3;
        void Plain()
        {
            var text = facts.Text.Replace(" / ", "/", StringComparison.Ordinal).Replace(" · ", " • ", StringComparison.Ordinal);
            if (text != facts.Text) facts.Text = text;
            Headings();
        }
        var links = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
        var commands = more.Items.OfType<MenuFlyoutItem>().ToList();
        foreach (var (label, glyph, at) in new[] { ("Shuffle", "\uE8B1", 0), ("Save", "\uE8F4", 1), ("Clear", "\uF140", 2) })
        {
            if (at >= commands.Count) break;
            var command = commands[at];
            var link = Link(glyph, label, () => new MenuFlyoutItemAutomationPeer(command).Invoke());
            command.RegisterPropertyChangedCallback(Control.IsEnabledProperty, (_, _) => link.IsEnabled = command.IsEnabled);
            links.Children.Add(link);
        }
        var find = new MenuFlyoutItem { Text = WireText.T("Jump to current song"), Icon = new FontIcon { Glyph = "\uE995" } };
        find.Click += (_, _) =>
        {
            if (list.Items.OfType<TrackItem>().FirstOrDefault(item => item.Playing) is { } playing) list.ScrollIntoView(playing, ScrollIntoViewAlignment.Leading);
        };
        more.Items.Insert(0, find);
        Round(menu, 24, 14, "RoundButton");
        Quiet(menu);
        menu.HorizontalAlignment = HorizontalAlignment.Right;
        Grid.SetColumn(menu, 0);
        Grid.SetRow(menu, 1);
        Grid.SetRow(links, 1);
        summary.Children.Add(links);
        summary.Children.Add(menu);

        list.Padding = new Thickness(0, 5, 0, 16);
        // A headed row is twice as tall as its song, so the row draws its own wash under a pointer.
        foreach (var state in new[] { "PointerOver", "Pressed", "Selected", "SelectedPointerOver", "SelectedPressed" }) list.Resources[$"ListViewItemBackground{state}"] = Clear;
        void Headings()
        {
            if (list.ItemsPanelRoot is not { } rows) return;
            foreach (var row in rows.Children.OfType<ListViewItem>()) Heading(row);
        }
        list.ContainerContentChanging += (_, args) =>
        {
            if (!args.InRecycleQueue && args.ItemContainer is ListViewItem row) Do("queue row", () => Heading(row, args.Item as TrackItem));
        };
        facts.RegisterPropertyChangedCallback(TextBlock.TextProperty, (_, _) => Do("queue", Plain));
        Plain();
    });

    /// <summary>"Now playing" over the song that plays and "Next up" over the one after it, in room the row leaves above itself.</summary>
    private static void Heading(ListViewItem row, TrackItem? item = null)
    {
        item ??= row.Content as TrackItem;
        if (item is null || row.ContentTemplateRoot is not TrackRow view || Part<Grid>(view, "Root") is not { } root) return;
        var items = item.Owner.Items;
        var at = item.Playing ? 0 : items.IndexOf(item);
        var next = !item.Playing && at > 0 && items[at - 1].Playing;
        var headed = item.Playing || next;
        var height = headed ? 120d : 60d;
        if (root.Height != height)
        {
            root.Height = height;
            root.Padding = new Thickness(root.Padding.Left, headed ? 60 : 0, root.Padding.Right, 0);
        }
        var heading = root.Children.OfType<TextBlock>().FirstOrDefault(text => text.Tag as string == "ky-heading");
        if (heading is null)
        {
            if (!headed) return;
            heading = new TextBlock
            {
                Tag = "ky-heading", FontSize = 11, LineHeight = 16, VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Left,
                Margin = new Thickness(0, -24, 0, 0), IsHitTestVisible = false,
            };
            Grid.SetColumnSpan(heading, 6);
            Ink(heading, "KyCaption");
            root.Children.Add(heading);
        }
        heading.Visibility = headed ? Visibility.Visible : Visibility.Collapsed;
        if (!headed) return;
        var queue = Session.Daemon.State?.Queue;
        var left = queue is { HasIndex: true } && queue.Length > queue.Index ? queue.Length - queue.Index - 1 : 0;
        heading.Text = item.Playing ? WireText.T("Now playing") : left > 0 ? $"{WireText.T("Next up")}   {left}" : WireText.T("Next up");
    }

    /// <summary>A small command as words: glyph and label, no box.</summary>
    private static Button Link(string glyph, string label, Action click)
    {
        var button = new Button
        {
            Style = Look("RoundButton"), Width = double.NaN, Height = 20, Padding = new Thickness(4, 0, 4, 0), CornerRadius = new CornerRadius(6), VerticalAlignment = VerticalAlignment.Center,
            Content = new StackPanel
            {
                Orientation = Orientation.Horizontal, Spacing = 4,
                Children = { new FontIcon { Glyph = glyph, FontSize = 12 }, new TextBlock { Text = WireText.T(label), FontSize = 12, LineHeight = 16, VerticalAlignment = VerticalAlignment.Center } },
            },
        };
        Quiet(button);
        AutomationProperties.SetName(button, WireText.T(label));
        button.Click += (_, _) => Do("link", click);
        return button;
    }

    // ---- Radio ----

    /// <summary>The stations as wide rows under a title with its own line of words, as the GPUI app lists them.</summary>
    private static void Radio(RadioPage page, Hand hand)
    {
        if (page.Content is not Grid root || root.Children.Count < 3 || root.Children[0] is not Grid top || root.Children[1] is not Grid bar
            || root.Children.OfType<GridView>().FirstOrDefault() is not { } cards || top.Children.OfType<StackPanel>().FirstOrDefault() is not { } names
            || top.Children.OfType<AutoSuggestBox>().FirstOrDefault() is not { } filter) return;
        var texts = names.Children.OfType<TextBlock>().ToList();
        if (texts.Count < 2) return;
        bar.Visibility = Visibility.Collapsed;
        names.Children.Clear();
        names.Spacing = 0;
        var picture = new FontIcon { Glyph = "\uEC05", FontSize = 24, Margin = new Thickness(0, 0, 0, 4) };
        Paint(picture, (IconElement.ForegroundProperty, "Foreground", "AccentTextFillColorSecondaryBrush"));
        texts[0].Height = Looks.Now.TitleBox;
        var about = new TextBlock { Text = WireText.T("Tune in to live internet radio streams"), FontSize = 14, LineHeight = 22 };
        Ink(about, "TextFillColorSecondaryBrush");
        names.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, Children = { picture, texts[0] } });
        names.Children.Add(about);
        top.Children.Remove(filter);
        var field = Field(filter);
        field.VerticalAlignment = VerticalAlignment.Center;
        Grid.SetColumn(field, 1);
        top.Children.Add(field);

        var heading = new TextBlock { FontSize = 14, FontWeight = FontWeights.SemiBold, LineHeight = 20, Margin = new Thickness(0, 0, 0, 14) };
        void Named() => heading.Text = filter.Text.Trim().Length > 0 ? texts[1].Text : WireText.T("Selected");
        texts[1].RegisterPropertyChangedCallback(TextBlock.TextProperty, (_, _) => Named());
        Named();
        cards.Header = heading;
        page.Loaded += (_, _) => Do("radio", () =>
        {
            var resources = Application.Current.Resources;
            cards.ItemsPanel = (ItemsPanelTemplate)resources["TileStackPanel"];
            cards.ItemTemplate = (DataTemplate)resources["TileRowTemplate"];
            cards.ItemContainerStyle = Variant("TileRowItem", ("Margin", "0,0,0,12"), ("Padding", "0"), ("MinHeight", "78"), ("CornerRadius", "12"));
        });
        var padding = cards.Padding;
        cards.RegisterPropertyChangedCallback(Control.PaddingProperty, (_, _) =>
        {
            if (cards.Padding != padding) cards.DispatcherQueue.TryEnqueue(() => cards.Padding = padding);
        });
        hand.Spread += width =>
        {
            var side = 32 + Beside(width);
            top.Padding = new Thickness(side, 32, side, 0);
            padding = new Thickness(side, 50, side, 32);
            cards.Padding = padding;
            field.Width = width < 700 ? 180 : 280;
        };
    }

    private static readonly Dictionary<string, Style> Variants = new();

    /// <summary>One of the app's styles with a few plain values over it.</summary>
    private static Style? Variant(string key, params (string Property, string Value)[] setters)
    {
        if (Variants.TryGetValue(key, out var made)) return made;
        if (Look(key) is not { } under) return null;
        var lines = string.Concat(setters.Select(setter => $"<Setter Property=\"{setter.Property}\" Value=\"{setter.Value}\" />"));
        made = (Style)Microsoft.UI.Xaml.Markup.XamlReader.Load(
            $"<Style xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" TargetType=\"{under.TargetType.Name}\">{lines}</Style>");
        made.BasedOn = under;
        return Variants[key] = made;
    }

    /// <summary>A page's tile as a row; a radio station's says what it plays and offers its streams.</summary>
    public static void Line(TileRowView view)
    {
        if (!KyLook.On) return;
        var own = view.Children.ToList();
        Grid? station = null;
        view.DataContextChanged += (_, args) => Do("line", () =>
        {
            if (args.NewValue is not Tile { Value: RadioStationInfo info } tile) return;
            if (station is not null) view.Children.Remove(station);
            else
            {
                foreach (var piece in own) view.Children.Remove(piece);
                view.Padding = new Thickness(0);
                view.Height = 78;
                view.CornerRadius = new CornerRadius(12);
                view.BorderThickness = new Thickness(1);
                Paint(view, (Panel.BackgroundProperty, "Background", "KyFill"), (Grid.BorderBrushProperty, "BorderBrush", "KyHairline"));
            }
            station = Station(tile, info);
            Grid.SetColumnSpan(station, 3);
            view.Children.Add(station);
        });
    }

    private static Grid Station(Tile tile, RadioStationInfo info)
    {
        var cover = new Image { Stretch = Stretch.UniformToFill };
        Art.SetSize(cover, 96);
        Art.SetKey(cover, tile.ArtKey);
        var glyph = new FontIcon { Glyph = tile.Glyph, FontSize = 14 };
        Paint(glyph, (IconElement.ForegroundProperty, "Foreground", "KyFaint"));
        var frame = new Border { Width = 44, Height = 44, CornerRadius = new CornerRadius(6), Child = new Grid { Children = { glyph, cover } } };
        Paint(frame, (Border.BackgroundProperty, "Background", "KyFill"));
        var name = UiText.Skip(new TextBlock { Text = tile.Title, FontSize = 16, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center });
        var about = UiText.Skip(new TextBlock { Text = info.Description.Length > 0 ? tile.Subtitle : "", FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center });
        Ink(about, "TextFillColorSecondaryBrush");
        var tags = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
        foreach (var tag in info.Tags.Take(2)) tags.Children.Add(Chip(tag, null));
        var ways = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
        if (info.Streams.Count > 1)
        {
            foreach (var stream in info.Streams.Take(2))
                ways.Children.Add(Chip(WireText.Render(new Text { Kind = TextKind.Key, Value = stream.Name }, stream.Name), () =>
                    Session.Daemon.Play(new QueueContext { Radio = new QueueContext.Types.Radio { StationId = info.Id, StreamId = stream.Id } })));
        }
        else
        {
            var play = new Button { Content = new FontIcon { Glyph = "\uE768" } };
            Round(play, 32, 16, "RoundButton");
            AutomationProperties.SetName(play, WireText.T("Play"));
            play.Click += (_, _) => tile.Play?.Invoke();
            ways.Children.Add(play);
        }
        var more = new Button { Content = new FontIcon { Glyph = "\uE712" }, HorizontalAlignment = HorizontalAlignment.Center };
        Round(more, 32, 14, "RoundButton");
        Quiet(more);
        AutomationProperties.SetName(more, WireText.T("More options"));
        more.Click += (_, _) =>
        {
            if (tile.Menu is not { } build) return;
            var menu = new MenuFlyout();
            build(menu);
            Actions.Show(menu, more);
        };
        var line = new Grid { Padding = new Thickness(16, 0, 9, 0), ColumnSpacing = 16 };
        foreach (var width in new[] { new GridLength(44), new GridLength(1.5, GridUnitType.Star), new GridLength(1, GridUnitType.Star), GridLength.Auto, GridLength.Auto, new GridLength(48) })
            line.ColumnDefinitions.Add(new ColumnDefinition { Width = width });
        var at = 0;
        foreach (var piece in new FrameworkElement[] { frame, name, about, tags, ways, more })
        {
            Grid.SetColumn(piece, at++);
            line.Children.Add(piece);
        }
        void Room(double wide)
        {
            // The words go first when there is little room, then the tags.
            about.Visibility = wide < 760 ? Visibility.Collapsed : Visibility.Visible;
            line.ColumnDefinitions[2].Width = wide < 760 ? new GridLength(0) : new GridLength(1, GridUnitType.Star);
            tags.Visibility = wide < 560 ? Visibility.Collapsed : Visibility.Visible;
            line.ColumnDefinitions[3].MinWidth = wide < 560 ? 0 : 155;
            line.ColumnDefinitions[4].MinWidth = wide < 1000 ? 0 : 216;
        }
        Room(1336);
        line.SizeChanged += (_, args) => Room(args.NewSize.Width);
        return line;
    }

    /// <summary>A word in a small box; one that does something can be pressed.</summary>
    private static Button Chip(string text, Action? click)
    {
        var chip = new Button
        {
            Style = Look("RoundButton"), Width = double.NaN, Height = 28, Padding = new Thickness(12, 0, 12, 0), CornerRadius = new CornerRadius(8),
            IsTabStop = click is not null, IsHitTestVisible = click is not null,
            Content = UiText.Skip(new TextBlock { Text = text, FontSize = 12, FontWeight = FontWeights.SemiBold, MaxWidth = 90, TextTrimming = TextTrimming.CharacterEllipsis }),
        };
        Paint(chip, (Control.BackgroundProperty, "Background", "KyFill"), (Control.ForegroundProperty, "Foreground", "TextFillColorSecondaryBrush"));
        if (click is not null) chip.Click += (_, _) => click();
        return chip;
    }

    // ---- Genres on Discover ----

    /// <summary>"Browse Genres": the library's genres as wide cards, each with a cover from among its songs.</summary>
    private static void Genres(KopuzPage page, StackPanel stack)
    {
        var heading = new TextBlock { Text = WireText.T("Browse Genres"), Style = Look("SectionTitle") };
        var grid = new Grid { ColumnSpacing = 16, RowSpacing = 16, Margin = new Thickness(0, 18, 0, 0) };
        var section = new StackPanel { Margin = new Thickness(34, -30, 32, 0), Visibility = Visibility.Collapsed, Children = { heading, grid } };
        var state = stack.Children.OfType<ContentPresenter>().FirstOrDefault();
        stack.Children.Insert(Math.Min(2, stack.Children.Count), section);
        var shown = "";
        var columns = 0;
        void Lay()
        {
            var width = grid.ActualWidth;
            if (width <= 0) return;
            var fit = Math.Max(1, (int)((width + 16) / (200 + 16)));
            var height = (width - (fit - 1) * 16) / fit * 9 / 16;
            if (fit != columns)
            {
                columns = fit;
                grid.ColumnDefinitions.Clear();
                for (var column = 0; column < fit; column++) grid.ColumnDefinitions.Add(new ColumnDefinition());
            }
            grid.RowDefinitions.Clear();
            for (var row = 0; row * fit < grid.Children.Count; row++) grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(height) });
            for (var at = 0; at < grid.Children.Count; at++)
            {
                Grid.SetColumn((FrameworkElement)grid.Children[at], at % fit);
                Grid.SetRow((FrameworkElement)grid.Children[at], at / fit);
            }
        }
        grid.SizeChanged += (_, args) =>
        {
            if (Math.Abs(args.NewSize.Width - args.PreviousSize.Width) > .5) Do("genres", Lay);
        };
        page.Loaded += async (_, _) =>
        {
            try
            {
                var names = Session.Genres.Where(genre => genre.Length > 0).OrderBy(genre => genre, StringComparer.CurrentCultureIgnoreCase).Take(48).ToList();
                var now = string.Join('\n', names);
                if (now == shown) return;
                shown = now;
                section.Visibility = names.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
                // The app's words for an empty page are not true of one with genres on it.
                if (state is not null) state.Visibility = names.Count > 0 ? Visibility.Collapsed : Visibility.Visible;
                grid.Children.Clear();
                var covers = new List<(string Genre, Image Cover)>();
                foreach (var name in names)
                {
                    var (card, cover) = Genre(name);
                    grid.Children.Add(card);
                    covers.Add((name, cover));
                }
                columns = 0;
                Lay();
                foreach (var (genre, cover) in covers)
                {
                    var found = await Session.Daemon.Api.GetGenreTracksAsync(new GenreTracksRequest { Genre = genre, Page = new V1.Page { Limit = 1 } }, cancellationToken: Session.Lifetime);
                    if (found.Items.FirstOrDefault() is { } track) Art.SetKey(cover, Art.For(track));
                }
            }
            catch (Exception error) when (error is RpcException or OperationCanceledException or ObjectDisposedException)
            {
            }
        };
    }

    private static (FrameworkElement Card, Image Cover) Genre(string name)
    {
        var tile = Tiles.Genre(name);
        var cover = new Image { Stretch = Stretch.UniformToFill, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        Art.SetSize(cover, 320);
        var shade = new Border
        {
            Background = new LinearGradientBrush
            {
                StartPoint = new Windows.Foundation.Point(0, .45), EndPoint = new Windows.Foundation.Point(0, 1),
                GradientStops = { new GradientStop { Offset = 0, Color = Windows.UI.Color.FromArgb(0, 0, 0, 0) }, new GradientStop { Offset = 1, Color = Windows.UI.Color.FromArgb(190, 0, 0, 0) } },
            },
        };
        var text = UiText.Skip(new TextBlock
        {
            Text = name, FontSize = 18, FontWeight = FontWeights.Bold, Margin = new Thickness(16, 0, 16, 16), VerticalAlignment = VerticalAlignment.Bottom, TextTrimming = TextTrimming.CharacterEllipsis,
            Foreground = new SolidColorBrush(Microsoft.UI.Colors.White),
        });
        var inside = new Grid { Children = { cover, shade, text } };
        if (tile.Wash is { } wash) inside.Background = new SolidColorBrush(wash);
        var button = new Button
        {
            Style = Look("RoundButton"), Width = double.NaN, Height = double.NaN, CornerRadius = new CornerRadius(12), Content = new Border { CornerRadius = new CornerRadius(12), Child = inside }, BorderThickness = new Thickness(1),
            HorizontalAlignment = HorizontalAlignment.Stretch, VerticalAlignment = VerticalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch, VerticalContentAlignment = VerticalAlignment.Stretch,
        };
        Paint(button, (Control.BorderBrushProperty, "BorderBrush", "KyEdge"));
        AutomationProperties.SetName(button, name);
        button.Click += (_, _) => tile.Open?.Invoke();
        return (button, cover);
    }
}
