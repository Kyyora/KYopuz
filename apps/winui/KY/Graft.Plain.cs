using Kopuz.Pages;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Kopuz.KY;

/// <summary>The pages without a head of their own: search, activity, downloads, sources and the hub.</summary>
internal static partial class Graft
{
    /// <summary>The page's column: as wide as the library's, and starting where the library's does.</summary>
    private const double Room = 1400;

    private static void Search(SearchPage page, Hand hand)
    {
        if (Part<ListView>(page, "List") is not { Header: StackPanel head } list) return;
        head.Padding = new Thickness(0, 32, 0, 0);
        head.Spacing = 24;
        if (Part<SelectorBar>(page, "Filters") is { } filters && Swap(list, filters) is { } chips) chips.Margin = new Thickness(0, 10, 0, 0);
        if (Part<TextBlock>(page, "SongsTitle") is { } songs) songs.Margin = new Thickness(32, 8, 32, 0);
        hand.Spread += width => list.Padding = new Thickness(Beside(width), 0, Beside(width), 32);
        if (Looks.Now.Nav != LookNav.List) return;

        // The field stands over the page and says what was looked for; before that there are the genres.
        head.Padding = new Thickness(0, 16, 0, 0);
        var browse = new StackPanel { Margin = new Thickness(0, 30, 0, 0) };
        head.Children.Insert(0, browse);
        Genres(page, browse);
        var title = Part<TextBlock>(page, "TitleText");
        var rest = new[] { Part<FrameworkElement>(page, "Shelves"), Part<FrameworkElement>(page, "State") };
        hand.Section = () =>
        {
            var empty = string.IsNullOrWhiteSpace(Session.Window.KyParameter as string);
            if (title is not null) title.Visibility = Visibility.Collapsed;
            browse.Visibility = empty ? Visibility.Visible : Visibility.Collapsed;
            foreach (var part in rest) if (part is not null) part.Visibility = empty ? Visibility.Collapsed : Visibility.Visible;
            if (list.ItemsPanelRoot is { } rows) rows.Visibility = empty ? Visibility.Collapsed : Visibility.Visible;
        };
    }

    private static void Activity(ActivityPage page, Hand hand)
    {
        if (page.Content is not Grid root || root.Children.OfType<TextBlock>().FirstOrDefault() is not { } title
            || root.Children.OfType<SelectorBar>().FirstOrDefault() is not { } tabs || root.Children.OfType<ContentPresenter>().FirstOrDefault() is not { } body) return;
        title.Height = Looks.Now.TitleBox;
        var chips = Swap(root, tabs);
        var beside = 0.0;
        void Lay()
        {
            title.Margin = new Thickness(32 + beside, 32, 32, 0);
            if (chips is not null) chips.Margin = new Thickness(32 + beside, 16, 32, 0);
            switch (body.Content)
            {
                case ListView list:
                    list.Padding = new Thickness(beside, 0, beside, 32);
                    if (list.Header is Panel top) foreach (var line in top.Children.OfType<FrameworkElement>()) line.Margin = new Thickness(32, line.Margin.Top, 32, line.Margin.Bottom);
                    break;
                case ScrollViewer { Content: StackPanel inside }: Widen(inside, beside, 16); break;
                case StackPanel plain:
                    foreach (var line in plain.Children.OfType<StackPanel>()) line.Margin = new Thickness(32 + beside, line.Margin.Top, 32, line.Margin.Bottom);
                    break;
            }
        }
        // Each tab brings a page of its own.
        body.RegisterPropertyChangedCallback(ContentPresenter.ContentProperty, (_, _) => Do("activity", Lay));
        hand.Spread += width =>
        {
            beside = Beside(width);
            Lay();
        };
    }

    /// <summary>A page that is one column, with its title in it or over it.</summary>
    private static void Plain(KopuzPage page, Hand hand)
    {
        var title = (page.Content as Grid)?.Children.OfType<TextBlock>().FirstOrDefault();
        var scroll = page.Content as ScrollViewer ?? (page.Content as Grid)?.Children.OfType<ScrollViewer>().FirstOrDefault();
        if (scroll?.Content is not StackPanel body) return;
        hand.Spread += width =>
        {
            var beside = Beside(width);
            if (title is not null) title.Margin = new Thickness(32 + beside, 32, 32, 0);
            Widen(body, beside, title is null ? 32 : 16);
        };
    }

    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<StackPanel, object> Wide = new();

    /// <summary>The app keeps such a column at 1000 and sets that width anew with every change of the window's.</summary>
    private static void Widen(StackPanel body, double beside, double top)
    {
        body.Padding = new Thickness(32, top, 32, 40);
        body.Margin = new Thickness(beside, 0, 0, 0);
        if (double.IsInfinity(body.MaxWidth))
        {
            body.Margin = new Thickness(beside, 0, beside, 0);
            return;
        }
        void Fill()
        {
            var room = (body.Parent as FrameworkElement)?.ActualWidth ?? 0;
            if (room > 0 && Math.Min(Room, room) is var wide && Math.Abs(body.Width - wide) > .5) body.Width = wide;
        }
        body.MaxWidth = Room;
        if (!Wide.TryGetValue(body, out _))
        {
            Wide.Add(body, body);
            body.RegisterPropertyChangedCallback(FrameworkElement.WidthProperty, (_, _) => Do("column", Fill));
        }
        Fill();
    }

    /// <summary>The GPUI app's chips in place of a selector bar, which keeps the choice and is only no longer on the page.</summary>
    private static StackPanel? Swap(object from, SelectorBar bar)
    {
        if (Holder(from, bar) is not { } holder) return null;
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Left, Visibility = bar.Visibility };
        Grid.SetRow(row, Grid.GetRow(bar));
        Grid.SetColumn(row, Grid.GetColumn(bar));
        holder.Children[holder.Children.IndexOf(bar)] = row;
        var chips = new List<(SelectorBarItem Item, Button Chip)>();
        void Mark()
        {
            if (!chips.Select(chip => chip.Item).SequenceEqual(bar.Items))
            {
                chips.Clear();
                row.Children.Clear();
                foreach (var item in bar.Items)
                {
                    var chip = new Button
                    {
                        Width = double.NaN, Height = 28, Padding = new Thickness(12, 0, 12, 0), CornerRadius = new CornerRadius(8),
                        Content = UiText.Skip(new TextBlock { Text = item.Text, FontSize = 12, VerticalAlignment = VerticalAlignment.Center }),
                    };
                    AutomationProperties.SetName(chip, item.Text);
                    chip.Click += (_, _) => bar.SelectedItem = item;
                    chips.Add((item, chip));
                    row.Children.Add(chip);
                }
            }
            foreach (var (item, chip) in chips)
            {
                var on = ReferenceEquals(bar.SelectedItem, item);
                chip.Style = Dress("Button", Look("RoundButton"), (Control.BackgroundProperty, "Background", on ? "KyEdge" : "KyFill"),
                    (Control.ForegroundProperty, "Foreground", on ? "TextFillColorPrimaryBrush" : "KyCaption"));
                AutomationProperties.SetItemStatus(chip, on ? "Selected" : "");
            }
        }
        bar.RegisterPropertyChangedCallback(SelectorBar.SelectedItemProperty, (_, _) => Do("chips", Mark));
        bar.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => row.Visibility = bar.Visibility);
        Mark();
        return row;
    }
}
