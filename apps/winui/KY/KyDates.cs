using System.Globalization;
using System.Text.Json;

namespace Kopuz.KY;

/// <summary>
/// When the songs of the chosen source were added and when its favorites became that. The service keeps both but tells
/// neither, so our helper reads them (kyopuz/helper/src/dates.rs): once, and again only after the library changed.
/// </summary>
internal static class KyDates
{
    private static Dictionary<string, long> _added = [], _liked = [];
    private static string? _of;
    private static bool _watching, _old = true;
    private static Task? _reading;

    /// <summary>New dates are here, or the ones that were belong to another source now.</summary>
    public static event Action? Changed;

    public static bool Here => KyLook.On && KyUpdates.Here;

    public static bool Known => Here && _of is not null && _of == Session.Source?.Id;

    /// <summary>In seconds since 1970; 0 when nobody knows.</summary>
    public static long Of(string key, bool liked) => Known && (liked ? _liked : _added).TryGetValue(key, out var at) ? at : 0;

    public static string Say(long at) => at > 0 ? DateTimeOffset.FromUnixTimeSeconds(at).LocalDateTime.ToString("d MMM yyyy", CultureInfo.CurrentCulture) : "";

    /// <summary>Done when what is known is up to date; at once when it is already.</summary>
    public static Task ReadAsync()
    {
        if (!Here) return Task.CompletedTask;
        if (!_watching)
        {
            _watching = true;
            Session.FavoritesChanged += () => _old = true;
            Session.LibraryChanged += () => _old = true;
            Session.SourceChanged += () => Changed?.Invoke();
        }
        if (_reading is { IsCompleted: false }) return _reading;
        return _old || !Known ? _reading = LookAsync() : Task.CompletedTask;
    }

    private static async Task LookAsync()
    {
        try
        {
            // Again when something changed while it was read, but not for ever.
            for (var round = 0; round < 3 && (_old || !Known); round++)
            {
                if (Session.Source?.Id is not { } source) return;
                _old = false;
                var said = await KyUpdates.RunAsync(null, "dates", "--source", source);
                var (added, liked) = await Task.Run(() =>
                {
                    using var answer = JsonDocument.Parse(said);
                    return (Read(answer.RootElement.GetProperty("added")), Read(answer.RootElement.GetProperty("liked")));
                });
                (_of, _added, _liked) = (source, added, liked);
            }
            Changed?.Invoke();
        }
        catch (Exception error)
        {
            _old = true;
            WindowLog.Write($"ky dates: {error.Message}");
        }
    }

    private static Dictionary<string, long> Read(JsonElement of)
    {
        var all = new Dictionary<string, long>(StringComparer.Ordinal);
        foreach (var one in of.EnumerateObject()) all[one.Name] = one.Value.GetInt64();
        return all;
    }
}
