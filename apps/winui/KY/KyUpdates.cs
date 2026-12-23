using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Kopuz.Pages;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Kopuz.KY;

/// <summary>
/// Updates of this app and of KYopuz with Lyrics+: a page in Settings, and a notice when there is something new. All
/// the work is done by the KYopuz program that started the app (`kmh winui …`); here is only its face.
/// </summary>
internal static class KyUpdates
{
    private enum Step { Idle, Checking, Working, Ready }

    /// <summary>One version: its number, the Kopuz nightly it is made from, and what is new in it.</summary>
    private sealed record Version(string Build, string Base, IReadOnlyList<string> Kopuz, IReadOnlyList<string> Ours)
    {
        /// <summary>The first one was put there by hand and has no number.</summary>
        public string Name => Build == "flat" ? "The first version" : $"Version {Build}";
    }

    private static readonly string? Program = Given("KYOPUZ_KMH");
    private static readonly string? Home = Given("KYOPUZ_HOME");

    private static Step _step;
    private static string _doing = "";
    private static double? _share;
    private static string? _failed;
    private static DateTime? _checked;
    private static Version? _current, _previous, _newest;
    private static string _mod = "", _modNext = "", _modReady = "", _held = "";
    private static long _size;
    private static string? _told;
    private static DispatcherQueueTimer? _timer;

    private static event Action? Changed;

    private static string? Given(string name) => (AppContext.GetData(name) ?? Environment.GetEnvironmentVariable(name)) as string is { Length: > 0 } value ? value : null;

    private static bool Here => Program is not null && File.Exists(Program);

    private static bool New => _newest is not null || _modNext.Length > 0;

    // ---- In the background ----

    /// <summary>Once the window is up: a first look after a while, then every six hours.</summary>
    public static void Begin(DispatcherQueue queue)
    {
        if (!Here || _timer is not null) return;
        _timer = queue.CreateTimer();
        _timer.Interval = TimeSpan.FromSeconds(20);
        _timer.Tick += async (timer, _) =>
        {
            timer.Interval = TimeSpan.FromHours(6);
            if (_step is Step.Idle) await CheckAsync(quiet: true);
        };
        _timer.Start();
    }

    private static async Task CheckAsync(bool quiet)
    {
        Go(Step.Checking);
        var failed = "";
        try
        {
            var said = await RunAsync(null, "check", "--json");
            using var answer = JsonDocument.Parse(said);
            Read(answer.RootElement, out failed);
            _checked = DateTime.Now;
        }
        catch (Exception error)
        {
            failed = error.Message;
        }
        _failed = failed.Length > 0 && !quiet ? "Couldn't look for a new version: " + failed : null;
        Go(Step.Idle);
        if (!quiet || !New || (_newest?.Build ?? _modNext) == _told) return;
        _told = _newest?.Build ?? _modNext;
        Session.Notify("A new version of Kopuz is ready for you.", InfoBarSeverity.Informational, "See what's new", () => SettingsPage.KyShow("Updates"), persistent: true);
    }

    private static void Read(JsonElement answer, out string failed)
    {
        var status = answer.GetProperty("status");
        var installed = List(status, "installed").Select(app => Read(Child(app, "info"), Text(app, "build"))).ToList();
        _current = installed.FirstOrDefault(app => app.Build == Text(status, "current"));
        _previous = installed.FirstOrDefault(app => app.Build == Text(status, "previous"));
        _newest = null;
        _size = 0;
        var app = Child(answer, "app");
        failed = Text(app, "error");
        _held = Text(Child(app, "held"), "nightly");
        if (Child(app, "newest") is { ValueKind: JsonValueKind.Object } newest && Later(Text(newest, "build"), _current?.Build ?? ""))
        {
            _newest = Notes(Text(newest, "build"), Text(newest, "body"));
            _size = newest.TryGetProperty("size", out var size) && size.TryGetInt64(out var bytes) ? bytes : 0;
        }
        var mod = Child(answer, "kyopuz");
        _mod = Text(mod, "current");
        _modNext = Text(mod, "newer") is var next && next != _modReady ? next : "";
        if (Child(status, "notice") is { ValueKind: JsonValueKind.Object } notice && Text(notice, "kind") is var kind && _told is null)
        {
            _told = "";
            Session.Notify(kind == "went-back"
                ? "The new version of Kopuz did not start on this PC, so the one before it is back. Nothing was lost."
                : "The last start of Kopuz failed, so this one runs without Lyrics+.", InfoBarSeverity.Warning, "Updates", () => SettingsPage.KyShow("Updates"), persistent: true);
        }
    }

    private static Version Read(JsonElement info, string build) => new(build, Text(info, "base"),
        List(info, "kopuz").Select(line => line.GetString() ?? "").ToList(), List(info, "ours").Select(line => line.GetString() ?? "").ToList());

    /// <summary>A release's text: "base: …", then the lines under "## Kopuz" and "## KYopuz".</summary>
    private static Version Notes(string build, string text)
    {
        var from = "";
        List<string> kopuz = [], ours = [], into = kopuz;
        foreach (var line in text.Split('\n').Select(line => line.Trim()))
        {
            if (line.StartsWith("base:", StringComparison.OrdinalIgnoreCase)) from = line[5..].Trim();
            else if (line.StartsWith('#')) into = line.Contains("KYopuz", StringComparison.Ordinal) ? ours : kopuz;
            else if (line.StartsWith("- ", StringComparison.Ordinal)) into.Add(line[2..]);
        }
        return new Version(build, from, kopuz, ours);
    }

    /// <summary>Builds are a day and a count, as in 20261223.1.</summary>
    private static bool Later(string build, string than) => Number(build).CompareTo(Number(than)) > 0;

    private static (long Day, long Count) Number(string build)
    {
        var parts = build.Split('.');
        return (long.TryParse(parts[0], out var day) ? day : 0, parts.Length > 1 && long.TryParse(parts[1], out var count) ? count : 0);
    }

    // ---- What the buttons do ----

    private static async Task UpdateAsync()
    {
        _failed = null;
        _doing = "Downloading the new version";
        Go(Step.Working);
        var ready = false;
        try
        {
            await RunAsync(line =>
            {
                switch (Text(line, "step"))
                {
                    case "download":
                        var total = line.GetProperty("total").GetDouble();
                        _share = total > 0 ? line.GetProperty("done").GetDouble() / total : null;
                        break;
                    case "unpack": (_doing, _share) = ("Unpacking it", null); break;
                    case "backup": (_doing, _share) = ("Saving a copy of your library", null); break;
                    case "ready": ready = true; break;
                    case "ready-kyopuz":
                        ready = true;
                        _modReady = Text(line, "version");
                        break;
                    case "fail": _failed = "The update stopped: " + Text(line, "why"); break;
                }
                Changed?.Invoke();
            }, "update", "--json");
        }
        catch (Exception error)
        {
            _failed ??= "The update stopped: " + error.Message;
        }
        _share = null;
        Go(ready ? Step.Ready : Step.Idle);
    }

    private static async Task BackAsync()
    {
        if (_previous is not { } before) return;
        if (!await Dialogs.ConfirmAsync("Go back to the version before?", $"Kopuz closes and opens again as {before.Name.ToLowerInvariant()}. You can update again whenever you like.", "Go back")) return;
        try
        {
            using var answer = JsonDocument.Parse(await RunAsync(null, "back", "--json"));
            switch (Text(answer.RootElement, "step"))
            {
                case "went-back": Restart(); return;
                case "needs-library":
                    if (await Dialogs.ConfirmAsync("Your library goes back too",
                        $"The version before can't read the library as it is now. It gets the copy saved on {Text(answer.RootElement, "backup_date")}; what you played, liked or added since then is lost.",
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

    /// <summary>Closes the app and has KYopuz open it again. False when this start did not come from KYopuz.</summary>
    public static bool Restart(params string[] more)
    {
        if (!Here) return false;
        List<string> words = ["restart", "--pid", Environment.ProcessId.ToString(), .. more];
        if (_modReady.Length > 0) words.AddRange(["--kyopuz", _modReady]);
        try
        {
            using var started = Start([.. words]);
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
        start.ArgumentList.Add("winui");
        foreach (var word in words) start.ArgumentList.Add(word);
        return Process.Start(start) ?? throw new InvalidOperationException("KYopuz did not start");
    }

    /// <summary>Runs KYopuz and gives back all it said, each line also on its own as it comes.</summary>
    private static async Task<string> RunAsync(Action<JsonElement>? each, params string[] words)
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

    private static JsonElement Child(JsonElement of, string name) => of.ValueKind == JsonValueKind.Object && of.TryGetProperty(name, out var found) ? found : default;

    private static string Text(JsonElement of, string name) => Child(of, name) is { ValueKind: JsonValueKind.String } text ? text.GetString() ?? "" : "";

    private static IEnumerable<JsonElement> List(JsonElement of, string name) => Child(of, name) is { ValueKind: JsonValueKind.Array } list ? list.EnumerateArray() : [];

    // ---- The page ----

    /// <summary>One more tab at the end of the app's own.</summary>
    public static void Tab(SelectorBar tabs) => tabs.Items.Add(new SelectorBarItem { Text = "Updates", Tag = "Updates" });

    /// <summary>The page's sections, built like the app's own settings and kept up to date while they are on screen.</summary>
    public static void Fill(StackPanel body)
    {
        var bar = new ProgressBar { Width = 160, VerticalAlignment = VerticalAlignment.Center };
        var act = new Button { MinWidth = 120 };
        var back = new Button { Content = "Go back…", MinWidth = 120 };
        act.Click += async (_, _) =>
        {
            if (_step == Step.Ready) Restart();
            else if (New) await UpdateAsync();
            else await CheckAsync(quiet: false);
        };
        back.Click += async (_, _) => await BackAsync();

        Header(body, "Updates");
        var state = Card(body, "\uE895", new StackPanel { Orientation = Orientation.Horizontal, Spacing = 16, Children = { bar, act } });
        var before = Card(body, "\uE81C", back);
        Header(body, "What's new");
        var kopuz = Card(body, "\uE8D6", null);
        var ours = Card(body, "\uE734", null);
        Header(body, "Installed");
        var app = Card(body, "\uE946", null);
        var mod = Card(body, "\uE8BD", null);

        void Show()
        {
            var shown = _newest ?? _current;
            var busy = _step is Step.Checking or Step.Working;
            Say(state, _step switch
            {
                _ when !Here => "Updates are off",
                Step.Checking => "Looking for a new version…",
                Step.Working => _doing + (_share is { } share ? $" · {share * 100:0} %" : "…"),
                Step.Ready => "The new version is ready",
                _ when New => "There is a new version",
                _ => "You have the newest version",
            }, _failed ?? (!Here ? "This start did not come from KYopuz, which does the updating. Open Kopuz from its shortcut."
                : _step == Step.Ready ? "Restart Kopuz to use it. The version you have now is kept, and so is a copy of your library."
                : _step == Step.Working ? "You can go on listening."
                : _newest is not null ? Parts($"Version {_newest.Build}", _size > 0 ? $"{_size / 1048576.0:0} MB" : "", "built and tested before it got here")
                : _modNext.Length > 0 ? $"KYopuz and Lyrics+ {_modNext}"
                : _held.Length > 0 ? $"Kopuz {_held} is out, but it changed something KYopuz builds on, so it waits until that is fitted. Yours goes on working."
                : _checked is { } at ? $"Checked at {at:t}. Kopuz looks again by itself every six hours." : "Kopuz looks by itself every six hours."));
            act.Content = _step == Step.Ready ? "Restart now" : New ? "Update" : "Check now";
            if (_step == Step.Ready || New) act.Style = Application.Current.Resources["AccentButtonStyle"] as Style;
            else act.ClearValue(FrameworkElement.StyleProperty);
            act.IsEnabled = Here && !busy;
            bar.Visibility = busy ? Visibility.Visible : Visibility.Collapsed;
            bar.IsIndeterminate = _share is null;
            bar.Value = (_share ?? 0) * 100;
            Say(before, "Go back to the version before", _previous is { } old
                ? Parts(old.Name, old.Base.Length > 0 ? $"Kopuz {old.Base}" : "", "kept on this PC in case the new one gives you trouble")
                : "There is none yet. From the first update on, the version before is always kept.");
            back.IsEnabled = Here && _previous is not null && !busy;
            Say(kopuz, "From Kopuz", Lines(shown?.Kopuz));
            Say(ours, "From KYopuz", Lines(shown?.Ours));
            Say(app, "This app", _current is { } now ? Parts(now.Name, now.Base.Length > 0 ? $"made from Kopuz {now.Base}" : "") : "Not known yet");
            Say(mod, "KYopuz and Lyrics+", _mod.Length > 0 ? $"Version {_mod}" + (_modReady.Length > 0 ? $", {_modReady} after the next restart" : "") : "Not known yet");
        }
        Show();
        // The page is built anew each time it shows; what is off the screen stops listening.
        act.Loaded += (_, _) =>
        {
            Changed -= Show;
            Changed += Show;
            Show();
            if (Here && _checked is null && _step == Step.Idle) _ = CheckAsync(quiet: false);
        };
        act.Unloaded += (_, _) => Changed -= Show;
    }

    private static string Parts(params string[] parts) => string.Join(" · ", parts.Where(part => part.Length > 0));

    private static string Lines(IReadOnlyList<string>? lines) => lines is { Count: > 0 } ? string.Join("\n", lines.Select(line => "• " + line)) : "Nothing noted.";

    private static void Header(StackPanel body, string text) =>
        body.Children.Add(new TextBlock { Text = text, Style = Application.Current.Resources["BodyStrongTextBlockStyle"] as Style, Margin = new Thickness(0, 28, 0, 8), Tag = "section-header" });

    /// <summary>A card as the app's settings draw them, so that the Kopuz look dresses it the same.</summary>
    private static Border Card(StackPanel body, string glyph, FrameworkElement? control)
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

    private static void Say(Border card, string title, string note)
    {
        card.Tag = $"{title} {note}";
        if ((card.Child as Grid)?.Children.OfType<StackPanel>().FirstOrDefault(panel => panel.Children.FirstOrDefault() is TextBlock) is not { } words) return;
        ((TextBlock)words.Children[0]).Text = title;
        ((TextBlock)words.Children[1]).Text = note;
    }
}
