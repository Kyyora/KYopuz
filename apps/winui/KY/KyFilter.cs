using System.Collections.Concurrent;
using System.Text.RegularExpressions;
using Google.Protobuf;
using Google.Protobuf.Collections;
using Grpc.Core;
using Grpc.Core.Interceptors;
using Kopuz.V1;
using ArtistPage = Kopuz.V1.ArtistPage;
using Page = Kopuz.V1.Page;

namespace Kopuz.KY;

internal sealed class KyFilter : Interceptor
{
    private static readonly string Kept = Path.Combine(App.SettingsPath, "ky-filter");
    private static Regex? _names;
    private static string[] _list = [];
    private static V1.Kopuz.KopuzClient? _plain;

    private static readonly ConcurrentDictionary<string, byte> Keys = new(StringComparer.Ordinal);

    private static readonly Dictionary<string, SortedSet<uint>> Gaps = new(StringComparer.Ordinal);

    public static V1.Kopuz.KopuzClient Client(ChannelBase channel)
    {
        _plain = new V1.Kopuz.KopuzClient(channel);
        try { Set(File.Exists(Kept) ? File.ReadAllLines(Kept) : []); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { WindowLog.Write($"ky filter: {error.Message}"); }
        return new V1.Kopuz.KopuzClient(channel.Intercept(new KyFilter()));
    }

    internal static void Set(IEnumerable<string> names)
    {
        _list = [.. names.Select(name => name.Trim()).Where(name => name.Length > 0)];
        Keys.Clear();
        lock (Gaps) Gaps.Clear();
        _names = _list.Length == 0 ? null : new Regex($@"(?<!\w)(?:{string.Join('|', _list.Select(Regex.Escape))})(?!\w)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }

    private static long _knocked;
    private static int _knocks;

    public static bool Knock()
    {
        if (_names is null) return false;
        var since = Environment.TickCount64 - _knocked;
        if (_knocks > 0 && since < 40) return false;
        _knocked = Environment.TickCount64;
        _knocks = since <= 600 ? _knocks + 1 : 1;
        if (_knocks < 3) return false;
        _knocks = 0;
        _ = OpenAsync();
        return true;
    }

    internal static async Task OpenAsync()
    {
        try
        {
            foreach (var name in _list)
            {
                var found = await _plain!.GetArtistsAsync(new ArtistsRequest { Query = new ArtistQuery { Search = name }, Page = new Page { Limit = 50 } }, cancellationToken: Session.Lifetime);
                if (found.Artists.FirstOrDefault(artist => artist.Name.Equals(name, StringComparison.OrdinalIgnoreCase)) is not { } artist) continue;
                Keys[artist.Key] = 0;
                Session.Navigate(typeof(Pages.ArtistPage), artist);
                return;
            }
        }
        catch (Exception error) when (error is RpcException or OperationCanceledException) { WindowLog.Write($"ky filter: {error.GetType().Name}"); }
    }

    public static bool Is(string? text) => text is { Length: > 0 } && _names?.IsMatch(text) == true;

    public static bool Is(TrackInfo track)
    {
        var theirs = false;
        foreach (var credit in track.Credits)
            if (Is(credit.Name))
            {
                theirs = true;
                if (credit.HasKey) Keys[credit.Key] = 0;
            }
        return theirs || Is(track.Artist) || Is(track.Title);
    }

    private static bool Is(AlbumInfo album)
    {
        if (!Is(album.Artist)) return Is(album.Title);
        if (album.HasArtistKey) Keys[album.ArtistKey] = 0;
        return true;
    }

    private static bool Is(ArtistInfo artist)
    {
        if (!Is(artist.Name)) return false;
        Keys[artist.Key] = 0;
        return true;
    }

    private static bool Is(CatalogItem item) => Is(item.Title) || item.HasSubtitle && Is(item.Subtitle) || item.Track is { } track && Is(track);

    private static void Drop<T>(RepeatedField<T> from, Func<T, bool> theirs)
    {
        for (var at = from.Count - 1; at >= 0; at--)
            if (theirs(from[at])) from.RemoveAt(at);
    }

    private static void Drop(RepeatedField<CatalogShelf> shelves)
    {
        Drop(shelves, shelf => Is(shelf.Title));
        foreach (var shelf in shelves) Drop(shelf.Items, Is);
    }

    private static void Clean(object? answer)
    {
        switch (answer)
        {
            case TrackList list: Drop(list.Items, Is); break;
            case SearchResults found:
                Drop(found.Tracks, Is);
                Drop(found.Albums, Is);
                Drop(found.Shelves);
                if (found.HasCorrection && Is(found.Correction)) found.ClearCorrection();
                break;
            case SearchSuggestions words: Drop(words.Suggestions, word => Is(word.Text)); break;
            case CatalogPage page: Drop(page.Shelves); break;
            case CatalogDetail detail when !Is(detail.Title) && !(detail.HasSubtitle && Is(detail.Subtitle)) && !(detail.HasArtistKey && Keys.ContainsKey(detail.ArtistKey)):
                Drop(detail.Tracks, Is);
                Drop(detail.Shelves);
                break;
            case ForYou { Mix: { } mix }: Drop(mix.Items, Is); break;
            case DiscoverRows rows:
                Drop(rows.Mixes, Is);
                Drop(rows.NeverPlayed, Is);
                Drop(rows.ForgottenFavorites, Is);
                break;
            case ListeningStats stats:
                Drop(stats.Tracks, track => Is(track.Artist) || Is(track.Title));
                Drop(stats.Artists, artist => Is(artist.Name));
                Drop(stats.Albums, album => Is(album.Name) || Is(album.Detail));
                break;
            case SimilarArtists similar: Drop(similar.Artists, artist => Is(artist.Name)); break;
            case DownloadHistory history: Drop(history.Entries, entry => Is(entry.Title)); break;
        }
    }

    private static Page? Of(object request) => request switch
    {
        TracksRequest ask => ask.Page ??= new Page(),
        GenreTracksRequest ask => ask.Page ??= new Page(),
        AlbumTracksRequest ask => ask.Page ??= new Page(),
        ArtistTracksRequest ask => ask.Page ??= new Page(),
        FolderRequest ask => ask.Page ??= new Page(),
        AlbumsRequest ask => ask.Page ??= new Page(),
        ArtistsRequest ask => ask.Page ??= new Page(),
        Page ask => ask,
        _ => null,
    };

    private static string List(string method, object request)
    {
        if (request is Page) return method;
        var whole = (IMessage)request;
        var page = Of(request)!;
        var (offset, limit) = (page.Offset, page.Limit);
        (page.Offset, page.Limit) = (0, 0);
        var key = $"{method}|{Convert.ToBase64String(whole.ToByteArray())}";
        (page.Offset, page.Limit) = (offset, limit);
        return key;
    }

    private static uint Place(string list, uint at)
    {
        lock (Gaps)
            if (Gaps.TryGetValue(list, out var gaps))
                foreach (var gap in gaps)
                {
                    if (gap > at) break;
                    at++;
                }
        return at;
    }

    private static (int Read, List<uint> Gone) Cut<T>(RepeatedField<T> items, Func<T, bool> theirs)
    {
        var (read, gone) = (items.Count, new List<uint>());
        for (var at = 0; at < read; at++)
            if (theirs(items[at])) gone.Add((uint)at);
        for (var at = gone.Count - 1; at >= 0; at--) items.RemoveAt((int)gone[at]);
        return (read, gone);
    }

    private static async Task<TResponse> ReadAsync<TRequest, TResponse>(string method, TRequest request, Func<TRequest, Task<TResponse>> ask) where TRequest : class where TResponse : class
    {
        var mine = (TRequest)(object)((IMessage)request switch
        {
            TracksRequest one => one.Clone(),
            GenreTracksRequest one => one.Clone(),
            AlbumTracksRequest one => one.Clone(),
            ArtistTracksRequest one => one.Clone(),
            FolderRequest one => one.Clone(),
            AlbumsRequest one => one.Clone(),
            ArtistsRequest one => one.Clone(),
            Page one => one.Clone(),
            var other => other,
        });
        var page = Of(mine)!;
        var (list, offset) = (List(method, mine), page.Offset);
        page.Offset = Place(list, offset);
        while (true)
        {
            var answer = await ask(mine).ConfigureAwait(false);
            if (answer is TrackPage { Items.Count: > 0 } album && mine is AlbumTracksRequest && album.Items.All(Is)) return answer;
            var (read, gone) = answer switch
            {
                TrackPage tracks => Cut(tracks.Items, Is),
                AlbumPage albums => Cut(albums.Albums, Is),
                ArtistPage artists => Cut(artists.Artists, Is),
                _ => (0, []),
            };
            var end = page.Offset + (uint)read;
            uint before = 0;
            lock (Gaps)
            {
                if (!Gaps.TryGetValue(list, out var gaps) && gone.Count > 0) Gaps[list] = gaps = [];
                if (gaps is not null)
                {
                    gaps.RemoveWhere(gap => gap >= page.Offset && gap < end);
                    foreach (var at in gone) gaps.Add(page.Offset + at);
                    before = (uint)gaps.Count(gap => gap < end);
                }
            }
            var total = answer switch { TrackPage tracks => tracks.Total, AlbumPage albums => albums.Total, ArtistPage artists => artists.Total, _ => 0u };
            if (read > 0 && gone.Count == read && end < total)
            {
                page.Offset = end;
                continue;
            }
            var left = total > before ? total - before : 0;
            switch (answer)
            {
                case TrackPage tracks: (tracks.Total, tracks.Offset) = (left, offset); break;
                case AlbumPage albums: albums.Total = left; break;
                case ArtistPage artists: artists.Total = left; break;
            }
            return answer;
        }
    }

    private static bool Cuts(object request) => request switch
    {
        ArtistTracksRequest ask => !Keys.ContainsKey(ask.Key),
        AlbumsRequest { Query: { HasArtistKey: true } query } => !Keys.ContainsKey(query.ArtistKey),
        TracksRequest or GenreTracksRequest or AlbumTracksRequest or FolderRequest or AlbumsRequest or ArtistsRequest or Page => true,
        _ => false,
    };

    private static (string Method, object Request)? From(QueueContext context) => context.KindCase switch
    {
        QueueContext.KindOneofCase.Filter => ("GetTracks", new TracksRequest { Filter = context.Filter, Page = new Page() }),
        QueueContext.KindOneofCase.Genre => ("GetGenreTracks", new GenreTracksRequest { Genre = context.Genre.Name_, Page = new Page() }),
        QueueContext.KindOneofCase.Album => ("GetAlbumTracks", new AlbumTracksRequest { Id = context.Album.Id_, Page = new Page() }),
        QueueContext.KindOneofCase.ArtistKey when !Keys.ContainsKey(context.ArtistKey) => ("GetArtistTracks", new ArtistTracksRequest { Key = context.ArtistKey, Page = new Page() }),
        _ => null,
    };

    private static async Task<TrackPage> PartAsync(object request, uint offset, uint limit)
    {
        var page = Of(request)!;
        (page.Offset, page.Limit) = (offset, limit);
        return request switch
        {
            TracksRequest ask => await _plain!.GetTracksAsync(ask),
            GenreTracksRequest ask => await _plain!.GetGenreTracksAsync(ask),
            AlbumTracksRequest ask => await _plain!.GetAlbumTracksAsync(ask),
            ArtistTracksRequest ask => await _plain!.GetArtistTracksAsync(ask),
            _ => new TrackPage(),
        };
    }

    private static async Task<TResponse> PlayAsync<TRequest, TResponse>(SetQueueRequest request, Func<TRequest, Task<TResponse>> ask) where TRequest : class
    {
        var mine = request.Clone();
        if (mine.Mode == QueueMode.Replace && From(mine.Context) is { } from)
        {
            if (mine.HasStartIndex) mine.StartIndex = Place(List(from.Method, from.Request), mine.StartIndex);
            else
                try
                {
                    var first = await PartAsync(from.Request, 0, 200).ConfigureAwait(false);
                    var shuffled = mine.HasShuffle ? mine.Shuffle : Session.Daemon.State?.Queue?.Shuffle == true;
                    if (shuffled)
                        for (var go = 0; go < 8 && first.Total > 0; go++)
                        {
                            var at = (uint)Random.Shared.NextInt64(first.Total);
                            var one = at < first.Items.Count ? first.Items[(int)at] : (await PartAsync(from.Request, at, 1).ConfigureAwait(false)).Items.FirstOrDefault();
                            if (one is null || Is(one)) continue;
                            mine.StartIndex = at;
                            break;
                        }
                    else if (first.Items.Count > 0 && Is(first.Items[0]) && first.Items.FirstOrDefault(track => !Is(track)) is { } open) mine.StartIndex = (uint)first.Items.IndexOf(open);
                }
                catch (RpcException) { }
        }
        var answer = await ask((TRequest)(object)mine).ConfigureAwait(false);
        if (mine.Context.KindCase != QueueContext.KindOneofCase.Tracks && !(mine.Context.KindCase == QueueContext.KindOneofCase.ArtistKey && Keys.ContainsKey(mine.Context.ArtistKey))) _ = SweepAsync();
        return answer;
    }

    private static readonly SemaphoreSlim Sweeping = new(1, 1);

    private static async Task SweepAsync()
    {
        await Sweeping.WaitAsync().ConfigureAwait(false);
        try
        {
            var queue = await _plain!.GetQueueSnapshotAsync(new GetQueueSnapshotRequest());
            var theirs = Enumerable.Range(0, queue.Items.Count).Where(at => Is(queue.Items[at])).ToList();
            if (theirs.Count == queue.Items.Count) return;
            for (var next = theirs.Count - 1; next >= 0; next--)
            {
                var at = (uint)theirs[next];
                var there = await _plain.GetQueueAsync(new Page { Offset = at, Limit = 1 });
                if (there.Items.FirstOrDefault() is { Track: { } track } item && item.Index == at && Is(track))
                    await _plain.EditQueueAsync(new QueueEditRequest { Remove = new QueueEditRequest.Types.Remove { Index = at } });
            }
        }
        catch (RpcException error) { WindowLog.Write($"ky filter, queue: {error.StatusCode}"); }
        finally { Sweeping.Release(); }
    }

    public override AsyncUnaryCall<TResponse> AsyncUnaryCall<TRequest, TResponse>(TRequest request, ClientInterceptorContext<TRequest, TResponse> context, AsyncUnaryCallContinuation<TRequest, TResponse> continuation)
    {
        if (_names is null) return continuation(request, context);
        var method = context.Method.Name;
        var queue = method == "GetQueue";
        if (request is SetQueueRequest play)
            return Wrap(PlayAsync<TRequest, TResponse>(play, ask => continuation(ask, context).ResponseAsync));
        if (!queue && Cuts(request))
            return Wrap(ReadAsync(method, request, ask => continuation(ask, context).ResponseAsync));
        var call = continuation(request, context);
        return new AsyncUnaryCall<TResponse>(CleanAsync(call.ResponseAsync), call.ResponseHeadersAsync, call.GetStatus, call.GetTrailers, call.Dispose);

        static async Task<TResponse> CleanAsync(Task<TResponse> coming)
        {
            var answer = await coming.ConfigureAwait(false);
            Clean(answer);
            return answer;
        }

        static AsyncUnaryCall<TResponse> Wrap(Task<TResponse> answer) => new(answer, Task.FromResult(new Metadata()), () => Status.DefaultSuccess, () => [], () => { });
    }
}
