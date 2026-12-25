using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using Kopuz.V1;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;

namespace Kopuz.KY;

/// <summary>
/// The song on Discord, with the cover the player shows. Kopuz's service looks for a cover on the internet first, and often
/// finds another one. So where covers may be uploaded ("Upload covers Discord can't reach"), the service is started with
/// its own card held off, and the app sends the card. Nothing of that is kept: Kopuz itself finds its settings as they were.
/// </summary>
internal static partial class KyCard
{
    private const string Pinned = "KOPUZ_CONFIG_DISCORD_PRESENCE", Setting = "discord_presence", Upload = "discord_presence_upload_cover", Id = "discord";
    // How long a new song waits for its cover, so that the card changes once and not twice.
    private const int Patience = 2500;

    private static bool _ours, _on, _paused = true, _waits;
    private static Config? _config;
    private static string? _key, _picture, _next;
    private static int _tries;
    private static long _again;
    private static DispatcherQueueTimer? _timer;

    // ---- who sends the card ----

    /// <summary>As the service is started: holds its own card off if this app is to send it.</summary>
    public static void Hold(ProcessStartInfo service)
    {
        try
        {
            if (Environment.GetEnvironmentVariable(Pinned) is null && Read(Upload) == true) service.Environment[Pinned] = "false";
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { WindowLog.Write($"ky card: {error.Message}"); }
    }

    public static void Begin(Window window)
    {
        var daemon = Session.Daemon;
        daemon.StateChanged += Look;
        Session.SourceChanged += Look;
        daemon.PropertyChanged += (_, args) =>
        {
            // The next service may be one that sends its own.
            if (args.PropertyName != nameof(Daemon.Connected) || daemon.Connected) return;
            _ours = false;
            Look();
        };
        _timer = window.DispatcherQueue.CreateTimer();
        _timer.Interval = TimeSpan.FromSeconds(15);
        // Nothing tells of a jump within the song, or that the upload is to be tried again.
        _timer.Tick += (_, _) => Look();
        window.Closed += (_, _) =>
        {
            _timer.Stop();
            daemon.StateChanged -= Look;
            Session.SourceChanged -= Look;
            KyDiscord.Show(false, null);
        };
    }

    /// <summary>The settings as the service tells them, with the switch it holds off put back to where the user left it.</summary>
    public static void Own(ConfigView view)
    {
        if (view.Config is null) return;
        var held = view.Locks.FirstOrDefault(entry => entry.Key == SettingKey.DiscordPresence && entry.EnvVar == Pinned);
        if (held is not null && Environment.GetEnvironmentVariable(Pinned) is null)
        {
            view.Locks.Remove(held);
            if (!_ours)
            {
                _ours = true;
                try { _on = Read(Setting) ?? true; }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) { _on = false; }
                _timer?.Start();
                _ = AskAsync();
            }
        }
        if (!_ours) return;
        view.Config.DiscordPresence = _on;
        _config = view.Config;
        Look();
    }

    private static async Task AskAsync()
    {
        try { Own(await Session.Daemon.Api.GetIntegrationsAsync(new GetIntegrationsRequest(), cancellationToken: Session.Lifetime)); }
        catch (Exception error) when (error is Grpc.Core.RpcException or OperationCanceledException or ObjectDisposedException) { }
    }

    public static void Own(IntegrationList list)
    {
        if (list.Integrations.FirstOrDefault(one => one.Id == Id) is not { } discord) return;
        foreach (var field in discord.Fields)
        {
            if (field.Key == "paused") _paused = field.Value != "false";
            if (field.Key == "upload_cover")
                field.Help = new Text
                {
                    Kind = TextKind.Literal,
                    Value = (_ours ? "Your Discord card shows the cover you see here. " : "From the next start on, your Discord card shows the cover you see here. ")
                        + "For that, a small copy goes to tmpfile.link (or Litterbox) for a few days, where anyone who has the link can see it.",
                };
            if (_ours && field.Key == "presence") field.Value = _on ? "true" : "false";
        }
        if (_ours) discord.Configured = _on;
        Look();
    }

    /// <summary>Takes the switch out of what goes to the service, which would refuse it. True when that was all of it.</summary>
    public static bool Take(ConfigEdit edit)
    {
        if (!_ours || edit.EditCase != ConfigEdit.EditOneofCase.DiscordPresence) return false;
        Switch(edit.DiscordPresence.Value);
        return true;
    }

    public static void Take(SetIntegrationSettingsRequest request)
    {
        if (!_ours || request.Id != Id || request.Values.FirstOrDefault(value => value.Key == "presence") is not { } presence) return;
        request.Values.Remove(presence);
        Switch(presence.Value == "true");
    }

    public static bool Clear(string integration)
    {
        if (!_ours || integration != Id) return false;
        Switch(false);
        return true;
    }

    private static void Switch(bool on)
    {
        _on = on;
        if (_config is not null) _config.DiscordPresence = on;
        try { Write(Setting, on); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { WindowLog.Write($"ky card: {error.Message}"); }
        Look();
    }

    // ---- the settings file, which the service reads again when it changes ----

    private static string Settings
    {
        get
        {
            if (Environment.GetEnvironmentVariable("KOPUZ_CONFIG_PATH") is { Length: > 0 } path) return path;
            var folder = Environment.GetEnvironmentVariable("KOPUZ_DB_PATH") is { Length: > 0 } library
                ? Path.GetDirectoryName(library)!
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "kopuz", App.Channel, "config");
            return Path.Combine(folder, "settings.toml");
        }
    }

    /// <summary>A yes or no from above the first [part] of the file.</summary>
    internal static bool? Read(string name)
    {
        if (!File.Exists(Settings)) return null;
        foreach (var line in File.ReadLines(Settings))
        {
            if (line.TrimStart().StartsWith('[')) return null;
            if (Line().Match(line) is { Success: true } found && found.Groups[1].Value == name) return found.Groups[2].Value == "true";
        }
        return null;
    }

    private static void Write(string name, bool on)
    {
        var text = File.Exists(Settings) ? File.ReadAllText(Settings) : "";
        var head = Part().Match(text) is { Success: true } part ? part.Index : text.Length;
        var line = $"{name} = {(on ? "true" : "false")}";
        var old = Line().Matches(text[..head]).FirstOrDefault(found => found.Groups[1].Value == name);
        text = old is null ? line + "\n" + text : text[..old.Index] + line + text[(old.Index + old.Length)..];
        var next = Settings + ".ky";
        File.WriteAllText(next, text, new UTF8Encoding(false));
        File.Move(next, Settings, true);
    }

    [GeneratedRegex(@"^[ \t]*(\w+)[ \t]*=[ \t]*(true|false)\b", RegexOptions.Multiline)] private static partial Regex Line();
    [GeneratedRegex(@"^[ \t]*\[", RegexOptions.Multiline)] private static partial Regex Part();

    // ---- what the card says ----

    private static void Look()
    {
        var daemon = Session.Daemon;
        if (!_ours || !_on || _config is not { } config)
        {
            KyDiscord.Show(false, null);
            return;
        }
        if (daemon.Track is not { Title.Length: > 0 } track || (!daemon.Playing && !_paused))
        {
            KyDiscord.Show(true, null);
            return;
        }
        Picture(track, config);
        if (_waits) return;
        var source = Session.Sources.FirstOrDefault(one => one.Active);
        var place = daemon.PositionMs / 1000d;
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 1000d;
        var speed = daemon.Speed;
        var start = daemon.Playing ? (long)(now - place / speed) : 0;
        var end = daemon.Playing && track is { HasDurationMs: true, DurationMs: > 0, Kind: not TrackKind.Radio } ? (long)(now + (track.DurationMs / 1000d - place) / speed) : 0;
        var link = _next is { } next && (!config.HasDiscordPresenceListenButton || config.DiscordPresenceListenButton) ? next : null;
        KyDiscord.Show(true, new KyDiscord.Card(
            track.Title,
            daemon.Playing ? track.Artist : track.Artist.Length > 0 ? $"{track.Artist} • Paused" : "Paused",
            config.HasDiscordPresenceSource && !config.DiscordPresenceSource ? null : "Kopuz - on " + (source?.Service is { Id: not "folders" } service ? WireText.Render(service.Name, service.Id) : "Local"),
            track.Album, start, end, link is not null && !daemon.Playing ? (long)place : 0, config.DiscordPresenceUploadCover ? _picture : null, link));
    }

    /// <summary>Has the song's cover put where Discord can fetch it, once for each cover.</summary>
    private static void Picture(TrackInfo track, Config config)
    {
        var key = track.Key + "\n" + Art.For(track);
        if (key != _key)
        {
            (_key, _picture, _next, _tries, _again, _waits) = (key, null, null, 0, 0, false);
            _ = FollowAsync(key, track.Key);
        }
        if (_picture is not null || _tries >= 3 || Environment.TickCount64 < _again) return;
        if (Art.For(track) is not { } art || !config.DiscordPresenceUploadCover || Session.Network?.OfflineMode is not (null or OfflineMode.Off)) return;
        _waits = _tries == 0;
        _tries++;
        _again = long.MaxValue;
        _ = PictureAsync(key, art);
    }

    private static async Task PictureAsync(string key, string art)
    {
        var token = Session.Lifetime;
        var upload = Task.Run(() => KyCovers.PublicAsync(art, token), token);
        try
        {
            if (_waits && await Task.WhenAny(upload, Task.Delay(Patience, token)) != upload && key == _key)
            {
                _waits = false;
                Look();
            }
            var url = await upload;
            if (key != _key) return;
            _picture = url;
        }
        catch (Exception error) when (error is OperationCanceledException or ObjectDisposedException) { return; }
        catch (Exception error) { WindowLog.Write($"ky card: {error.GetType().Name} {error.Message}"); }
        if (key != _key) return;
        _waits = false;
        _again = Environment.TickCount64 + 30_000 * _tries;
        Look();
    }

    /// <summary>For songs anybody can play, the card has a button that starts them: this one and what comes after it.</summary>
    private static async Task FollowAsync(string key, string song)
    {
        if (Session.Sources.FirstOrDefault(one => one.Active)?.Service?.Id != "ytmusic") return;
        try
        {
            var queue = await Session.Daemon.Api.GetQueueSnapshotAsync(new GetQueueSnapshotRequest(), cancellationToken: Session.Lifetime);
            var order = queue.ShuffleOrder.Count == queue.Items.Count ? queue.ShuffleOrder.Select(at => queue.Items[(int)at].Key).ToList() : queue.Items.Select(item => item.Key).ToList();
            var at = queue.HasPosition && queue.Position < order.Count && order[(int)queue.Position] == song ? (int)queue.Position : order.IndexOf(song);
            if (at < 0 || key != _key || !Bare().IsMatch(song)) return;
            var next = new StringBuilder(song);
            // Discord takes no longer address than 512; what comes before the songs is some 50 of it.
            foreach (var one in order.Skip(at + 1).Where(one => Bare().IsMatch(one)).TakeWhile(one => next.Length + one.Length < 440)) next.Append(',').Append(one);
            _next = next.ToString();
            Look();
        }
        catch (Exception error) when (error is Grpc.Core.RpcException or OperationCanceledException or ObjectDisposedException) { }
    }

    [GeneratedRegex(@"^[A-Za-z0-9_-]{1,64}$")] private static partial Regex Bare();
}
