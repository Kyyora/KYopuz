using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Kopuz.KY;

/// <summary>
/// Our changes to Kopuz's settings, made to the finished page instead of in its source. Kopuz adds and moves settings
/// often; what it changes there can no longer clash with us, and a card this does not find is left as it is.
/// </summary>
internal static class KySettings
{
    private const string Size = "KyInterfaceSize", Favorites = "KyFavorites", Haze = "KyCoverStyle", Phone = "KyPhone";

    /// <summary>After the app has filled the page, and again whenever it looks for a word in it; the second time finds nothing to do.</summary>
    public static void Arrange(StackPanel body, string category)
    {
        if (category is "Library")
        {
            if (!Has(body, Favorites)) KyHearts.Fill(body, Favorites);
            return;
        }
        if (category is "General")
        {
            if (!Has(body, Phone)) KyPhone.Fill(body, Phone);
            return;
        }
        if (Find(body, "Look") is { } look)
        {
            var at = body.Children.IndexOf(look);
            body.Children[at] = Looks.Card();
            if (Session.Window.CanResizeInterface && !Has(body, Size))
            {
                var language = Find(body, "Language");
                var size = KyUpdates.Card(body, "\uE8A3", Sizes());
                size.Name = Size;
                KyUpdates.Say(size, WireText.T("Interface size"), WireText.T("Scales text and controls across the whole app."));
                body.Children.Remove(size);
                body.Children.Insert(1 + (language is null ? at : body.Children.IndexOf(language)), size);
            }
        }
        Background(body);
    }

    /// <summary>The cover is behind the whole app here, not only behind the full player: its cards come first and say so.</summary>
    private static void Background(StackPanel body)
    {
        if (Head(body, "Now playing") is not { } head || Head(body, "Interface") is not { } face || Find(body, "Cover art background") is not { } cover) return;
        var (from, to) = (body.Children.IndexOf(head), body.Children.IndexOf(face));
        if (from < to || body.Children.IndexOf(cover) != from + 1) return;
        var part = body.Children.Skip(from + 1).TakeWhile(child => child is not TextBlock { Tag: "section-header" }).ToList();
        head.Text = WireText.T("Background");
        body.Children.Remove(head);
        body.Children.Insert(to++, head);
        // What is not about the background stays below, at the end of the interface.
        string[] ours = ["Cover art background", "Darken the background", "Background blur", "Custom background"];
        foreach (var card in part.Where(card => ours.Any(name => ReferenceEquals(Find(body, name), card))).ToList())
        {
            body.Children.Remove(card);
            body.Children.Insert(to++, card);
        }
        Reword(body, "Cover art background", "The playing song's cover behind the whole app.");
        var way = KyUpdates.Card(body, "\uE790", Ways(body));
        way.Name = Haze;
        KyUpdates.Say(way, WireText.T("How the cover shows"), WireText.T("Soft haze: only its colours. Picture: the cover itself, as blurred as you like."));
        body.Children.Remove(way);
        body.Children.Insert(body.Children.IndexOf(cover) + 1, way);
        Blurs(body);
        Reword(body, "Darken the background", "Lower lets more of the cover through.");
        Reword(body, "Custom background", "Shown behind the app instead of the cover.");
    }

    /// <summary>How blurred only matters to the picture.</summary>
    private static void Blurs(StackPanel body)
    {
        if (Find(body, "Background blur") is not { } blur) return;
        Reword(body, "Background blur", KyHaze.On ? "Only when the cover shows as a picture." : "How soft the picture is.");
        blur.Opacity = KyHaze.On ? .45 : 1;
        blur.IsHitTestVisible = !KyHaze.On;
    }

    private static ComboBox Ways(StackPanel body)
    {
        var ways = new ComboBox { ItemsSource = new[] { WireText.T("Soft haze"), WireText.T("Picture") }, SelectedIndex = KyHaze.On ? 0 : 1, MinWidth = 160 };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(ways, WireText.T("How the cover shows"));
        ways.SelectionChanged += (_, _) =>
        {
            if (ways.SelectedIndex < 0) return;
            KyHaze.On = ways.SelectedIndex == 0;
            Blurs(body);
        };
        return ways;
    }

    /// <summary>For the self-test: what of ours is not where it belongs.</summary>
    public static string? Missing(string category)
    {
        if (Session.Window.KyPage is not Pages.SettingsPage page || page.KyBody is not { } body) return "the page is not open";
        if (category == "Library") return !KyUpdates.Here || Has(body, Favorites) ? null : "no card for the favorites";
        if (category == "General") return !KyUpdates.Here || Has(body, Phone) ? null : "no card for the phone";
        if (Find(body, "Look") is not null) return "Kopuz's own choice of looks shows";
        if (Session.Window.CanResizeInterface && !Has(body, Size)) return "no interface size";
        if (!Has(body, Haze)) return "no choice of how the cover shows";
        return Head(body, "Now playing") is null ? null : "the background's cards were not moved";
    }

    private static bool Has(StackPanel body, string name) => body.Children.OfType<Border>().Any(card => card.Name == name);

    private static TextBlock? Head(StackPanel body, string text)
    {
        var name = WireText.T(text);
        return body.Children.OfType<TextBlock>().FirstOrDefault(head => head.Tag is "section-header" && head.Text == name);
    }

    private static StackPanel? Words(UIElement card) => ((card as Border)?.Child as Grid)?.Children.OfType<StackPanel>().FirstOrDefault(words => words.Children.FirstOrDefault() is TextBlock);

    private static Border? Find(StackPanel body, string title)
    {
        var name = WireText.T(title);
        return body.Children.OfType<Border>().FirstOrDefault(card => Words(card)?.Children[0] is TextBlock text && text.Text == name);
    }

    private static void Reword(StackPanel body, string title, string note)
    {
        if (Find(body, title) is not { } card || Words(card) is not { } words) return;
        var text = WireText.T(note);
        card.Tag = $"{WireText.T(title)} {text}";
        if (words.Children.Count > 1 && words.Children[1] is TextBlock old) old.Text = text;
        else
            words.Children.Add(new TextBlock
            {
                Text = text, Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style, TextWrapping = TextWrapping.Wrap,
                Foreground = Theme.Brush("TextFillColorSecondaryBrush"),
            });
    }

    /// <summary>Follows the keyboard and the wheel, which change the size while this page is open.</summary>
    private static ComboBox Sizes()
    {
        var window = Session.Window;
        var sizes = MainWindow.InterfaceSizes.Select(value => new Choice<double>(MainWindow.InterfaceSizeLabel(value), value)).ToArray();
        var picker = new ComboBox { ItemsSource = sizes, MinWidth = 220 };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(picker, WireText.T("Interface size"));
        void Follow() => picker.SelectedItem = sizes.First(choice => choice.Value == window.InterfaceSize);
        Follow();
        // Once the list has closed, so it is not left at the old size.
        picker.SelectionChanged += (_, _) => picker.DispatcherQueue.TryEnqueue(() =>
        {
            if (picker.SelectedItem is Choice<double> chosen) window.InterfaceSize = chosen.Value;
        });
        picker.Loaded += (_, _) => { Follow(); window.InterfaceSizeChanged += Follow; };
        picker.Unloaded += (_, _) => window.InterfaceSizeChanged -= Follow;
        return picker;
    }
}
