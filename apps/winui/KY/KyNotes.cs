using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>
/// Kopuz's own release notes on the Updates page: one card a release, with its summary, its highlights and its fixes.
/// They come in the version's own package (kyopuz/build/kopuz-notes.ps1 tidies them at build time), so nothing is
/// fetched here. Whatever the notes hold that this does not know is left out, never an error.
/// </summary>
internal static partial class KyNotes
{
    /// <summary>How many highlights show before "Show all".</summary>
    private const int Shown = 3;

    /// <summary>The cards for `notes` (an array, newest first), or null when there is nothing to show.</summary>
    public static StackPanel? Cards(JsonElement notes, string haveKopuz)
    {
        if (notes.ValueKind != JsonValueKind.Array) return null;
        var have = Number(haveKopuz);
        var panel = new StackPanel { Spacing = 8 };
        foreach (var note in notes.EnumerateArray())
            if (Card(note, have) is { } card) panel.Children.Add(card);
        return panel.Children.Count > 0 ? panel : null;
    }

    private static Border? Card(JsonElement note, Version? have)
    {
        var version = Text(note, "version");
        var summary = Text(note, "summary");
        var sections = List(note, "sections").ToList();
        if (version.Length == 0 || (summary.Length == 0 && sections.Count == 0)) return null;
        var number = Number(version);
        var ours = have is not null && number is not null && number <= have;

        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        head.Children.Add(Words($"Kopuz {Short(version)}", "SubtitleTextBlockStyle"));
        if (DateTime.TryParse(Text(note, "date"), out var day))
            head.Children.Add(Faint(Words(day.ToString("d MMMM yyyy"), "CaptionTextBlockStyle")));
        head.Children.Add(Pill(ours ? "You have this" : "Comes with the update", strong: !ours));
        foreach (var child in head.Children) ((FrameworkElement)child).VerticalAlignment = VerticalAlignment.Center;

        var body = new StackPanel { Spacing = 10 };
        body.Children.Add(head);
        if (summary.Length > 0) body.Children.Add(Faint(Words(summary, "BodyTextBlockStyle")));
        foreach (var section in sections) Section(body, section);
        return new Border
        {
            Style = Application.Current.Resources["Card"] as Style, Padding = new Thickness(20, 16, 20, 16),
            CornerRadius = new CornerRadius(4), Child = body, Tag = $"Kopuz {version} {summary}",
        };
    }

    /// <summary>A section: items with a title are highlights (a mark, the title, a line under it); the rest a list.</summary>
    private static void Section(StackPanel body, JsonElement section)
    {
        var items = List(section, "items").Select(item => (Title: Text(item, "title"), Text: Text(item, "text")))
            .Where(item => item.Title.Length > 0 || item.Text.Length > 0).ToList();
        if (items.Count == 0) return;
        var name = Text(section, "name");
        var titled = items.Count(item => item.Title.Length > 0) * 2 >= items.Count;
        body.Children.Add(Faint(Words((name.Length > 0 ? name : "More").ToUpperInvariant(), "CaptionTextBlockStyle"), strong: true));
        var first = new StackPanel { Spacing = titled ? 10 : 4 };
        var rest = new StackPanel { Spacing = titled ? 10 : 4, Visibility = Visibility.Collapsed };
        var open = titled ? Shown : 0;   // a plain list is folded away whole: fixes are many and short
        for (var i = 0; i < items.Count; i++)
            (i < open ? first : rest).Children.Add(titled ? Highlight(items[i].Title, items[i].Text) : Bullet(items[i].Title.Length > 0 ? $"{items[i].Title}. {items[i].Text}" : items[i].Text));
        if (first.Children.Count > 0) body.Children.Add(first);
        if (rest.Children.Count == 0) return;
        var label = open > 0 ? $"Show all {items.Count}" : $"Show {items.Count} {(name.Length > 0 ? name.ToLowerInvariant() : "more")}";
        var more = new HyperlinkButton { Content = label, Padding = new Thickness(0, 2, 0, 2) };
        more.Click += (_, _) =>
        {
            var show = rest.Visibility != Visibility.Visible;
            rest.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
            more.Content = show ? "Show less" : label;
        };
        body.Children.Add(rest);
        body.Children.Add(more);
    }

    private static Grid Highlight(string title, string text)
    {
        var grid = new Grid { ColumnSpacing = 12 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(3) });
        grid.ColumnDefinitions.Add(new ColumnDefinition());
        grid.Children.Add(new Border { CornerRadius = new CornerRadius(2), Background = Accent(), Opacity = 0.85 });
        var words = new StackPanel { Spacing = 2 };
        if (title.Length > 0) words.Children.Add(Words(title, "BodyStrongTextBlockStyle"));
        if (text.Length > 0) words.Children.Add(Faint(Words(text, "BodyTextBlockStyle")));
        Grid.SetColumn(words, 1);
        grid.Children.Add(words);
        return grid;
    }

    private static Grid Bullet(string text)
    {
        var grid = new Grid { ColumnSpacing = 10 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition());
        grid.Children.Add(Dot(5, Accent()));
        var words = Faint(Words(text, "BodyTextBlockStyle"));
        Grid.SetColumn(words, 1);
        grid.Children.Add(words);
        return grid;
    }

    private static Border Pill(string text, bool strong) => new()
    {
        CornerRadius = new CornerRadius(10), Padding = new Thickness(9, 2, 9, 3),
        Background = strong ? Accent() : global::Kopuz.Theme.Brush("SubtleFillColorSecondaryBrush"),
        Child = UiText.Skip(new TextBlock
        {
            Text = text, FontSize = 12,
            Foreground = strong ? global::Kopuz.Theme.Brush("TextOnAccentFillColorPrimaryBrush") : global::Kopuz.Theme.Brush("TextFillColorSecondaryBrush"),
        }),
    };

    private static TextBlock Words(string text, string style) => UiText.Skip(new TextBlock
    {
        Text = text, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true,
        Style = Application.Current.Resources[style] as Style,
    });

    private static TextBlock Faint(TextBlock words, bool strong = false)
    {
        words.Foreground = global::Kopuz.Theme.Brush(strong ? "TextFillColorTertiaryBrush" : "TextFillColorSecondaryBrush");
        if (strong) { words.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold; words.CharacterSpacing = 40; }
        return words;
    }

    private static Brush Accent() => global::Kopuz.Theme.Brush("AccentFillColorDefaultBrush");

    /// <summary>"1.4.0" as people say it: 1.4.</summary>
    private static string Short(string version) => ShortRx().Replace(version, "$1");

    private static Version? Number(string of) => NumberRx().Match(of) is { Success: true } m ? new Version(int.Parse(m.Groups[1].Value), int.Parse(m.Groups[2].Value), int.Parse(m.Groups[3].Value)) : null;

    private static string Text(JsonElement of, string name) =>
        of.ValueKind == JsonValueKind.Object && of.TryGetProperty(name, out var found) && found.ValueKind == JsonValueKind.String ? found.GetString()?.Trim() ?? "" : "";

    private static IEnumerable<JsonElement> List(JsonElement of, string name) =>
        of.ValueKind == JsonValueKind.Object && of.TryGetProperty(name, out var found) && found.ValueKind == JsonValueKind.Array ? found.EnumerateArray() : [];

    [GeneratedRegex(@"^(\d+)\.(\d+)\.(\d+)")]
    private static partial Regex NumberRx();

    [GeneratedRegex(@"^(\d+\.\d+)\.0$")]
    private static partial Regex ShortRx();

    /// <summary>A small round mark, as a list's bullet.</summary>
    private static Border Dot(double size, Brush fill) => new()
    {
        Width = size, Height = size, CornerRadius = new CornerRadius(size / 2), Background = fill,
        VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 8, 0, 0),
    };

    /// <summary>For the self-test: notes as kopuz-notes.ps1 writes them.</summary>
    public const string Sample = """
        [{"version":"1.4.0","date":"2026-12-24","summary":"A summary.","sections":[
          {"name":"Highlights","items":[{"title":"One","text":"A."},{"title":"Two","text":"B."},{"title":"Three","text":"C."},{"title":"Four","text":"D."}]},
          {"name":"Fixes","items":[{"text":"Fixed a."},{"text":"Fixed b."}]}]}]
        """;
}
