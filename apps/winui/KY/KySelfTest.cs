using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using Grpc.Core;
using Kopuz.Controls;
using Kopuz.Pages;
using Kopuz.V1;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using ArtistPage = Kopuz.Pages.ArtistPage;

namespace Kopuz.KY;

/// <summary>
/// The check a new build has to pass before anybody gets it: started with KYOPUZ_SELFTEST set to a file, the app goes
/// through all its pages by itself, writes what went wrong there and closes. KYOPUZ_SELFTEST_MUSIC names a folder of
/// songs for it; it is only ever run on a library of its own.
/// </summary>
internal static partial class KySelfTest
{
    private static readonly string? Report = Environment.GetEnvironmentVariable("KYOPUZ_SELFTEST");
    private static readonly List<string> Wrong = [];
    private static bool _begun;

    /// <summary>In a native build: what Windows was handed without a word about it (KyNative.cs).</summary>
    public static readonly HashSet<string> Missed = [];

    public static bool On => Report is { Length: > 0 };

    public static void Fail(string what)
    {
        if (On) lock (Wrong) Wrong.Add(what);
    }

    public static async void Begin(MainWindow window)
    {
        if (!On || _begun) return;
        _begun = true;
        var seen = new List<string>();
        var ms = new Dictionary<string, long>();
        var shown = new Dictionary<string, int[]>();
        // What had to be compiled on the way: next to nothing in a build that comes compiled.
        long[] Compiled() => [System.Runtime.JitInfo.GetCompiledMethodCount(), (long)System.Runtime.JitInfo.GetCompilationTime().TotalMilliseconds];
        long[][] compiled = [Compiled(), []];
        Application.Current.UnhandledException += (_, args) => Fail($"unhandled: {args.Message}");
        try
        {
            for (var wait = 0; wait < 60 && !Session.Daemon.Connected; wait++) await Task.Delay(500);
            if (!Session.Daemon.Connected) Fail("the service did not answer");
            await Task.Delay(1500);
            var song = await SongAsync();
            foreach (var (name, page, parameter) in Pages(song))
                await Step(name, async () =>
                {
                    // Until the page has been laid out and the app has nothing more urgent to do.
                    var (clock, calm) = (System.Diagnostics.Stopwatch.StartNew(), new TaskCompletionSource());
                    Session.Navigate(page, parameter);
                    window.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, calm.SetResult);
                    await calm.Task;
                    ms[name] = clock.ElapsedMilliseconds;
                    await Task.Delay(700);
                    if (window.KyPage is not { } now || now.GetType() != page) Fail($"{name} did not open");
                    else if (Graft.Find<TextBlock>((DependencyObject)now) is null) Fail($"{name} is empty");
                    else if (KyLook.On && !Graft.Fitted((KopuzPage)now)) Fail($"look, {name} was not rearranged");
                    else seen.Add(name);
                    if (window.KyPage is not DependencyObject open) return;
                    shown[name] = Count(open);
                    await MenusAsync(name, open, shown);
                });
            foreach (var pane in new[] { SidePane.Queue, SidePane.Lyrics, SidePane.None })
            {
                window.SetPane(pane);
                await Task.Delay(400);
                if (pane == SidePane.Lyrics) await LyricsAsync(window, "Lyrics+", ms);
            }
            window.SetPane(SidePane.Lyrics);
            window.ShowNowPlaying(true);
            await Task.Delay(1500);
            await LyricsAsync(window, "Lyrics+ in the full player", ms);
            window.ShowNowPlaying(false);
            window.SetPane(SidePane.None);
            await Task.Delay(500);
            if (window.CanResizeInterface)
            {
                var size = window.InterfaceSize;
                window.InterfaceSize = 1.2;
                await Task.Delay(500);
                window.InterfaceSize = size;
            }
            else Fail("the interface size does not work");
            await Step("saved files", () =>
            {
                Keep(window);
                return Task.CompletedTask;
            });
            Names(shown);
            await HandsAsync(window, song, shown);
            if (!window.KyBackdropWorks) Fail("the cover background does not work");
        }
        catch (Exception error)
        {
            Fail(error.ToString());
        }
        try
        {
            string[] wrong;
            lock (Wrong) wrong = [.. Wrong.Distinct()];
            compiled[1] = Compiled();
            // Put together by hand: a native build can't look into a class of its own to write it down.
            JsonArray List<T>(IEnumerable<T> of) => new([.. of.Select(one => one switch { string word => (JsonNode?)word, int number => number, long number => number, _ => null })]);
            JsonObject Map<T>(Dictionary<string, T> of, Func<T, JsonNode?> say) => new(of.Select(pair => new KeyValuePair<string, JsonNode?>(pair.Key, say(pair.Value))));
            var report = new JsonObject
            {
                ["ok"] = wrong.Length == 0, ["look"] = Theme.Current.ToString(), ["pages"] = List(seen), ["ms"] = Map(ms, took => took), ["shown"] = Map(shown, List),
                ["compiled"] = new JsonArray(List(compiled[0]), List(compiled[1])), ["heap"] = GC.GetGCMemoryInfo().TotalCommittedBytes >> 20, ["missed"] = List(Missed.Order()), ["wrong"] = List(wrong),
            };
            File.WriteAllText(Report!, report.ToJsonString());
        }
        finally
        {
            Environment.Exit(Wrong.Count == 0 ? 0 : 3);
        }
    }

    /// <summary>
    /// What the app keeps in small files of its own is written and read back here: it leaves the how to .NET, which works
    /// it out as it goes, and a native build may find it can't only when somebody closes the window. One that is gone is skipped.
    /// </summary>
    private static void Keep(MainWindow window)
    {
        Call(typeof(HomeSections), "Save", HomeSections.Load(), 320.0);
        HomeSections.Load();
        if (File.Exists(Path.Combine(App.SettingsPath, "home.json")) && HomeSections.HeroHeight != 320) Fail("the Home layout is not read back");
        Call(typeof(Shortcuts), "Save");
        Call(typeof(Shortcuts), "Load");
        Call(window, "SaveWindowBounds");
        Call(window, "RestoreWindowBounds");
        window.RememberSearch("self-test");
        typeof(MainWindow).GetField("_recents", BindingFlags.Instance | BindingFlags.NonPublic)?.SetValue(window, null);
        Call(window, "Recents");
        if (Dialogs.DisplayDirectories(Dialogs.SerializeDirectories("a\nb")) != $"a{Environment.NewLine}b") Fail("a list of folders is not read back");
    }

    /// <summary>
    /// What KYopuz's lyrics (Host.cs) and our own code ask this app for by name. Kopuz may have renamed it, and a native
    /// build may have left out what nothing else uses; either way nobody would hear about it before it is needed.
    /// </summary>
    private static void Names(Dictionary<string, int[]> shown)
    {
        string[] needed =
        [
            "Session Window Daemon ConfigChanged", "Daemon Connected PipeName", "MainWindow NowPlayingHost PaneHost Side Look CurrentPalette StepInterfaceSize ShowNowPlaying",
            "Controls.SidePanel Lyrics", "Controls.NowPlayingView Lyrics SideHost", "KY.KyPlayer Lyrics SideHost", "Palette Dark Bg Raised Surface Text TextMuted",
        ];
        string[] liked = ["Shortcuts All", "Shortcut Id Key Default Also Run", "KeyChord Key Modifiers", "Controls.NowPlayingView OnToggleFullscreen", "KY.KyPlayer OnToggleFullscreen", "Theme Kopuz"];
        string[] Gone(string[] of) =>
        [
            .. from line in of
               let words = line.Split(' ')
               let type = typeof(App).Assembly.GetType($"Kopuz.{words[0]}")
               from word in words.Skip(1)
               where type?.GetMember(word, BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic) is not { Length: > 0 }
               select $"{words[0]}.{word}",
        ];
        foreach (var name in Gone(needed)) Fail($"KYopuz's lyrics need {name}, and it is gone");
        shown["gone"] = [Gone(liked).Length];
        foreach (var name in Gone(liked)) Missed.Add($"{name} (by name)");
    }

    /// <summary>With KYopuz's helper beside the app its lyrics have to come up in the lyrics place.</summary>
    private static async Task LyricsAsync(MainWindow window, string name, Dictionary<string, long> ms)
    {
        if (AppContext.GetData("KYOPUZ_KMH") is not string { Length: > 0 }) return;
        var clock = System.Diagnostics.Stopwatch.StartNew();
        while (Graft.Find<WebView2>(window.Content) is not { IsLoaded: true, IsHitTestVisible: true, CoreWebView2: not null })
        {
            if (clock.ElapsedMilliseconds > 30000)
            {
                Fail($"{name} did not come up");
                return;
            }
            await Task.Delay(20);
        }
        ms[name] = clock.ElapsedMilliseconds;
    }

    /// <summary>What can be seen on a page: words, entries of lists and choices, choices made. Two builds of one version show the same.</summary>
    private static int[] Count(DependencyObject of)
    {
        int[] sum = [0, 0, 0];
        void Walk(DependencyObject at)
        {
            if (at is TextBlock { Text.Length: > 0, Visibility: Visibility.Visible }) sum[0]++;
            if (at is ItemsControl list) sum[1] += list.Items.Count;
            if (at is ComboBox { SelectedItem: not null }) sum[2]++;
            for (var i = 0; i < VisualTreeHelper.GetChildrenCount(at); i++) Walk(VisualTreeHelper.GetChild(at, i));
        }
        Walk(of);
        return sum;
    }

    /// <summary>Gives the empty library the test's songs and plays one without a sound.</summary>
    private static async Task<TrackInfo?> SongAsync()
    {
        if (Environment.GetEnvironmentVariable("KYOPUZ_SELFTEST_MUSIC") is not { Length: > 0 } folder) return null;
        var api = Session.Daemon.Api;
        await api.SetFrontendPrefsAsync(new SetFrontendPrefsRequest { Frontend = "winui", Entries = { new PrefEntry { Key = "setup_complete", Value = "true" } } });
        var services = await api.GetServicesAsync(new GetServicesRequest());
        var field = services.Services.First(service => service.Id == "folders").Fields.First(entry => entry.Kind?.Tag == FieldKindTag.Directories);
        var draft = new SourceDraft { Service = "folders", Name = "Test", Values = { new FieldValue { Key = field.Key, Value = JsonSerializer.Serialize(new[] { folder }) } } };
        var source = await api.UpsertSourceAsync(draft);
        if (!source.Active) await api.SelectSourceAsync(new SourceId { Id = source.Id });
        await api.SetVolumeAsync(new SetVolume { Volume = 0 });
        await api.SetMutedAsync(new SetMuted { Muted = true });
        for (var wait = 0; wait < 40; wait++)
        {
            var found = await api.GetTracksAsync(new TracksRequest { Page = new V1.Page { Limit = 5 } });
            if (found.Items.Count > 0)
            {
                var keys = new QueueContext.Types.TrackKeys();
                keys.Keys.AddRange(found.Items.Select(track => track.Key));
                Session.Daemon.Play(new QueueContext { Tracks = keys });
                return found.Items[0];
            }
            await Task.Delay(500);
        }
        Fail("no songs were found in the test's folder");
        return null;
    }

    private static IEnumerable<(string Name, Type Page, object? Parameter)> Pages(TrackInfo? song)
    {
        if (song is not null)
        {
            yield return ("Album", typeof(DetailPage), new Detail.Album(song.AlbumId));
            if (song.Credits.FirstOrDefault(credit => credit.HasKey) is { } artist) yield return ("Artist", typeof(ArtistPage), new ArtistInfo { Key = artist.Key, Name = artist.Name });
        }
        yield return ("Home", typeof(HomePage), null);
        yield return ("Songs", typeof(SongsPage), null);
        yield return ("Albums", typeof(AlbumsPage), null);
        yield return ("Artists", typeof(ArtistsPage), null);
        yield return ("Playlists", typeof(PlaylistsPage), null);
        yield return ("Genres", typeof(GenresPage), null);
        yield return ("Radio", typeof(RadioPage), null);
        yield return ("Search", typeof(SearchPage), "a");
        yield return ("Activity", typeof(ActivityPage), null);
        yield return ("Downloads", typeof(DownloaderPage), null);
        yield return ("Sources", typeof(SourcesPage), null);
        yield return ("Hub", typeof(HubPage), null);
        yield return ("Settings", typeof(SettingsPage), null);
        yield return ("Home again", typeof(HomePage), null);
    }
}
