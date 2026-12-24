using System.Diagnostics;
using System.Runtime.InteropServices;
using Kopuz.Pages;
using Microsoft.Windows.AppLifecycle;

namespace Kopuz.KY;

/// <summary>
/// Another look without a restart: the controls are built once for one look, so a second window opens in the new one,
/// unseen, in the same place and on the same page, and takes over when it is drawn. The service is the same all along:
/// the music plays on and the library is not gone through again.
/// </summary>
internal static class KyHand
{
    private const string Named = "KYOPUZ_HAND";
    private static readonly string[]? Given = Take();
    private static bool _over;

    /// <summary>This window makes room for the next one.</summary>
    public static bool Leaving => _over;

    [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
    [DllImport("user32.dll")] private static extern bool AllowSetForegroundWindow(int process);

    /// <summary>What the window before this one left: its event, its page and what the page showed.</summary>
    private static string[]? Take()
    {
        var given = Environment.GetEnvironmentVariable(Named);
        Environment.SetEnvironmentVariable(Named, null);
        return given?.Split('\n') is { Length: 3 } parts ? parts : null;
    }

    // ---- the window that goes ----

    /// <summary>Opens the app once more in the look just chosen. False when it could not even be started.</summary>
    public static bool Over()
    {
        if (_over) return true;
        var window = Session.Window;
        if (Environment.ProcessPath is not { Length: > 0 } program) return false;
        var name = $"kyopuz-hand-{Environment.ProcessId}-{Environment.TickCount64}";
        EventWaitHandle? ready = null;
        Process? next = null;
        try
        {
            window.KyKeepPlace();
            ready = new EventWaitHandle(false, EventResetMode.ManualReset, name);
            var start = new ProcessStartInfo(program) { UseShellExecute = false, WorkingDirectory = Environment.CurrentDirectory };
            start.Environment[Named] = $"{name}\n{window.KyPage?.GetType().Name}\n{Kept(window.KyParameter)}";
            // The helper told these to the first window, which takes them out of its surroundings.
            foreach (var told in new[] { "KYOPUZ_PROGRAM", "KYOPUZ_HOME", "KYOPUZ_DATA" })
                if (AppContext.GetData(told) is string { Length: > 0 } value) start.Environment[told] = value;
            // From here on the next window is the one that links and a second start go to.
            AppInstance.GetCurrent().UnregisterKey();
            next = Process.Start(start) ?? throw new InvalidOperationException("nothing started");
            AllowSetForegroundWindow(next.Id);
        }
        catch (Exception error)
        {
            WindowLog.Write($"ky hand: {error}");
            ready?.Dispose();
            _ = AppInstance.FindOrRegisterForKey(App.AppUserModelId);
            return false;
        }
        _over = true;
        _ = Wait(window, next, ready);
        return true;
    }

    private static async Task Wait(MainWindow window, Process next, EventWaitHandle ready)
    {
        using (next)
        using (ready)
        {
            var up = await Task.Run(() =>
            {
                for (var tries = 0; tries < 150; tries++)
                {
                    if (ready.WaitOne(200)) return true;
                    if (next.HasExited) return false;
                }
                return false;
            });
            if (window.IsClosed) return;
            if (up)
            {
                window.QuitForUpdate();
                return;
            }
            // It never came up: this window stays, and the look waits for the next start.
            WindowLog.Write("ky hand: the next window did not come up");
            try
            {
                if (!next.HasExited) next.Kill();
            }
            catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { }
            _ = AppInstance.FindOrRegisterForKey(App.AppUserModelId);
            _over = false;
            KyLook.Ask();
        }
    }

    // ---- the window that comes ----

    /// <summary>Before the first page: keeps the window unseen until it is drawn, and answers which page it opens with.</summary>
    public static bool Begin(MainWindow window)
    {
        if (Given is not { } given) return false;
        var handle = WinRT.Interop.WindowNative.GetWindowHandle(window);
        Cloak(handle, true);
        var page = Page(given[1], given[2]);
        window.Navigate(page.Type, page.Parameter);
        _ = Show(window, handle, given[0]);
        return true;
    }

    private static async Task Show(MainWindow window, IntPtr handle, string name)
    {
        var since = Stopwatch.StartNew();
        // Drawn means: the service has answered, the words are in their language and the page has had a moment to fill.
        while (since.ElapsedMilliseconds < 4000 && !window.IsClosed && !(Session.Daemon.Connected && window.KyShown)) await Task.Delay(25);
        await Task.Delay(180);
        if (window.IsClosed) return;
        Cloak(handle, false);
        window.BringToFront();
        await Task.Delay(60);
        if (EventWaitHandle.TryOpenExisting(name, out var ready))
            using (ready) ready.Set();
        WindowLog.Write($"ky hand: took over after {since.ElapsedMilliseconds} ms");
    }

    private static void Cloak(IntPtr handle, bool on)
    {
        var value = on ? 1 : 0;
        _ = DwmSetWindowAttribute(handle, 13, ref value, sizeof(int));
    }

    // ---- the page ----

    private static string Kept(object? parameter) => parameter switch
    {
        Detail.Album album => "album:" + album.Id,
        Detail.Playlist playlist => "playlist:" + playlist.Id,
        Detail.Genre genre => "genre:" + genre.Name,
        string text when !text.Contains('\n') => "text:" + text,
        _ => "",
    };

    private static (Type Type, object? Parameter) Page(string name, string kept)
    {
        var at = kept.IndexOf(':');
        var (kind, value) = at < 0 ? ("", "") : (kept[..at], kept[(at + 1)..]);
        return name switch
        {
            nameof(SettingsPage) => (typeof(SettingsPage), null),
            nameof(SongsPage) => (typeof(SongsPage), kind == "text" ? value : null),
            nameof(AlbumsPage) => (typeof(AlbumsPage), null),
            nameof(ArtistsPage) => (typeof(ArtistsPage), null),
            nameof(SourcesPage) => (typeof(SourcesPage), null),
            nameof(DetailPage) when kind == "album" => (typeof(DetailPage), new Detail.Album(value)),
            nameof(DetailPage) when kind == "playlist" => (typeof(DetailPage), new Detail.Playlist(value)),
            nameof(DetailPage) when kind == "genre" => (typeof(DetailPage), new Detail.Genre(value)),
            _ => (typeof(HomePage), null),
        };
    }
}
