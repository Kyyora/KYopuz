using System.Buffers.Binary;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace Kopuz.KY;

/// <summary>The line to the Discord app on this PC, open only while there is something to show, and opened again when Discord comes back.</summary>
internal static class KyDiscord
{
    /// <summary>What Discord shows. Start and end in seconds since 1970, both 0 while paused; <paramref name="Link"/> is the songs behind the button.</summary>
    internal sealed record Card(string Title, string Line, string? Name, string Album, long Start, long End, long Paused, string? Picture, string? Link);

    // Kopuz's own at Discord.
    private const string Client = "1470087339639443658";
    private static readonly string Pipe = Environment.GetEnvironmentVariable("KYOPUZ_DISCORD") is { Length: > 0 } other ? other : "discord-ipc-";
    private static readonly SemaphoreSlim Rang = new(0);
    private static volatile Card? _want;
    private static volatile bool _open;
    private static bool _runs;

    /// <summary>From the window's thread: the card to show, or none; <paramref name="open"/> is false when Discord is to hear nothing at all.</summary>
    public static void Show(bool open, Card? card)
    {
        if (!_runs && !open) return;
        (_want, _open) = (card, open);
        Rang.Release();
        if (_runs) return;
        _runs = true;
        _ = Task.Run(RunAsync);
    }

    private static async Task RunAsync()
    {
        Line? line = null;
        Card? shown = null;
        while (true)
        {
            await Rang.WaitAsync(15_000);
            while (Rang.Wait(0)) { }
            try
            {
                if (line is not null && (line.Gone || !_open))
                {
                    line.Dispose();
                    (line, shown) = (null, null);
                }
                var want = _want;
                if (!_open || Same(want, shown)) continue;
                line ??= await Line.OpenAsync();
                if (line is null) continue;
                await line.SayAsync(1, Words(want));
                shown = want;
            }
            catch (Exception error) when (error is IOException or OperationCanceledException or TimeoutException or ObjectDisposedException or InvalidOperationException or UnauthorizedAccessException)
            {
                WindowLog.Write($"ky discord: {error.GetType().Name}");
                line?.Dispose();
                (line, shown) = (null, null);
            }
            // Discord takes only a few changes in a row; of those that come meanwhile the last one counts.
            await Task.Delay(1000);
        }
    }

    /// <summary>The clock is read anew each time, so it may be a moment off.</summary>
    private static bool Same(Card? one, Card? other) => one is null || other is null
        ? one is null && other is null
        : Math.Abs(one.Start - other.Start) <= 2 && Math.Abs(one.End - other.End) <= 2 && one with { Start = 0, End = 0 } == other with { Start = 0, End = 0 };

    private static byte[] Words(Card? card)
    {
        using var memory = new MemoryStream();
        using (var json = new Utf8JsonWriter(memory))
        {
            json.WriteStartObject();
            json.WriteString("cmd", "SET_ACTIVITY");
            json.WriteString("nonce", Guid.NewGuid());
            json.WriteStartObject("args");
            json.WriteNumber("pid", Environment.ProcessId);
            if (card is null) json.WriteNull("activity");
            else
            {
                json.WriteStartObject("activity");
                json.WriteNumber("type", 2);
                json.WriteNumber("status_display_type", 1);
                Say("name", card.Name);
                Say("details", card.Title);
                Say("state", card.Line);
                if (card.Start > 0)
                {
                    json.WriteStartObject("timestamps");
                    json.WriteNumber("start", card.Start);
                    if (card.End > 0) json.WriteNumber("end", card.End);
                    json.WriteEndObject();
                }
                if (card.Picture is not null)
                {
                    json.WriteStartObject("assets");
                    json.WriteString("large_image", card.Picture);
                    Say("large_text", card.Album);
                    json.WriteEndObject();
                }
                if (card.Link is not null)
                {
                    json.WriteStartArray("buttons");
                    json.WriteStartObject();
                    json.WriteString("label", "Listen on Kopuz");
                    json.WriteString("url", $"https://kopuz.moe/j#1/ytmusic/{(card.Start > 0 ? $"s{card.Start}" : $"p{card.Paused}")}/{card.Link}");
                    json.WriteEndObject();
                    json.WriteEndArray();
                }
                json.WriteEndObject();
            }
            json.WriteEndObject();
            json.WriteEndObject();

            // Discord refuses the whole card over a text shorter than 2 or longer than 128.
            void Say(string name, string? text)
            {
                text = text?.Trim();
                if (string.IsNullOrEmpty(text)) return;
                if (text.Length > 128) text = text[..(char.IsHighSurrogate(text[126]) ? 126 : 127)] + "…";
                json.WriteString(name, text.Length == 1 ? text + "\u200B" : text);
            }
        }
        return memory.ToArray();
    }

    private sealed class Line(NamedPipeClientStream pipe) : IDisposable
    {
        private readonly SemaphoreSlim _turn = new(1, 1);
        private volatile bool _gone;

        public bool Gone => _gone;

        [DllImport("kernel32.dll", EntryPoint = "WaitNamedPipeW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool WaitNamedPipe(string name, uint milliseconds);

        /// <summary>The first Discord that answers; null when none runs.</summary>
        public static async Task<Line?> OpenAsync()
        {
            for (var at = 0; at < 10; at++)
            {
                // Asked first: waiting for a line that isn't there would keep a processor busy.
                if (!WaitNamedPipe($@"\\.\pipe\{Pipe}{at}", 1)) continue;
                var line = new Line(new NamedPipeClientStream(".", Pipe + at, PipeDirection.InOut, PipeOptions.Asynchronous));
                try
                {
                    using var limit = new CancellationTokenSource(5000);
                    await line.Stream.ConnectAsync(500, limit.Token);
                    await line.SayAsync(0, Encoding.UTF8.GetBytes($$"""{"v":1,"client_id":"{{Client}}"}"""));
                    if ((await line.HearAsync(limit.Token)).Kind == 1)
                    {
                        _ = line.ListenAsync();
                        return line;
                    }
                }
                catch (Exception error) when (error is IOException or OperationCanceledException or TimeoutException or UnauthorizedAccessException) { WindowLog.Write($"ky discord: {error.GetType().Name} at {at}"); }
                line.Dispose();
            }
            return null;
        }

        private NamedPipeClientStream Stream { get; } = pipe;

        public async Task SayAsync(int kind, byte[] words)
        {
            var whole = new byte[8 + words.Length];
            BinaryPrimitives.WriteInt32LittleEndian(whole, kind);
            BinaryPrimitives.WriteInt32LittleEndian(whole.AsSpan(4), words.Length);
            words.CopyTo(whole, 8);
            using var limit = new CancellationTokenSource(5000);
            await _turn.WaitAsync(limit.Token);
            try { await Stream.WriteAsync(whole, limit.Token); }
            finally { _turn.Release(); }
        }

        private async Task<(int Kind, byte[] Words)> HearAsync(CancellationToken token)
        {
            var head = new byte[8];
            await Stream.ReadExactlyAsync(head, token);
            var length = BinaryPrimitives.ReadInt32LittleEndian(head.AsSpan(4));
            if (length is < 0 or > 1024 * 1024) throw new IOException("not Discord");
            var words = new byte[length];
            await Stream.ReadExactlyAsync(words, token);
            return (BinaryPrimitives.ReadInt32LittleEndian(head), words);
        }

        private async Task ListenAsync()
        {
            try
            {
                while (true)
                {
                    var (kind, words) = await HearAsync(CancellationToken.None);
                    if (kind == 2) break;
                    // Not waited for: Discord may itself wait until what it said is read.
                    if (kind == 3) _ = SayAsync(4, words).ContinueWith(done => _ = done.Exception, TaskScheduler.Default);
                    else if (Encoding.UTF8.GetString(words) is var said && said.Contains("\"evt\":\"ERROR\"", StringComparison.Ordinal)) WindowLog.Write($"ky discord: refused {said[..Math.Min(300, said.Length)]}");
                }
            }
            catch (Exception error) when (error is IOException or OperationCanceledException or ObjectDisposedException or InvalidOperationException) { }
            _gone = true;
            Rang.Release();
        }

        public void Dispose()
        {
            _gone = true;
            Stream.Dispose();
        }
    }
}
