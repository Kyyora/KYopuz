using Kopuz.Pages;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>The settings page: the search over the whole width, a strip of categories, and each section as one card of rows.</summary>
internal static partial class Graft
{
    private static readonly Dictionary<string, string> SettingGlyphs = new()
    {
        ["Appearance"] = "\uF0E2", ["Playback"] = "\uE768", ["Lyrics"] = "\uE8BD", ["Library"] = "\uE8F1", ["Integrations"] = "\uE703", ["Plugins"] = "\uEA86", ["General"] = "\uE713", ["Updates"] = "\uE72C",
    };

    private static void Settings(SettingsPage page, Hand hand)
    {
        if (page.Content is not ScrollViewer { Content: StackPanel root } || root.Children.Count < 3 || root.Children[0] is not Grid top
            || root.Children[1] is not ScrollViewer strip || strip.Content is not SelectorBar tabs || root.Children[2] is not StackPanel body
            || top.Children.OfType<AutoSuggestBox>().FirstOrDefault() is not { } search || top.Children.OfType<TextBlock>().FirstOrDefault() is not { } title) return;
        root.Spacing = 0;
        root.HorizontalAlignment = HorizontalAlignment.Center;
        body.Spacing = 0;
        title.Height = Looks.Now.TitleBox;

        top.Children.Remove(search);
        top.ColumnDefinitions.Clear();
        top.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        top.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        top.Margin = new Thickness(0, 0, 0, 16);
        var field = Field(search);
        field.Margin = new Thickness(0, 21, 0, 0);
        Grid.SetRow(field, 1);
        top.Children.Add(field);
        void Named()
        {
            var name = WireText.T("Search settings");
            if (search.PlaceholderText != name) search.PlaceholderText = name;
        }
        search.RegisterPropertyChangedCallback(AutoSuggestBox.PlaceholderTextProperty, (_, _) => Named());
        search.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => field.Visibility = search.Visibility);

        // The app's own bar keeps the choice; it is only no longer on the page.
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 2 };
        strip.Content = null;
        var back = new Grid { Height = 43, BorderThickness = new Thickness(0, 0, 0, 1), BackgroundSizing = BackgroundSizing.OuterBorderEdge, Children = { row } };
        Paint(back, (Panel.BackgroundProperty, "Background", Looks.Now.Tonal ? "KyClear" : "KyStrip"), (Grid.BorderBrushProperty, "BorderBrush", "KyHairline"));
        strip.Content = back;
        strip.HorizontalScrollBarVisibility = ScrollBarVisibility.Hidden;
        strip.Margin = new Thickness(0, 0, 0, 16);
        strip.SizeChanged += (_, args) => back.MinWidth = args.NewSize.Width;
        var choices = new List<(SelectorBarItem Item, Button Button, Border Line, TextBlock Label)>();
        foreach (var item in tabs.Items)
        {
            var label = new TextBlock { FontSize = 12, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center };
            var line = new Border { Height = 2, VerticalAlignment = VerticalAlignment.Bottom, IsHitTestVisible = false };
            Paint(line, (Border.BackgroundProperty, "Background", "AccentTextFillColorSecondaryBrush"));
            var words = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(12, 0, 12, 0) };
            words.Children.Add(new FontIcon { Glyph = SettingGlyphs.GetValueOrDefault(item.Tag as string ?? "", "\uE713"), FontSize = 12 });
            words.Children.Add(label);
            var button = new Button
            {
                Width = double.NaN, Height = 42, CornerRadius = new CornerRadius(0), Content = new Grid { Height = 42, Children = { words, line } },
            };
            button.Click += (_, _) => tabs.SelectedItem = item;
            row.Children.Add(button);
            choices.Add((item, button, line, label));
        }
        void Marked()
        {
            foreach (var (item, button, line, label) in choices)
            {
                var on = ReferenceEquals(tabs.SelectedItem, item);
                label.Text = item.Text;
                line.Visibility = on ? Visibility.Visible : Visibility.Collapsed;
                button.Style = Dress("Button", Look("RoundButton"), (Control.BackgroundProperty, "Background", on ? "KyHairline" : "KyClear"),
                    (Control.ForegroundProperty, "Foreground", on ? "TextFillColorPrimaryBrush" : "KyFaint"));
                AutomationProperties.SetName(button, item.Text);
                AutomationProperties.SetItemStatus(button, on ? "Selected" : "");
            }
        }
        tabs.RegisterPropertyChangedCallback(SelectorBar.SelectedItemProperty, (_, _) => Do("settings tabs", Marked));
        page.Loaded += (_, _) => Do("settings tabs", Marked);
        Marked();
        Named();
        root.MaxWidth = 1280;
        hand.Spread += width =>
        {
            root.Width = Math.Min(1280, width);
            root.Padding = new Thickness(24, 32, 24, 32);
        };
    }

    /// <summary>The head of a section, which folds it.</summary>
    private sealed record SectionHead(FontIcon Arrow, string Name);

    private static readonly HashSet<string> Folded = [];

    /// <summary>After the app has filled the settings or looked for a word in them.</summary>
    public static void Sections(StackPanel body)
    {
        // The app has just said anew what shows; what still waited for its turn is only made ready.
        if (Waiting.TryGetValue(body, out var before))
        {
            Waiting.Remove(body);
            foreach (var child in before) Ready(child);
        }
        Do("settings heads", () => Heads(body));
        var later = Below(body);
        Do("settings sections", () =>
        {
            foreach (var card in body.Children.OfType<Border>())
                if (!later.Contains(card)) Ready(card);
            Lay(body);
        });
        // A folded section's rows are hidden by now, and stay so.
        foreach (var child in later.Where(child => child.Visibility != Visibility.Visible)) Ready(child);
        later = new Queue<UIElement>(later.Where(child => child.Visibility == Visibility.Visible));
        if (later.Count == 0) return;
        foreach (var child in later) child.Visibility = Visibility.Collapsed;
        Waiting.AddOrUpdate(body, later);
        More(body, later);
    }

    // ---- What is on the screen first ----

    /// <summary>The rows that are not up yet, in their order.</summary>
    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<StackPanel, Queue<UIElement>> Waiting = new();

    /// <summary>
    /// What begins below the window's edge. Laying that out takes most of the time a page of settings needs, so it
    /// waits until the rest is up.
    /// </summary>
    private static Queue<UIElement> Below(StackPanel body)
    {
        var later = new Queue<UIElement>();
        // An element says it is loaded from the moment it is put in, so who is new is kept here.
        var fresh = body.Children.Where(child => Seen.TryAdd(child, child)).ToHashSet();
        ScrollViewer? view = null;
        for (DependencyObject? at = body; at is not null && view is null; at = VisualTreeHelper.GetParent(at)) view = at as ScrollViewer;
        // Read further down already, it must not jump.
        if (view is not { ActualHeight: > 0, VerticalOffset: 0 }) return later;
        // The title, the search and the tabs stand over the rows.
        var room = view.ActualHeight - (KyLook.On ? 190 : 110);
        foreach (var child in body.Children)
        {
            // What was up already, as while a word is looked for, stays up.
            if (!fresh.Contains(child) || child.Visibility != Visibility.Visible) continue;
            if (room <= 0) later.Enqueue(child);
            else room -= child switch { Border { Tag: SectionHead } => 40, Border { Child: Grid } => 60, TextBlock => KyLook.On ? 0 : 40, _ => 240 };
        }
        return later;
    }

    /// <summary>The next rows, as many as fit between two pictures of the screen, until all are up.</summary>
    private static void More(StackPanel body, Queue<UIElement> later) => body.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
    {
        if (!Waiting.TryGetValue(body, out var mine) || !ReferenceEquals(mine, later)) return;
        var clock = System.Diagnostics.Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < 8 && later.TryDequeue(out var next))
        {
            Ready(next);
            next.Visibility = Visibility.Visible;
            if (body.IsLoaded) body.UpdateLayout();
        }
        if (later.Count > 0) More(body, later);
        else Waiting.Remove(body);
    });

    /// <summary>Everything at once, before something counts on it.</summary>
    private static void Rest(StackPanel body)
    {
        if (!Waiting.TryGetValue(body, out var later)) return;
        Waiting.Remove(body);
        foreach (var child in later)
        {
            Ready(child);
            child.Visibility = Visibility.Visible;
        }
    }

    /// <summary>The rows in our own shape already; the app makes new ones each time.</summary>
    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<Border, object> Shaped = new();
    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<UIElement, object> Seen = new();

    private static void Ready(UIElement child)
    {
        if (child is Border { Tag: string } card && Shaped.TryAdd(card, card)) Do("settings row", () => Card(card));
    }

    private static void Heads(StackPanel body)
    {
        for (var at = 0; at < body.Children.Count; at++)
        {
            if (body.Children[at] is not TextBlock { Tag: "section-header" } title || title.Height == 0) continue;
            title.Height = 0;
            title.Margin = new Thickness(0);
            var arrow = new FontIcon { FontSize = 12, HorizontalAlignment = HorizontalAlignment.Right };
            Paint(arrow, (IconElement.ForegroundProperty, "Foreground", "KyCaption"));
            var name = new TextBlock { Text = Looks.Now.Capitals ? title.Text.ToUpper(System.Globalization.CultureInfo.CurrentCulture) : title.Text, FontSize = Looks.Now.Tonal ? 16 : 12, FontWeight = Looks.Now.Tonal ? FontWeights.Medium : FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center };
            Ink(name, "KyCaption");
            var head = new SectionHead(arrow, title.Text);
            var frame = new Border { Height = 40, Tag = head, BackgroundSizing = BackgroundSizing.OuterBorderEdge };
            Paint(frame, (Border.BackgroundProperty, "Background", "KyStrip"), (Border.BorderBrushProperty, "BorderBrush", "KyHairline"));
            var press = new Button
            {
                Style = Look("RoundButton"), Width = double.NaN, Height = double.NaN, CornerRadius = new CornerRadius(11, 11, 0, 0),
                Content = new Grid { Padding = new Thickness(20, 0, 20, 0), Children = { name, arrow } },
                HorizontalAlignment = HorizontalAlignment.Stretch, VerticalAlignment = VerticalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            };
            AutomationProperties.SetName(press, title.Text);
            press.Click += (_, _) => Do("settings fold", () =>
            {
                Rest(body);
                if (!Folded.Remove(head.Name)) Folded.Add(head.Name);
                foreach (var piece in body.Children.Skip(body.Children.IndexOf(frame) + 1).TakeWhile(child => child is not TextBlock { Tag: "section-header" }))
                    piece.Visibility = Visibility.Visible;
                Lay(body);
            });
            frame.Child = press;
            body.Children.Insert(++at, frame);
        }
    }

    /// <summary>One setting: words left, control right, no picture.</summary>
    private static void Card(Border card)
    {
        card.Padding = new Thickness(20, 10, 20, 10);
        card.BackgroundSizing = BackgroundSizing.OuterBorderEdge;
        if (card.Child is not Grid grid) return;
        if (grid.ColumnDefinitions.Count == 3 && grid.Children.OfType<FontIcon>().FirstOrDefault() is { } picture && grid.Children.OfType<StackPanel>().FirstOrDefault() is { } words)
        {
            grid.Children.Remove(picture);
            grid.ColumnSpacing = 20;
            grid.ColumnDefinitions.RemoveAt(0);
            foreach (var child in grid.Children.OfType<FrameworkElement>()) Grid.SetColumn(child, Math.Max(0, Grid.GetColumn(child) - 1));
            words.Spacing = 2;
            words.Margin = new Thickness(0, 3, 0, -3);
            var lines = words.Children.OfType<TextBlock>().ToList();
            for (var at = 0; at < lines.Count; at++)
            {
                if (at == 0)
                {
                    Letter(lines[at], 14, FontWeights.SemiBold, 22);
                    Ink(lines[at], "KyStrong");
                    continue;
                }
                Letter(lines[at], 12, line: 19);
                lines[at].MaxWidth = 576;
                lines[at].HorizontalAlignment = HorizontalAlignment.Left;
            }
            grid.MinHeight = lines.Count > 1 ? 44 : 32;
        }
        foreach (var child in grid.Children) Trim(child);

        static void Trim(UIElement child)
        {
            switch (child)
            {
                case ComboBox pick:
                    pick.Height = 32;
                    pick.MinHeight = 0;
                    pick.CornerRadius = new CornerRadius(8);
                    break;
                case Slider slider: slider.Style = Look("ThinSlider"); break;
                case StackPanel row:
                    foreach (var inside in row.Children) Trim(inside);
                    break;
            }
        }
    }

    /// <summary>Which rows show, which are striped, and which of them carries the round corners.</summary>
    private static void Lay(StackPanel body)
    {
        SectionHead? head = null;
        Border? last = null;
        var odd = false;
        var first = true;
        void End()
        {
            if (last is not null)
            {
                last.CornerRadius = new CornerRadius(last.CornerRadius.TopLeft, last.CornerRadius.TopRight, 12, 12);
                last.BorderThickness = new Thickness(1, last.BorderThickness.Top, 1, 1);
            }
            last = null;
        }
        foreach (var child in body.Children)
        {
            // While a word is looked for, the heads are gone and what was found stands together.
            if (child is TextBlock { Tag: "section-header" } || child.Visibility != Visibility.Visible) continue;
            if (child is Border { Tag: SectionHead own } frame)
            {
                End();
                head = own;
                odd = false;
                frame.Margin = new Thickness(0, first ? 0 : 16, 0, 0);
                frame.CornerRadius = new CornerRadius(12, 12, 0, 0);
                frame.BorderThickness = new Thickness(1, 1, 1, 0);
                own.Arrow.Glyph = Folded.Contains(own.Name) ? "\uE70D" : "\uE70E";
                last = frame;
                first = false;
                continue;
            }
            if (head is not null && Folded.Contains(head.Name))
            {
                child.Visibility = Visibility.Collapsed;
                continue;
            }
            if (child is Border { Tag: string } card)
            {
                var top = last is null ? 12 : 0;
                Paint(card, (Border.BackgroundProperty, "Background", odd ? "KyCardOdd" : "KyCard"), (Border.BorderBrushProperty, "BorderBrush", "KyHairline"));
                card.CornerRadius = new CornerRadius(top, top, 0, 0);
                card.BorderThickness = new Thickness(1, last is null || last.Tag is SectionHead ? 1 : 0, 1, 1);
                odd = !odd;
                last = card;
                first = false;
            }
            else if (child is FrameworkElement other)
            {
                // Something the app draws without a card stands under the section, not in it.
                End();
                if (other.Margin.Top < 12) other.Margin = new Thickness(other.Margin.Left, 12, other.Margin.Right, other.Margin.Bottom);
            }
        }
        End();
    }
}
