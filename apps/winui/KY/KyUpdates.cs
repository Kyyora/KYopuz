using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Kopuz.Pages;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Kopuz.KY;

/// <summary>
/// The two updaters: one brings a newer Kopuz, the other a newer KYopuz. A page in Settings and a notice when there is
/// something new. All the work is done by the helper that started the app (kyopuz/helper); here is only its face.
/// </summary>
internal static class KyUpdates
{
    private enum Step { Idle, Checking, Working }

    private enum Way { Ask, Auto, Off }

    /// <summary>A version is a pair: our number and the Kopuz it is made from.</summary>
    private sealed record Pair(string Id, string Ours, string Kopuz, IReadOnlyList<string> NewsOurs, IReadOnlyList<string> NewsKopuz, long Size = 0, bool Together = false, JsonElement Notes = default)
    {
        public string Name => $"KYopuz {KyVersion.Ours(Ours)} on Kopuz {KyVersion.Kopuz(Kopuz)}";
    }

    /// <summary>One of the two updaters.</summary>
    private sealed class Half(string key, string name, string glyph)
    {
        public readonly string Key = key, Name = name, Glyph = glyph;
        public Pair? Next;
        public Way Way = Way.Ask;
        public string Version(Pair of) => this == Mine ? KyVersion.Ours(of.Ours) : KyVersion.Kopuz(of.Kopuz);

    }

    private static readonly Half Mine = new("kyopuz", "KYopuz", "\uE734"), Theirs = new("kopuz", "Kopuz", "\uE8D6");
    private static readonly Half[] Halves = [Mine, Theirs];

    private static readonly string? Program = Given("KYOPUZ_PROGRAM");
    private static readonly string? Home = Given("KYOPUZ_HOME");
    private static readonly string WaysPath = Path.Combine(App.SettingsPath, "updates.json");

    private static Step _step;
    private static string _doing = "", _getting = "";
    private static double? _share;
    private static string? _failed;
    private static DateTime? _checked;
    /// <summary>What runs, what starts next time, and what ran before.</summary>
    private static Pair? _now = Own(), _ready, _previous;
    /// <summary>The newest of both halves at once, and all there are.</summary>
    private static Pair? _newest;
    private static IReadOnlyList<KyVersions.Build> _all = [];
    private static string _waiting = "", _told = "";
    private static bool _noticed;
    private static DispatcherQueueTimer? _timer;

    private static event Action? Changed;

    private static string? Given(string name) => (AppContext.GetData(name) ?? Environment.GetEnvironmentVariable(name)) as string is { Length: > 0 } value ? value : null;

    internal static bool Here => Program is not null && File.Exists(Program);

    // ---- In the background ----

    /// <summary>Once the window is up: a first look after a while, then every six hours.</summary>
    public static void Begin(DispatcherQueue queue)
    {
        if (!Here || _timer is not null) return;
        ReadWays();
        _timer = queue.CreateTimer();
        _timer.Interval = TimeSpan.FromSeconds(20);
        _timer.Tick += async (timer, _) =>
        {
            timer.Interval = TimeSpan.FromHours(6);
            if (_step is Step.Idle) await LookAsync();
        };
        _timer.Start();
    }

    /// <summary>The look nobody asked for: brings what may come by itself, and speaks up once about the rest.</summary>
    private static async Task LookAsync()
    {
        if (Halves.All(half => half.Way == Way.Off)) return;
        await CheckAsync(quiet: true);
        foreach (var half in Halves)
            if (half is { Way: Way.Auto, Next: not null }) await UpdateAsync(half);
        if (_ready is { } ready)
        {
            Tell(ready.Id, $"{ready.Name} is ready. It opens the next time you start.", "Restart now", () => Restart());
            return;
        }
        var asks = Halves.Where(half => half is { Way: Way.Ask, Next: not null }).ToList();
        if (asks.Count > 0)
            Tell(string.Join(' ', asks.Select(half => half.Next!.Id)), $"There is a new {string.Join(" and a new ", asks.Select(half => half.Name))}.", "See what's new", Show);
    }

    private static void Show() => SettingsPage.KyShow("Updates");

    private static void Tell(string about, string text, string button, Action act)
    {
        if (about == _told) return;
        _told = about;
        Session.Notify(text, InfoBarSeverity.Informational, button, act, persistent: true);
    }

    private static async Task CheckAsync(bool quiet)
    {
        Go(Step.Checking);
        var failed = "";
        try
        {
            using var answer = JsonDocument.Parse(await RunAsync(null, "check"));
            Read(answer.RootElement);
            failed = Text(answer.RootElement, "error");
            if (failed.Length == 0) _checked = DateTime.Now;
        }
        catch (Exception error)
        {
            failed = error.Message;
        }
        _failed = failed.Length > 0 && !quiet ? "Couldn't look for updates: " + failed : null;
        Go(Step.Idle);
    }

    private static void Read(JsonElement answer)
    {
        var status = answer.GetProperty("status");
        var here = Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory);
        var installed = List(status, "installed").Select(app => (Dir: Text(app, "dir"), Pair: Read(Child(app, "info"), Text(app, "id")))).ToList();
        Pair? Find(string id) => installed.FirstOrDefault(app => app.Pair.Id == id).Pair;
        _all = [.. List(answer, "all").Select(one => new KyVersions.Build(Text(one, "id"), Text(one, "ours"), Text(one, "kopuz"),
            DateTime.TryParse(Text(one, "published"), CultureInfo.InvariantCulture, DateTimeStyles.None, out var day) ? day : null,
            Child(one, "fits").ValueKind == JsonValueKind.True, [.. List(one, "news").Select(line => line.GetString() ?? "")]))];
        _newest = Child(answer, "newest") is { ValueKind: JsonValueKind.Object } top ? Read(Child(top, "info"), Text(top, "id")) with { Size = Number(top, "size") } : null;
        var next = Find(Text(status, "current"));
        _now = installed.FirstOrDefault(app => string.Equals(Path.TrimEndingDirectorySeparator(app.Dir), here, StringComparison.OrdinalIgnoreCase)).Pair ?? next;
        _ready = next is not null && next.Id != _now?.Id ? next : null;
        _previous = Find(Text(status, "previous"));
        foreach (var half in Halves)
            half.Next = Child(Child(answer, half.Key), "next") is { ValueKind: JsonValueKind.Object } offer
                ? Read(Child(offer, "info"), Text(offer, "id")) with { Size = Number(offer, "size"), Together = Child(offer, "together").ValueKind == JsonValueKind.True }
                : null;
        _waiting = Text(Child(answer, "kopuz"), "waiting");
        if (_noticed || Child(status, "notice") is not { ValueKind: JsonValueKind.Object } notice) return;
        _noticed = true;
        Session.Notify(Text(notice, "kind") == "went-back"
            ? "The new version did not start on this PC, so the one before it is back. Nothing was lost."
            : "The last start failed, so this one runs without Lyrics+.", InfoBarSeverity.Warning, "Updates", Show, persistent: true);
    }

    /// <summary>What this app is, from the file beside it: known without the helper and without the internet.</summary>
    private static Pair? Own()
    {
        try
        {
            using var info = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "ky-app.json")));
            return Read(info.RootElement, $"{Text(info.RootElement, "ours")}+{Text(info.RootElement, "kopuz")}");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    private static Pair Read(JsonElement info, string id)
    {
        IReadOnlyList<string> Lines(string of) => List(Child(info, "news"), of).Select(line => line.GetString() ?? "").ToList();
        var notes = Child(Child(info, "news"), "notes");
        return new Pair(id, Text(info, "ours"), Text(info, "kopuz"), Lines("ours"), Lines("kopuz"), Notes: notes.ValueKind == JsonValueKind.Array ? notes.Clone() : default);
    }

    // ---- What the buttons do ----

    private static Task UpdateAsync(Half half) => half.Next is { } next ? GetAsync(next.Id, next.Name) : Task.CompletedTask;

    /// <summary>One from the list. An older one is a step back, so it is asked about.</summary>
    private static async Task PickAsync(KyVersions.Build pick)
    {
        var name = $"KYopuz {KyVersion.Ours(pick.Ours)} on Kopuz {KyVersion.Kopuz(pick.Kopuz)}";
        if (!await Dialogs.ConfirmAsync("Use this version?", $"{name} is fetched now and opens the next time you start. A copy of your library is saved first, and the version you have now stays on this PC.", "Use it")) return;
        await GetAsync(pick.Id, name);
    }

    private static async Task GetAsync(string id, string name)
    {
        if (_step != Step.Idle) return;
        (_failed, _getting, _doing, _share) = (null, name, "Downloading", null);
        string? wrong = null;
        Go(Step.Working);
        try
        {
            await RunAsync(line =>
            {
                switch (Text(line, "step"))
                {
                    case "download":
                        var total = Number(line, "total");
                        _share = total > 0 ? (double)Number(line, "done") / total : null;
                        break;
                    case "unpack": (_doing, _share) = ("Unpacking", null); break;
                    case "backup": (_doing, _share) = ("Saving a copy of your library", null); break;
                    case "fail": wrong = "The update stopped: " + Text(line, "why"); break;
                }
                Changed?.Invoke();
            }, "update", "--id", id);
        }
        catch (Exception error)
        {
            wrong ??= "The update stopped: " + error.Message;
        }
        _share = null;
        // Says what is ready now, and whether the other half still has something of its own.
        await CheckAsync(quiet: true);
        if (wrong is null) return;
        _failed = wrong;
        Changed?.Invoke();
    }

    private static async Task BackAsync()
    {
        if (_previous is not { } before) return;
        if (!await Dialogs.ConfirmAsync("Go back to the version before?", $"The app closes and opens again as {before.Name}. You can update again whenever you like.", "Go back")) return;
        try
        {
            using var answer = JsonDocument.Parse(await RunAsync(null, "back"));
            switch (Text(answer.RootElement, "step"))
            {
                case "went-back": Restart(); return;
                case "needs-library":
                    if (await Dialogs.ConfirmAsync("Your library goes back too",
                        $"The version before can't read the library as it is now. It gets the copy saved on {Day(Text(answer.RootElement, "backup_date"))}; what you played, liked or added since then is lost.",
                        "Go back anyway", destructive: true)) Restart("--back-library");
                    return;
                default: _failed = "Couldn't go back: " + Text(answer.RootElement, "why"); break;
            }
        }
        catch (Exception error)
        {
            _failed = "Couldn't go back: " + error.Message;
        }
        Changed?.Invoke();
    }

    private static string Day(string iso) => DateTime.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var at) ? $"{at.ToLocalTime():f}" : iso;

    /// <summary>Closes the app and has the helper open it again. False when this start did not come from it.</summary>
    public static bool Restart(params string[] more)
    {
        if (!Here) return false;
        try
        {
            using var started = Start(["restart", "--pid", Environment.ProcessId.ToString(CultureInfo.InvariantCulture), .. more]);
        }
        catch (Exception error)
        {
            WindowLog.Write($"ky restart: {error}");
            return false;
        }
        Leave();
        return true;
    }

    /// <summary>Pauses first: the service writes down where the song is, and the next start goes on from there.</summary>
    private static async void Leave()
    {
        try
        {
            if (Session.Daemon.Playing)
            {
                Session.Daemon.Pause();
                await Task.Delay(400);
            }
        }
        finally
        {
            Session.Window.QuitForUpdate();
        }
    }

    private static Process Start(params string[] words)
    {
        var start = new ProcessStartInfo(Program!) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8 };
        if (Home is not null)
        {
            start.ArgumentList.Add("--home");
            start.ArgumentList.Add(Home);
        }
        foreach (var word in words) start.ArgumentList.Add(word);
        return Process.Start(start) ?? throw new InvalidOperationException("the helper did not start");
    }

    /// <summary>Runs the helper and gives back all it said, each line also on its own as it comes.</summary>
    internal static async Task<string> RunAsync(Action<JsonElement>? each, params string[] words)
    {
        using var program = Start(words);
        var said = new StringBuilder();
        while (await program.StandardOutput.ReadLineAsync() is { } line)
        {
            said.AppendLine(line);
            if (each is null || !line.StartsWith('{')) continue;
            using var step = JsonDocument.Parse(line);
            each(step.RootElement);
        }
        await program.WaitForExitAsync();
        return said.ToString();
    }

    private static void Go(Step step)
    {
        _step = step;
        Changed?.Invoke();
    }

    // ---- How each may come ----

    private static void ReadWays()
    {
        try
        {
            using var saved = JsonDocument.Parse(File.ReadAllText(WaysPath));
            foreach (var half in Halves)
                if (Enum.TryParse<Way>(Text(saved.RootElement, half.Key), out var way)) half.Way = way;
        }
        catch (Exception error) when (error is IOException or JsonException or UnauthorizedAccessException) { }   // none saved: ask
    }

    private static void SaveWays()
    {
        try
        {
            Directory.CreateDirectory(App.SettingsPath);
            File.WriteAllText(WaysPath, $$"""{"{{Mine.Key}}":"{{Mine.Way}}","{{Theirs.Key}}":"{{Theirs.Way}}"}""");
        }
        catch (Exception error)
        {
            WindowLog.Write($"ky updates: {error.Message}");
        }
    }

    private static JsonElement Child(JsonElement of, string name) => of.ValueKind == JsonValueKind.Object && of.TryGetProperty(name, out var found) ? found : default;

    private static string Text(JsonElement of, string name) => Child(of, name) is { ValueKind: JsonValueKind.String } text ? text.GetString() ?? "" : "";

    private static long Number(JsonElement of, string name) => Child(of, name) is { ValueKind: JsonValueKind.Number } number && number.TryGetInt64(out var value) ? value : 0;

    private static IEnumerable<JsonElement> List(JsonElement of, string name) => Child(of, name) is { ValueKind: JsonValueKind.Array } list ? list.EnumerateArray() : [];

    // ---- The page ----

    /// <summary>One more tab at the end of the app's own.</summary>
    public static void Tab(SelectorBar tabs) => tabs.Items.Add(new SelectorBarItem { Text = "Updates", Tag = "Updates" });

    /// <summary>The page's sections, built like the app's own settings and kept up to date while they are on screen.</summary>
    public static void Fill(StackPanel body)
    {
        ReadWays();
        var show = new List<Action>();
        Header(body, "Updates");

        var restart = new Button { Content = "Restart now", MinWidth = 120, Style = Application.Current.Resources["AccentButtonStyle"] as Style };
        restart.Click += (_, _) => Restart();
        var ready = Card(body, "\uE777", restart);
        show.Add(() =>
        {
            ready.Visibility = _ready is null ? Visibility.Collapsed : Visibility.Visible;
            restart.IsEnabled = _step != Step.Working;
            if (_ready is { } next) Say(ready, "Ready for you: " + next.Name, "Restart to use it. The version you have now is kept, and so is a copy of your library.");
        });

        // One place that says where one stands, with one button for all of it.
        var bar = new ProgressBar { Width = 140, VerticalAlignment = VerticalAlignment.Center };
        var act = new Button { Content = "Update", MinWidth = 120, Style = Application.Current.Resources["AccentButtonStyle"] as Style };
        act.Click += async (_, _) => { if (_newest is { } newest) await GetAsync(newest.Id, newest.Name); };
        var look = new Button { Content = "Check now", MinWidth = 120 };
        look.Click += async (_, _) => await CheckAsync(quiet: false);
        var state = Card(body, "\uE895", new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, Children = { bar, act, look } });
        show.Add(() =>
        {
            var working = _step == Step.Working;
            var have = _ready ?? _now;
            var mine = have is null ? "" : have.Name;
            var when = _checked is { } at ? $"Checked {(at.Date == DateTime.Today ? "today" : $"{at:M}")} at {at:t}." : "";
            var (title, note) = !Here ? (mine.Length > 0 ? "You have " + mine : "Updates are off", "This start did not come from KYopuz's own icon, which does the updating. Open it from there.")
                : working ? ("Getting " + _getting, _doing + (_share is { } share ? $" · {share * 100:0} %" : "…") + " You can go on listening.")
                : _step == Step.Checking ? ("Looking for updates…", mine.Length > 0 ? "You have " + mine : "")
                : _newest is { } newest ? ($"{Fresh(have, newest)} out", Parts(mine.Length > 0 ? "You have " + mine : "", newest.Size > 0 ? $"{newest.Size / 1048576.0:0} MB" : ""))
                : _checked is not null ? ("You have the newest version", Parts(mine, when)) : (mine.Length > 0 ? "You have " + mine : "Not checked yet", "KYopuz looks for updates by itself every six hours.");
            Say(state, title, _failed ?? note);
            act.Visibility = Here && _newest is not null && !working ? Visibility.Visible : Visibility.Collapsed;
            act.IsEnabled = _step == Step.Idle;
            look.Visibility = working ? Visibility.Collapsed : Visibility.Visible;
            look.IsEnabled = Here && _step == Step.Idle;
            bar.Visibility = working ? Visibility.Visible : Visibility.Collapsed;
            bar.IsIndeterminate = _share is null;
            bar.Value = (_share ?? 0) * 100;
        });
        foreach (var half in Halves) show.Add(Updater(body, half));

        // Built again only when what they show has changed.
        void Versions(string head, Func<string> about, Action<StackPanel> fill)
        {
            Header(body, head);
            var list = new StackPanel { Spacing = 6, Tag = head };
            body.Children.Add(list);
            string? drawn = null;
            show.Add(() =>
            {
                if (about() is var now && now == drawn) return;
                drawn = now;
                fill(list);
            });
        }
        Versions("All versions of KYopuz", () => $"{_now?.Id} {_ready?.Id} {_all.Count} {_step}",
            list => KyVersions.Ours(list, _now?.Id ?? "", _ready?.Id ?? "", _all, Here && _step == Step.Idle, PickAsync));
        Versions("All versions of Kopuz", () => $"{_now?.Id} {_newest?.Id}", list =>
        {
            var next = _newest is { } newest && newest.Kopuz != _now?.Kopuz ? newest : null;
            KyVersions.Kopuz(list, _now?.Kopuz ?? "", next?.Kopuz ?? "", (next ?? _now)?.NewsKopuz ?? [], (next ?? _now)?.Notes ?? default);
        });

        Header(body, "If a new version gives you trouble");
        var back = new Button { Content = "Go back…", MinWidth = 120 };
        back.Click += async (_, _) => await BackAsync();
        var before = Card(body, "\uE81C", back);
        show.Add(() =>
        {
            Say(before, "Go back to the version before", _previous is { } old
                ? $"{old.Name}, kept on this PC."
                : "There is none yet. From the first update on, the version before is always kept.");
            back.IsEnabled = Here && _previous is not null && _step == Step.Idle;
        });

        void Show()
        {
            foreach (var part in show) part();
        }
        Show();
        // The page is built anew each time it shows; what is off the screen stops listening.
        look.Loaded += (_, _) =>
        {
            Changed -= Show;
            Changed += Show;
            Show();
            if (Here && _checked is null && _step == Step.Idle) _ = CheckAsync(quiet: false);
        };
        look.Unloaded += (_, _) => Changed -= Show;
    }

    /// <summary>"KYopuz 1.0 beta 3 and Kopuz 1.4 (28 Dec) are", of which only the new ones.</summary>
    private static string Fresh(Pair? have, Pair newest)
    {
        var names = Halves.Where(half => have is null || half.Version(newest) != half.Version(have)).Select(half => $"{half.Name} {half.Version(newest)}").ToList();
        return names.Count > 1 ? string.Join(" and ", names) + " are" : (names.FirstOrDefault() ?? newest.Name) + " is";
    }

    /// <summary>One of the two halves: which one it is, how it may come, and itself alone when that can be had.</summary>
    private static Action Updater(StackPanel body, Half half)
    {
        var act = new Button { Content = "Only this one", MinWidth = 120 };
        act.Click += async (_, _) => await UpdateAsync(half);
        var way = new ComboBox { MinWidth = 150, ItemsSource = new[] { "Ask me first", "Update by itself", "Don't look" }, SelectedIndex = (int)half.Way };
        way.SelectionChanged += (_, _) =>
        {
            if (way.SelectedIndex < 0 || (Way)way.SelectedIndex == half.Way) return;
            half.Way = (Way)way.SelectedIndex;
            SaveWays();
        };
        var card = Card(body, half.Glyph, new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, Children = { act, way } });
        var what = half == Mine ? "The looks, Lyrics+ and the updates. Lyrics+ is part of it and updates with it." : "The player underneath, made by the Kopuz team.";
        return () =>
        {
            var now = _ready ?? _now;
            // The button at the top brings the newest of both; here only what is something else.
            var alone = half.Next is { Together: false } next && next.Id != _newest?.Id ? next : null;
            Say(card, now is null ? half.Name : $"{half.Name} {half.Version(now)}",
                alone is not null ? $"{half.Version(alone)} is out and can come without the other."
                : half == Theirs && _waiting.Length > 0 ? $"Kopuz {KyVersion.Kopuz(_waiting)} is out, but it changed something KYopuz builds on. It comes as soon as that is fitted; yours goes on working."
                : what);
            act.Visibility = alone is not null && _step != Step.Working ? Visibility.Visible : Visibility.Collapsed;
            act.IsEnabled = Here && _step == Step.Idle;
            way.IsEnabled = Here;
        };
    }

    private static string Parts(params string[] parts) => string.Join(" · ", parts.Where(part => part.Length > 0));

    private static void Header(StackPanel body, string text) =>
        body.Children.Add(new TextBlock { Text = text, Style = Application.Current.Resources["BodyStrongTextBlockStyle"] as Style, Margin = new Thickness(0, 28, 0, 8), Tag = "section-header" });

    /// <summary>A card as the app's settings draw them, so that the Kopuz look dresses it the same.</summary>
    internal static Border Card(StackPanel body, string glyph, FrameworkElement? control)
    {
        var grid = new Grid { ColumnSpacing = 16, MinHeight = 44 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition());
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.Children.Add(new FontIcon { Glyph = glyph, FontSize = 20, VerticalAlignment = VerticalAlignment.Center });
        var words = new StackPanel
        {
            VerticalAlignment = VerticalAlignment.Center, Spacing = 2,
            Children =
            {
                UiText.Skip(new TextBlock { TextWrapping = TextWrapping.Wrap }),
                UiText.Skip(new TextBlock
                {
                    Style = Application.Current.Resources["CaptionTextBlockStyle"] as Style, TextWrapping = TextWrapping.Wrap,
                    Foreground = global::Kopuz.Theme.Brush("TextFillColorSecondaryBrush"),
                }),
            },
        };
        Grid.SetColumn(words, 1);
        grid.Children.Add(words);
        if (control is not null)
        {
            control.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(control, 2);
            grid.Children.Add(control);
        }
        var card = new Border { Style = Application.Current.Resources["Card"] as Style, Padding = new Thickness(16, 12, 16, 12), CornerRadius = new CornerRadius(4), Child = grid, Tag = "" };
        body.Children.Add(card);
        return card;
    }

    internal static void Say(Border card, string title, string note)
    {
        card.Tag = $"{title} {note}";
        if ((card.Child as Grid)?.Children.OfType<StackPanel>().FirstOrDefault(panel => panel.Children.FirstOrDefault() is TextBlock) is not { } words) return;
        ((TextBlock)words.Children[0]).Text = title;
        ((TextBlock)words.Children[1]).Text = note;
    }
}
