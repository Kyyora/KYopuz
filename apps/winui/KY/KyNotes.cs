using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>
/// Kopuz's own release notes on the Updates page: a release's summary, its highlights and its fixes, and the pieces all
/// that is new is written with. They come in the version's own package (kyopuz/build/kopuz-notes.ps1 tidies them at
/// build time), so nothing is fetched here. Whatever the notes hold that this does not know is left out, never an error.
/// </summary>
internal static class KyNotes
{
    /// <summary>How many highlights show before "Show all".</summary>
    private const int Shown = 3;

    /// <summary>What one release says: its summary, its highlights and its fixes.</summary>
    public static StackPanel Body(JsonElement note)
    {
        var body = new StackPanel { Spacing = 10 };
        if (Text(note, "summary") is { Length: > 0 } summary) body.Children.Add(Faint(Words(summary, "BodyTextBlockStyle")));
        foreach (var section in List(note, "sections")) Section(body, section);
        return body;
    }

    /// <summary>The heading over a few lines.</summary>
    public static TextBlock Head(string text)
    {
        var head = Faint(Words(text.ToUpperInvariant(), "CaptionTextBlockStyle"), strong: true);
        head.Margin = new Thickness(0, 6, 0, 0);
        return head;
    }

    /// <summary>A section: items with a title are highlights (a mark, the title, a line under it); the rest a list.</summary>
    private static void Section(StackPanel body, JsonElement section)
    {
        var items = List(section, "items").Select(item => (Title: Text(item, "title"), Text: Text(item, "text")))
            .Where(item => item.Title.Length > 0 || item.Text.Length > 0).ToList();
        if (items.Count == 0) return;
        var name = Text(section, "name");
        var titled = items.Count(item => item.Title.Length > 0) * 2 >= items.Count;
        body.Children.Add(Head(name.Length > 0 ? name : "More"));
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

    /// <summary>A line of a list; what stands between ** and ** is strong.</summary>
    public static Grid Bullet(string text)
    {
        var grid = new Grid { ColumnSpacing = 10 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition());
        grid.Children.Add(Dot(5, Accent()));
        var words = Faint(Words("", "BodyTextBlockStyle"));
        var pieces = text.Split("**");
        for (var i = 0; i < pieces.Length; i++)
            if (pieces[i].Length > 0)
                words.Inlines.Add(i % 2 == 0 ? new Run { Text = pieces[i] } : new Run { Text = pieces[i], FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, Foreground = global::Kopuz.Theme.Brush("TextFillColorPrimaryBrush") });
        Grid.SetColumn(words, 1);
        grid.Children.Add(words);
        return grid;
    }

    public static Border Pill(string text, bool strong) => new()
    {
        CornerRadius = new CornerRadius(10), Padding = new Thickness(9, 2, 9, 3),
        Background = strong ? Accent() : global::Kopuz.Theme.Brush("SubtleFillColorSecondaryBrush"),
        Child = UiText.Skip(new TextBlock
        {
            Text = text, FontSize = 12,
            Foreground = strong ? global::Kopuz.Theme.Brush("TextOnAccentFillColorPrimaryBrush") : global::Kopuz.Theme.Brush("TextFillColorSecondaryBrush"),
        }),
    };

    public static TextBlock Words(string text, string style) => UiText.Skip(new TextBlock
    {
        Text = text, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true,
        Style = Application.Current.Resources[style] as Style,
    });

    public static TextBlock Faint(TextBlock words, bool strong = false)
    {
        words.Foreground = global::Kopuz.Theme.Brush(strong ? "TextFillColorTertiaryBrush" : "TextFillColorSecondaryBrush");
        if (strong) { words.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold; words.CharacterSpacing = 40; }
        return words;
    }

    private static Brush Accent() => global::Kopuz.Theme.Brush("AccentFillColorDefaultBrush");

    public static string Text(JsonElement of, string name) =>
        of.ValueKind == JsonValueKind.Object && of.TryGetProperty(name, out var found) && found.ValueKind == JsonValueKind.String ? found.GetString()?.Trim() ?? "" : "";

    private static IEnumerable<JsonElement> List(JsonElement of, string name) =>
        of.ValueKind == JsonValueKind.Object && of.TryGetProperty(name, out var found) && found.ValueKind == JsonValueKind.Array ? found.EnumerateArray() : [];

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
