using System.Globalization;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Security.Cryptography;
using System.Text.Json;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace Kopuz.KY;

/// <summary>
/// Discord shows only pictures that anybody can fetch. A cover on this PC or a server at home is made smaller, without
/// anything else its file holds, and put on a site that deletes it after some days. A cover that is still there is not sent again.
/// </summary>
internal static class KyCovers
{
    // Discord draws it at 300 or less.
    private const int Edge = 512, Most = 400;
    private static readonly SemaphoreSlim Turn = new(1, 1);
    private static readonly Lazy<HttpClient> Net = new(() =>
    {
        var client = new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
        client.DefaultRequestHeaders.UserAgent.ParseAdd("KYopuz");
        return client;
    });

    private static string Kept => Path.Combine(App.SettingsPath, "ky-covers");

    /// <summary>For this run: a song's cover, by the daemon's name for it, and where it was sent. Used only inside <see cref="Turn"/>.</summary>
    private static readonly Dictionary<string, (long Until, string Url)> ByArt = [];

    /// <summary>Where anybody finds the cover <paramref name="art"/> names; null when there is none or no site took it.</summary>
    public static async Task<string?> PublicAsync(string art, CancellationToken token)
    {
        if (Art.Request(art, Edge) is not { } request) return null;
        await Turn.WaitAsync(token);
        try
        {
            // A cover sent before needs no reading again: the song's own link, while the site still keeps it.
            if (ByArt.TryGetValue(art, out var sent) && sent.Until > DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 600) return sent.Url;
            using var file = new MemoryStream();
            using (var response = Session.Daemon.Api.GetArtwork(request, cancellationToken: token))
                while (await response.ResponseStream.MoveNext(token))
                {
                    response.ResponseStream.Current.Data.WriteTo(file);
                    if (file.Length > 12 * 1024 * 1024) return null;
                }
            if (file.Length == 0) return null;
            var name = Convert.ToHexString(SHA256.HashData(file.GetBuffer().AsSpan(0, (int)file.Length)))[..32].ToLowerInvariant();
            var known = Known();
            if (known.TryGetValue(name, out var there)) { ByArt[art] = there; return there.Url; }
            var small = await SmallAsync(file, token);
            foreach (var (site, days) in new (Func<string, byte[], CancellationToken, Task<string?>>, double)[] { (TmpfileAsync, 6), (LitterboxAsync, 2.5) })
            {
                try
                {
                    if (await site(name, small, token) is not { } url || !await OpensAsync(url, token)) continue;
                    known[name] = (DateTimeOffset.UtcNow.AddDays(days).ToUnixTimeSeconds(), url);
                    ByArt[art] = known[name];
                    Keep(known);
                    return url;
                }
                catch (Exception error) when (error is HttpRequestException or JsonException or KeyNotFoundException or InvalidOperationException || (error is OperationCanceledException && !token.IsCancellationRequested))
                {
                    WindowLog.Write($"ky covers: {site.Method.Name} {error.GetType().Name}");
                }
            }
            return null;
        }
        finally { Turn.Release(); }
    }

    /// <summary>The middle of the picture as a square, as the player shows it.</summary>
    private static async Task<byte[]> SmallAsync(MemoryStream file, CancellationToken token)
    {
        file.Position = 0;
        using var from = file.AsRandomAccessStream();
        var decoder = await BitmapDecoder.CreateAsync(from).AsTask(token);
        var fit = Math.Min(1, (double)Edge / Math.Min(decoder.PixelWidth, decoder.PixelHeight));
        uint wide = Math.Max(1, (uint)Math.Round(decoder.PixelWidth * fit)), high = Math.Max(1, (uint)Math.Round(decoder.PixelHeight * fit)), side = Math.Min(wide, high);
        var pixels = await decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
            new BitmapTransform
            {
                ScaledWidth = wide,
                ScaledHeight = high,
                InterpolationMode = BitmapInterpolationMode.Fant,
                Bounds = new BitmapBounds { X = (wide - side) / 2, Y = (high - side) / 2, Width = side, Height = side },
            },
            ExifOrientationMode.RespectExifOrientation, ColorManagementMode.ColorManageToSRgb).AsTask(token);
        using var to = new InMemoryRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.JpegEncoderId, to).AsTask(token);
        encoder.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore, side, side, 96, 96, pixels.DetachPixelData());
        await encoder.FlushAsync().AsTask(token);
        var bytes = new byte[to.Size];
        await to.ReadAsync(bytes.AsBuffer(), (uint)to.Size, InputStreamOptions.None).AsTask(token);
        return bytes;
    }

    // ---- the sites ----

    private static async Task<string?> TmpfileAsync(string name, byte[] picture, CancellationToken token)
    {
        using var form = new MultipartFormDataContent { Part("file", name, picture) };
        using var answer = await Net.Value.PostAsync("https://tmpfile.link/api/upload", form, token);
        answer.EnsureSuccessStatusCode();
        using var said = JsonDocument.Parse(await answer.Content.ReadAsStringAsync(token));
        return said.RootElement.GetProperty("downloadLink").GetString();
    }

    private static async Task<string?> LitterboxAsync(string name, byte[] picture, CancellationToken token)
    {
        using var form = new MultipartFormDataContent { Word("reqtype", "fileupload"), Word("time", "72h"), Part("fileToUpload", name, picture) };
        using var answer = await Net.Value.PostAsync("https://litterbox.catbox.moe/resources/internals/api.php", form, token);
        answer.EnsureSuccessStatusCode();
        return (await answer.Content.ReadAsStringAsync(token)).Trim();
    }

    private static StringContent Word(string field, string value)
    {
        var word = new StringContent(value);
        word.Headers.ContentDisposition = new ContentDispositionHeaderValue("form-data") { Name = $"\"{field}\"" };
        return word;
    }

    private static ByteArrayContent Part(string field, string name, byte[] picture)
    {
        var part = new ByteArrayContent(picture);
        part.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
        part.Headers.ContentDisposition = new ContentDispositionHeaderValue("form-data") { Name = $"\"{field}\"", FileName = $"\"{name}.jpg\"" };
        return part;
    }

    /// <summary>A site in trouble may answer with words, or with a page instead of the picture.</summary>
    private static async Task<bool> OpensAsync(string url, CancellationToken token)
    {
        if (url.Length > 256 || !Uri.TryCreate(url, UriKind.Absolute, out var address) || address.Scheme != Uri.UriSchemeHttps) return false;
        using var answer = await Net.Value.GetAsync(address, HttpCompletionOption.ResponseHeadersRead, token);
        return answer.IsSuccessStatusCode && answer.Content.Headers.ContentType?.MediaType?.StartsWith("image/", StringComparison.Ordinal) == true;
    }

    // ---- what is there already: name, until when, where ----

    private static Dictionary<string, (long Until, string Url)> Known()
    {
        var known = new Dictionary<string, (long, string)>();
        try
        {
            if (!File.Exists(Kept)) return known;
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            foreach (var line in File.ReadLines(Kept))
                if (line.Split(' ') is { Length: 3 } parts && long.TryParse(parts[1], CultureInfo.InvariantCulture, out var until) && until > now) known[parts[0]] = (until, parts[2]);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        return known;
    }

    private static void Keep(Dictionary<string, (long Until, string Url)> known)
    {
        try
        {
            Directory.CreateDirectory(App.SettingsPath);
            File.WriteAllLines(Kept, known.OrderByDescending(one => one.Value.Until).Take(Most).Select(one => $"{one.Key} {one.Value.Until.ToString(CultureInfo.InvariantCulture)} {one.Value.Url}"));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}
