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
            await Step("the first start", () => WelcomeAsync(window, shown));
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
                    var covers = Covers(open);
                    if (name == "Album" && covers == 0) Fail("covers do not show");
                    shown[$"{name}, covers"] = [covers > 0 ? 1 : 0];
                    await EndAsync(name, open, shown);
                    await MenusAsync(name, open, shown);
                });
            await Step("the filter", FilterAsync);
            await Step("the dates", DatesAsync);
            // Our tab of the settings, with Kopuz's notes when this version carries them.
            await Step("the Updates tab", async () =>
            {
                SettingsPage.KyShow("Updates");
                await Task.Delay(700);
                if (window.KyPage is not SettingsPage { KyBody: { } updates }) Fail("the Updates tab did not open");
                else
                    foreach (var list in updates.Children.OfType<StackPanel>().Where(list => list.Tag is string).ToArray())
                    {
                        if (KyVersions.Unfold(list) == 0 && File.Exists(Path.Combine(AppContext.BaseDirectory, "kopuz-versions.json"))) Fail($"{list.Tag}: none are listed");
                        await Task.Delay(300);
                        shown[$"settings, {list.Tag}"] = Count(list);
                    }
                foreach (var tab in new[] { "Library", "General", "Appearance" })
                {
                    SettingsPage.KyShow(tab);
                    await Task.Delay(700);
                    if (KySettings.Missing(tab) is { } what) Fail($"settings, {tab}: {what}");
                }
                Session.Navigate(typeof(HomePage));
                await Task.Delay(300);
            });
            foreach (var pane in new[] { SidePane.Queue, SidePane.Lyrics, SidePane.None })
            {
                window.SetPane(pane);
                await Task.Delay(400);
                if (pane != SidePane.Lyrics) continue;
                await LyricsAsync(window, "Lyrics+", ms);
                await Step("the way back to Lyrics+", () => WayBackAsync(window, "Lyrics+ again", ms));
            }
            window.SetPane(SidePane.Lyrics);
            window.ShowNowPlaying(true);
            await Task.Delay(1500);
            await LyricsAsync(window, "Lyrics+ in the full player", ms);
            await Step("the way back in the full player", () => WayBackAsync(window, "Lyrics+ again in the full player", ms));
            await Step("the full player", () => PlayerAsync(window, shown));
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
            if (KyLook.On && (window.Content as FrameworkElement)?.FindName("SearchBox") is AutoSuggestBox { ActualWidth: > 0 } search && Graft.Find<TextBox>(search) is { Padding.Left: < 24 })
                Fail("the search box writes over its glyph");
            await Step("saved files", () =>
            {
                Keep(window);
                return Task.CompletedTask;
            });
            using (var sample = System.Text.Json.JsonDocument.Parse(KyNotes.Sample))
                if (KyNotes.Body(sample.RootElement[0]) is not { Children.Count: > 4 }) Fail("Kopuz's notes are not drawn");
            if (KyVersions.Parse("# x\n\n## 1.1.0\n\n### New\n- **One**: a\n- Two\n\n## 1.0.0-beta.2\n- Three\n") is not [{ Version: "1.1.0", Sections: [{ Lines.Count: 2 }] }, { Version: "1.0.0-beta.2" }]) Fail("our notes are not read");
            Names(shown);
            await HandsAsync(window, song, shown);
            await WearAsync(window, shown);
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
                ["ok"] = wrong.Length == 0, ["look"] = Looks.Now.Id, ["pages"] = List(seen), ["ms"] = Map(ms, took => took), ["shown"] = Map(shown, List), ["lag"] = Map(Lag, List),
                ["compiled"] = new JsonArray(List(compiled[0]), List(compiled[1])), ["heap"] = GC.GetGCMemoryInfo().TotalCommittedBytes >> 20, ["missed"] = List(Missed.Order()), ["wrong"] = List(wrong),
            };
            File.WriteAllText(Report!, report.ToJsonString());
        }
        finally
        {
            Environment.Exit(Wrong.Count == 0 ? 0 : 3);
        }
    }

    /// <summary>The filter, in lists, the search and the queue.</summary>
    private static async Task FilterAsync()
    {
        var api = Session.Daemon.Api;
        async Task<List<TrackInfo>> AllAsync()
        {
            List<TrackInfo> all = [];
            while (true)
            {
                var part = await api.GetTracksAsync(new TracksRequest { Filter = new TrackFilter { Sort = TrackSort.Title }, Page = new Kopuz.V1.Page { Offset = (uint)all.Count, Limit = 7 } });
                all.AddRange(part.Items);
                if (part.Items.Count == 0 || all.Count >= part.Total) return all;
            }
        }
        var before = await AllAsync();
        const string name = "Artist 20";
        var theirs = before.Where(song => song.Artist == name).Select(song => song.Key).ToHashSet();
        if (theirs.Count == 0) return;   // somebody else's songs
        KyFilter.Set([name.ToUpperInvariant()]);
        try
        {
            var after = await AllAsync();
            var wanted = before.Where(song => !theirs.Contains(song.Key)).ToList();
            if (!after.Select(song => song.Key).SequenceEqual(wanted.Select(song => song.Key))) Fail($"filter: {after.Count} songs are listed and not {wanted.Count}");
            if ((await api.GetArtistsAsync(new ArtistsRequest { Query = new ArtistQuery { Search = name }, Page = new Kopuz.V1.Page { Limit = 50 } })).Artists.Any(artist => artist.Name == name)) Fail("filter: the artist is listed");
            if ((await api.GetAlbumsAsync(new AlbumsRequest { Query = new AlbumQuery(), Page = new Kopuz.V1.Page { Limit = 200 } })).Albums.Any(album => album.Artist == name)) Fail("filter: an album is listed");
            var found = await api.SearchAsync(new SearchRequest { Query = name });
            if (found.Tracks.Any(song => song.Artist == name) || found.Albums.Any(album => album.Artist == name)) Fail("filter: the search finds them");
            // A song further down than they are is still the one that plays.
            var at = wanted.Count - 2;
            foreach (var shuffle in new[] { false, true })
            {
                if (shuffle) Session.Daemon.Play(new QueueContext { Filter = new TrackFilter { Sort = TrackSort.Title } }, shuffle: true);
                else Session.Daemon.Play(new QueueContext { Filter = new TrackFilter { Sort = TrackSort.Title } }, (uint)at, shuffle: false);
                QueueSnapshot queue = new();
                for (var wait = 0; wait < 40; wait++)
                {
                    await Task.Delay(250);
                    queue = await api.GetQueueSnapshotAsync(new GetQueueSnapshotRequest());
                    if (queue.Items.Count == wanted.Count) break;
                }
                if (queue.Items.Count != wanted.Count || queue.Items.Any(song => theirs.Contains(song.Key))) Fail($"filter: {queue.Items.Count} songs in the queue and not {wanted.Count}, shuffled: {shuffle}");
                if (!shuffle && (!queue.HasPosition || queue.Items[(int)queue.Position].Key != wanted[at].Key)) Fail("filter: another song plays than the one that was clicked");
            }
            for (var click = 0; click < 3; click++)
            {
                Session.Window.KyGo("Favorites");
                await Task.Delay(150);
            }
            await Task.Delay(1500);
            if (Session.Window.KyPage is not ArtistPage page) Fail("filter: the page did not open");
            else if (All<TrackRow>(page).Count(row => row.Item is { } item && theirs.Contains(item.Key)) < theirs.Count) Fail("filter: their page does not show their songs");
        }
        finally
        {
            KyFilter.Set([]);
            Session.Daemon.Play(new QueueContext { Tracks = new QueueContext.Types.TrackKeys { Keys = { before.Take(5).Select(song => song.Key) } } }, 0, shuffle: false);
            await Task.Delay(500);
        }
    }

    /// <summary>The date beside each song, and the list in its order both ways: on Songs, and on Favorites by when they became that.</summary>
    private static async Task DatesAsync()
    {
        if (!KyDates.Here) return;
        var three = await Session.Daemon.Api.GetTracksAsync(new TracksRequest { Filter = new TrackFilter(), Page = new Kopuz.V1.Page { Limit = 3 } });
        foreach (var song in three.Items)
        {
            Session.SetFavorite(song.Key, true);
            await Task.Delay(1100);
        }
        foreach (var name in new[] { "Songs", "Favorites" })
        {
            Session.Navigate(typeof(SongsPage), name == "Songs" ? null : name);
            await Task.Delay(1500);
            foreach (var newest in new[] { true, false })
            {
                if (Session.Window.KyPage is not SongsPage page) { Fail($"dates, {name} did not open"); return; }
                page.KyByDate();
                await Task.Delay(1500);
                var rows = All<TrackRow>(page).Where(row => row is { ActualHeight: > 0, Item: not null }).OrderBy(row => row.Item!.Index).ToList();
                var days = rows.Select(row => KyDates.Of(row.Item!.Key, page.KyLikes)).ToList();
                if (days.Count < 3 || days.Contains(0) || days[0] == days[^1]) Fail($"dates, {name}: {days.Count} songs, {days.Count(day => day == 0)} without one");
                else if (!days.SequenceEqual(newest ? days.OrderDescending() : days.Order())) Fail($"dates, {name}: not in order, newest first: {newest}");
                if (page.ActualWidth >= 960 && rows.Any(row => All<TextBlock>(row).FirstOrDefault(text => text.Name == "KyDate") is not { ActualWidth: > 0, Text.Length: > 0 })) Fail($"dates, {name}: a row shows none");
                await PictureAsync($"dates {name} {(newest ? "newest" : "oldest")}");
            }
        }
        foreach (var song in three.Items) Session.SetFavorite(song.Key, false);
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

    /// <summary>An empty library opens with Kopuz's setup over the window, and nothing under it can be tried: through its steps and out of it.</summary>
    private static async Task WelcomeAsync(MainWindow window, Dictionary<string, int[]> shown)
    {
        object? Of(string name) => typeof(MainWindow).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(window);
        for (var wait = 0; wait < 80 && Of("_firstRunChecked") is false; wait++) await Task.Delay(250);
        if (Of("_firstRun") is FirstRun first)
        {
            for (var step = 0; step < 7; step++)
            {
                Call(first, "Go", step, false);
                await Task.Delay(150);
                shown[$"the first start, {step + 1}"] = Count(first);
            }
            if (Call(first, "FinishAsync") is Task end) await end.WaitAsync(TimeSpan.FromSeconds(10));
            if (window.IsFirstRunOpen) Fail("the first start does not end");
        }
        // Without it Kopuz asks about its logs instead, once.
        typeof(MainWindow).GetField("_logConsentChecked", BindingFlags.Instance | BindingFlags.NonPublic)?.SetValue(window, true);
        await Task.Delay(700);
        foreach (var dialog in Popups(window).OfType<ContentDialog>()) dialog.Hide();
        await Task.Delay(300);
    }

    /// <summary>A long list is read page by page as it is scrolled: all of it has to come.</summary>
    private static async Task EndAsync(string name, DependencyObject page, Dictionary<string, int[]> shown)
    {
        List<int> all = [];
        foreach (var list in All<ListViewBase>(page).ToArray())
        {
            if (list.ItemsSource is not Microsoft.UI.Xaml.Data.ISupportIncrementalLoading more) continue;
            for (var round = 0; round < 12 && more.HasMoreItems; round++)
            {
                var was = list.Items.Count;
                list.ScrollIntoView(list.Items[^1]);
                for (var wait = 0; wait < 60 && more.HasMoreItems && list.Items.Count == was; wait++) await Task.Delay(50);
                if (more.HasMoreItems && list.Items.Count == was)
                {
                    Fail($"{name}: the list stops at {was}");
                    break;
                }
            }
            all.Add(list.Items.Count);
        }
        if (all.Count > 0) shown[$"{name}, to the end"] = [.. all];
    }

    /// <summary>How many covers have arrived on a page.</summary>
    private static int Covers(DependencyObject of)
    {
        static bool Here(ImageSource? source) => source is Microsoft.UI.Xaml.Media.Imaging.BitmapSource { PixelWidth: > 0 };
        return All<FrameworkElement>(of).Count(at => at switch
        {
            Image image => Here(image.Source),
            Border { Background: ImageBrush brush } => Here(brush.ImageSource),
            Panel { Background: ImageBrush brush } => Here(brush.ImageSource),
            Microsoft.UI.Xaml.Shapes.Shape { Fill: ImageBrush brush } => Here(brush.ImageSource),
            _ => false,
        });
    }

    /// <summary>With KYopuz's helper beside the app its lyrics have to come up in the lyrics place.</summary>
    private static async Task LyricsAsync(MainWindow window, string name, Dictionary<string, long> ms)
    {
        if (AppContext.GetData("KYOPUZ_PROGRAM") is not string { Length: > 0 }) return;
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
            // A list that is read page by page is counted at its end (EndAsync): how far it is by now is chance.
            if (at is ItemsControl { ItemsSource: not Microsoft.UI.Xaml.Data.ISupportIncrementalLoading } list) sum[1] += list.Items.Count;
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
                // Covers come last, and the lists are filled anew until the end: with thousands of songs that takes a while.
                for (var more = 0; more < 240; more++)
                {
                    var jobs = await api.GetJobsAsync(new GetJobsRequest());
                    if (!jobs.Jobs.Any(job => job is { Kind: JobKind.Scan, State: JobState.Running })) break;
                    await Task.Delay(250);
                }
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
