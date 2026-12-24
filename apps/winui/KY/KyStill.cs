using Kopuz.Pages;
using Kopuz.V1;
using Microsoft.UI.Xaml.Controls;

namespace Kopuz.KY;

/// <summary>
/// The app reads the open page anew whenever anything in the library changes: a song was played, a photo of an artist
/// came in, or the service goes through the songs, which it does at every start and reports a hundred songs at a time.
/// A long list then starts over from its top. Here the lists of songs, albums and artists are read anew only for what
/// they show, and what comes by itself waits while somebody is further down; the next visit has it.
/// </summary>
internal static class KyStill
{
    private static bool _begun, _scans, _held;
    private static bool _all, _told;
    private static string? _source;
    private static HashSet<Table> _asked = [], _byItself = [];
    // What the change that is being announced is about.
    private static (bool All, HashSet<Table> Asked, HashSet<Table> ByItself) _now = (true, [], []);
    private static long _lastTold;

    /// <summary>Before the first page listens for changes.</summary>
    public static void Begin()
    {
        if (_begun) return;
        _begun = true;
        var daemon = Session.Daemon;
        daemon.JobProgressed += progress => _scans |= progress.Kind == JobKind.Scan;
        daemon.JobEnded += ended =>
        {
            if (ended.Kind != JobKind.Scan) return;
            _scans = false;
            if (!_held) return;
            // What was held back is announced once more, now that it is all there.
            _held = false;
            _ = Session.RefreshAsync();
        };
        daemon.PropertyChanged += (_, args) =>
        {
            if (args.PropertyName == nameof(Daemon.Connected)) _scans = false;
        };
        daemon.TableInvalidated += table =>
        {
            (_scans ? _byItself : _asked).Add(table);
            _told = true;
            _lastTold = Environment.TickCount64;
        };
        // It follows every table; alone, it is about something else, such as another source.
        daemon.CatalogChanged += () =>
        {
            _all |= !_told;
            _told = false;
        };
        Session.LibraryChanged += () =>
        {
            var source = Session.Source?.Id;
            var silent = !_all && _asked.Count == 0 && _byItself.Count == 0;
            // Two reads can follow one change; the second is about the same.
            if (silent && source == _source && Environment.TickCount64 - _lastTold < 3000) return;
            _now = (_all || silent || source != _source, _asked, _byItself);
            (_all, _asked, _byItself, _source) = (false, [], [], source);
        };
    }

    /// <summary>Whether the open page has to be read anew for the change just announced.</summary>
    public static bool Wants(KopuzPage page)
    {
        Table[]? shows = page switch
        {
            SongsPage => [Table.Tracks, Table.Favorites],
            AlbumsPage => [Table.Albums],
            ArtistsPage => [Table.Artists, Table.Tracks],
            _ => null,
        };
        if (!_begun || shows is null || _now.All) return true;
        bool About(HashSet<Table> tables) => tables.Overlaps(shows) || tables.Contains(Table.Servers) || tables.Contains(Table.Folders) || tables.Contains(Table.Unspecified);
        // Photos of artists come in one by one, for minutes.
        var asked = page is ArtistsPage && _now.Asked.All(table => table is Table.Artists or Table.Recents) ? false : About(_now.Asked);
        if (asked) return true;
        if (!About(_now.ByItself) && !About(_now.Asked)) return false;
        if (Graft.Find<ListViewBase>(page) is not { Items.Count: > 0 } list) return true;
        if (_scans)
        {
            _held = true;
            _byItself.UnionWith(_now.ByItself);
            return false;
        }
        return FeedScroll.FindScrollViewer(list) is not { VerticalOffset: > 0 };
    }
}
