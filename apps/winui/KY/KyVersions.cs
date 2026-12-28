using System.Text.Json;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>
/// The two lists on the Updates page: every version of KYopuz and every release of Kopuz, each to fold open for what
/// was new in it. The texts come in the app's own folder (build.ps1), so they are there without the internet; which
/// versions can be had, and what is new in one newer than this, says the helper.
/// </summary>
internal static class KyVersions
{
    /// <summary>One pack on GitHub.</summary>
    internal sealed record Build(string Id, string Ours, string Kopuz, DateTime? Day, bool Fits, IReadOnlyList<string> News);

    /// <summary>A version's part of the changelog: headings and the lines under them, as they are written there.</summary>
    internal sealed record Part(string Version, IReadOnlyList<(string Head, IReadOnlyList<string> Lines)> Sections);

    private const int Shown = 5;

    private static string In(string file) => Path.Combine(AppContext.BaseDirectory, file);

    /// <summary>What is open, so that an answer from the helper does not fold it up under somebody who reads.</summary>
    private static readonly HashSet<string> Open = [];

    private static bool _allOurs, _allKopuz;

    // ---- KYopuz ----

    public static void Ours(StackPanel to, string now, string ready, IReadOnlyList<Build> builds, bool may, Func<Build, Task> get)
    {
        to.Children.Clear();
        var parts = Changelog();
        var (nowOurs, _) = Halves(now);
        var versions = parts.Select(part => part.Version).Concat(builds.Select(build => build.Ours)).Distinct().OrderByDescending(Order.Of).ToList();
        foreach (var version in _allOurs ? versions : versions.Take(Shown))
        {
            var packs = builds.Where(build => build.Ours == version).ToList();
            var newer = nowOurs.Length > 0 && Order.Of(version).CompareTo(Order.Of(nowOurs)) > 0;
            to.Children.Add(Fold("kyopuz " + version, "KYopuz " + KyVersion.Ours(version), packs.Min(pack => pack.Day), version == nowOurs ? "You have this" : newer ? "New" : "", newer, () =>
            {
                var body = new StackPanel { Spacing = 8 };
                if (parts.FirstOrDefault(part => part.Version == version) is { } part)
                    foreach (var (head, lines) in part.Sections)
                    {
                        if (head.Length > 0) body.Children.Add(KyNotes.Head(head));
                        foreach (var line in lines) body.Children.Add(KyNotes.Bullet(line));
                    }
                else
                    foreach (var line in packs.Select(pack => pack.News).FirstOrDefault(news => news.Count > 0) ?? []) body.Children.Add(KyNotes.Bullet(line));
                if (packs.Count > 0) body.Children.Add(KyNotes.Head("Get it"));
                foreach (var pack in packs) body.Children.Add(Row(pack, now, ready, may, get));
                return body;
            }));
        }
        if (!_allOurs && versions.Count > Shown) to.Children.Add(More(() => { _allOurs = true; Ours(to, now, ready, builds, may, get); }));
    }

    /// <summary>The same KYopuz on one Kopuz or another.</summary>
    private static Grid Row(Build pack, string now, string ready, bool may, Func<Build, Task> get)
    {
        var row = new Grid { ColumnSpacing = 12, MinHeight = 36 };
        row.ColumnDefinitions.Add(new ColumnDefinition());
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var text = KyNotes.Words("with Kopuz " + KyVersion.Kopuz(pack.Kopuz), "BodyTextBlockStyle");
        text.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(text);
        FrameworkElement end;
        if (pack.Id == ready || pack.Id == now || !pack.Fits)
            end = KyNotes.Faint(KyNotes.Words(pack.Id == ready ? "Opens at the next start" : pack.Id == now ? "You have this" : "Too old for your library", "CaptionTextBlockStyle"));
        else
        {
            var button = new Button { Content = "Use this one", MinWidth = 120, IsEnabled = may };
            AutomationProperties.SetName(button, $"Use KYopuz {KyVersion.Ours(pack.Ours)} with Kopuz {KyVersion.Kopuz(pack.Kopuz)}");
            button.Click += async (_, _) => await get(pack);
            end = button;
        }
        end.VerticalAlignment = VerticalAlignment.Center;
        Grid.SetColumn(end, 1);
        row.Children.Add(end);
        return row;
    }

    // ---- Kopuz ----

    /// <param name="titles">What programmers wrote about each change since the version before; only for who asks.</param>
    /// <param name="notes">The release notes that came with a newer version.</param>
    public static void Kopuz(StackPanel to, string now, string next, IReadOnlyList<string> titles, JsonElement notes)
    {
        to.Children.Clear();
        var top = next.Length > 0 ? next : now;
        if (top.Contains("nightly", StringComparison.Ordinal))
            to.Children.Add(Fold("kopuz " + top, "Kopuz " + KyVersion.Kopuz(top), null, next.Length > 0 ? "New" : "You have this", next.Length > 0, () =>
            {
                var body = new StackPanel { Spacing = 8 };
                body.Children.Add(KyNotes.Faint(KyNotes.Words($"A daily build: Kopuz {KyVersion.Ours(top.Split('-')[0])} and the small changes made since. Kopuz explains its changes when it gives a version a number of its own; those are below.", "BodyTextBlockStyle")));
                if (titles.Count == 0) return body;
                var list = new StackPanel { Spacing = 4, Visibility = Visibility.Collapsed };
                foreach (var title in titles) list.Children.Add(KyNotes.Bullet(title));
                var link = new HyperlinkButton { Content = "Show the technical list", Padding = new Thickness(0, 2, 0, 2) };
                link.Click += (_, _) =>
                {
                    var show = list.Visibility != Visibility.Visible;
                    list.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
                    link.Content = show ? "Hide the technical list" : "Show the technical list";
                };
                body.Children.Add(link);
                body.Children.Add(list);
                return body;
            }));
        var releases = History().Concat(notes.ValueKind == JsonValueKind.Array ? notes.EnumerateArray() : [])
            .DistinctBy(note => KyNotes.Text(note, "version")).Where(note => KyNotes.Text(note, "version").Length > 0)
            .OrderByDescending(note => Order.Of(KyNotes.Text(note, "version"))).ToList();
        foreach (var note in _allKopuz ? releases : releases.Take(Shown))
        {
            var version = KyNotes.Text(note, "version");
            // A nightly carries the number of the release before it.
            var newer = now.Length > 0 && Order.Of(version).CompareTo(Order.Of(now.Split('-')[0])) > 0;
            to.Children.Add(Fold("kopuz " + version, "Kopuz " + KyVersion.Ours(version), DateTime.TryParse(KyNotes.Text(note, "date"), out var day) ? day : null, newer ? "Comes with the update" : "", newer, () => KyNotes.Body(note)));
        }
        if (!_allKopuz && releases.Count > Shown) to.Children.Add(More(() => { _allKopuz = true; Kopuz(to, now, next, titles, notes); }));
    }

    // ---- one line that folds open ----

    private static Border Fold(string key, string title, DateTime? day, string mark, bool strong, Func<UIElement> fill)
    {
        var head = new Grid { ColumnSpacing = 10 };
        foreach (var width in new[] { GridLength.Auto, GridLength.Auto, GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto }) head.ColumnDefinitions.Add(new ColumnDefinition { Width = width });
        void Put(FrameworkElement part, int column)
        {
            part.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(part, column);
            head.Children.Add(part);
        }
        // Words to select would take the click that opens the line.
        var name = KyNotes.Words(title, "BodyStrongTextBlockStyle");
        name.IsTextSelectionEnabled = false;
        Put(name, 0);
        if (day is { } at)
        {
            var date = KyNotes.Faint(KyNotes.Words(at.ToString("d MMMM yyyy"), "CaptionTextBlockStyle"));
            date.IsTextSelectionEnabled = false;
            Put(date, 1);
        }
        if (mark.Length > 0) Put(KyNotes.Pill(mark, strong), 2);
        var arrow = new FontIcon { Glyph = "\uE70D", FontSize = 12 };
        Put(arrow, 4);

        var inside = new Border { Padding = new Thickness(16, 4, 16, 16), Visibility = Visibility.Collapsed };
        var button = new Button
        {
            Style = Application.Current.Resources["SubtleButton"] as Style, Content = head, Padding = new Thickness(16, 12, 16, 12), CornerRadius = new CornerRadius(4),
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch, Foreground = Theme.Brush("TextFillColorPrimaryBrush"),
        };
        void Show(bool open)
        {
            if (open) inside.Child ??= fill();
            inside.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
            arrow.Glyph = open ? "\uE70E" : "\uE70D";
            AutomationProperties.SetName(button, $"{title}{(mark.Length > 0 ? ", " + mark : "")}, what's new, {(open ? "open" : "closed")}");
        }
        button.Click += (_, _) =>
        {
            var open = inside.Visibility != Visibility.Visible;
            if (open) Open.Add(key);
            else Open.Remove(key);
            Show(open);
        };
        Show(Open.Contains(key));
        return new Border
        {
            Style = Application.Current.Resources["Card"] as Style, Padding = new Thickness(0), CornerRadius = new CornerRadius(4), Tag = title,
            Child = new StackPanel { Children = { button, inside } },
        };
    }

    private static HyperlinkButton More(Action act)
    {
        var more = new HyperlinkButton { Content = "Show older versions" };
        more.Click += (_, _) => act();
        return more;
    }

    /// <summary>For the self-test: opens every line; how many there are.</summary>
    public static int Unfold(StackPanel list)
    {
        var folds = list.Children.OfType<Border>().ToList();
        foreach (var fold in folds)
            if (fold.Child is StackPanel { Children: [Button button, Border { Visibility: Visibility.Collapsed }] })
                (Microsoft.UI.Xaml.Automation.Peers.FrameworkElementAutomationPeer.CreatePeerForElement(button) as Microsoft.UI.Xaml.Automation.Provider.IInvokeProvider)?.Invoke();
        return folds.Count;
    }

    // ---- the texts ----

    internal static IReadOnlyList<Part> Parse(string changelog)
    {
        var parts = new List<Part>();
        List<(string, IReadOnlyList<string>)>? sections = null;
        List<string>? lines = null;
        foreach (var line in changelog.Split('\n').Select(line => line.Trim()))
        {
            if (line.StartsWith("## ", StringComparison.Ordinal))
            {
                parts.Add(new Part(line[3..].Split(' ')[0], sections = []));
                lines = null;
            }
            else if (sections is null) continue;
            else if (line.StartsWith("### ", StringComparison.Ordinal)) sections.Add((line[4..], lines = []));
            else if (line.StartsWith("- ", StringComparison.Ordinal))
            {
                if (lines is null) sections.Add(("", lines = []));
                lines.Add(line[2..]);
            }
        }
        return parts;
    }

    private static IReadOnlyList<Part> Changelog()
    {
        try { return Parse(File.ReadAllText(In("kyopuz-versions.md"))); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return []; }
    }

    private static List<JsonElement> History()
    {
        try
        {
            using var all = JsonDocument.Parse(File.ReadAllText(In("kopuz-versions.json")));
            return all.RootElement.ValueKind == JsonValueKind.Array ? [.. all.RootElement.EnumerateArray().Select(note => note.Clone())] : [];
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return []; }
    }

    private static (string Ours, string Kopuz) Halves(string id) => id.Split('+', 2) is [var ours, var kopuz] ? (ours, kopuz) : (id, "");

    /// <summary>Versions in the order of their numbers; a test version comes before the finished one.</summary>
    internal readonly record struct Order(int A, int B, int C, bool Done, int Test) : IComparable<Order>
    {
        public static Order Of(string version)
        {
            var halves = version.Split('-', 2);
            var numbers = halves[0].Split('.');
            int At(int at) => at < numbers.Length && int.TryParse(numbers[at], out var number) ? number : 0;
            return new Order(At(0), At(1), At(2), halves.Length == 1, halves.Length > 1 && int.TryParse(halves[1].Split('.')[^1], out var test) ? test : 0);
        }

        public int CompareTo(Order other) => (A, B, C, Done, Test).CompareTo((other.A, other.B, other.C, other.Done, other.Test));
    }
}
