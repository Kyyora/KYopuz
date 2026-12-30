using System.Text.Json;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Kopuz.KY;

/// <summary>
/// The way in for the KYopuz app on an iPhone or iPad. Our helper does the work in a small process of its own, also
/// while this app is closed (kyopuz/helper/src/phone); this has the switch in Settings › General.
/// </summary>
internal static class KyPhone
{
    private static readonly TimeSpan Soon = TimeSpan.FromSeconds(6), Again = TimeSpan.FromSeconds(10);

    private static DispatcherQueueTimer? _once;

    /// <summary>Once the app has settled: makes sure that the connection is this version's, if it is on.</summary>
    public static void Begin(DispatcherQueue queue)
    {
        if (!KyUpdates.Here || _once is not null) return;
        _once = queue.CreateTimer();
        _once.Interval = Soon;
        _once.IsRepeating = false;
        _once.Tick += async (_, _) =>
        {
            try
            {
                await AskAsync("keep", "--socket", Daemon.PipeName);
            }
            catch (Exception error)
            {
                WindowLog.Write($"ky phone: {error.Message}");
            }
        };
        _once.Start();
    }

    private static async Task<JsonElement> AskAsync(params string[] words)
    {
        var line = await KyUpdates.RunAsync(null, ["phone", .. words]);
        using var answer = JsonDocument.Parse(line);
        return answer.RootElement.Clone();
    }

    private static bool Is(JsonElement of, string name) => of.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.True;

    private static long? Number(JsonElement of, string name) => of.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var number) ? number : null;

    private const string Title = "iPhone and iPad", What = "Plays this PC's music in the KYopuz app on your iPhone or iPad, also while KYopuz is closed here.";

    /// <summary>How it stands, in words.</summary>
    private static string Told(JsonElement state)
    {
        if (!Is(state, "on")) return What + " It needs Tailscale on this PC and on the phone, and every device in your Tailscale network can then use it.";
        if (!Is(state, "tailscale")) return What + "\nTailscale is off on this PC, so no phone gets through. Turn it on, and this works again by itself.";
        var address = state.TryGetProperty("address", out var at) ? at.GetString() ?? "" : "";
        var colon = address.LastIndexOf(':');
        if (colon < 0) return What;
        var port = address[(colon + 1)..];
        if (!Is(state, "listening")) return What + $"\nIt could not start yet. If this stays, another program is using port {port}.";
        var now = Number(state, "now") ?? 0;
        var used = now == 1 ? "1 device is connected." : now > 1 ? $"{now} devices are connected."
            : Number(state, "last") is { } ago ? $"Last used {Ago(ago)}." : "No device has connected since it started.";
        return What + $"\nIn the app, type {address[..colon]} as the address and {port} as the port. {used}";
    }

    private static string Ago(long seconds) => seconds switch
    {
        < 90 => "a moment ago",
        < 90 * 60 => $"{(seconds + 30) / 60} minutes ago",
        < 36 * 3600 => $"{(seconds + 1800) / 3600} hours ago",
        _ => $"{(seconds + 43200) / 86400} days ago",
    };

    /// <summary>The card in Settings › General.</summary>
    public static void Fill(StackPanel body, string name)
    {
        if (!KyUpdates.Here) return;
        var toggle = new ToggleSwitch { OnContent = WireText.T("On"), OffContent = WireText.T("Off"), MinWidth = 0, IsEnabled = false, Tag = "ky-phone" };
        AutomationProperties.SetName(toggle, Title);
        var card = KyUpdates.Card(body, "\uE8EA", toggle);
        card.Name = name;
        body.Children.Remove(card);
        body.Children.Insert(Math.Min(1, body.Children.Count), card);
        KyUpdates.Say(card, Title, What);
        var (setting, busy) = (false, false);

        async Task AskAndShow(params string[] words)
        {
            if (busy) return;
            busy = true;
            try
            {
                var state = await AskAsync(words);
                KyUpdates.Say(card, Title, Told(state));
                setting = true;
                toggle.IsOn = Is(state, "on");
                setting = false;
            }
            catch (Exception error)
            {
                WindowLog.Write($"ky phone: {error.Message}");
                KyUpdates.Say(card, Title, "This didn't work just now: " + error.Message);
            }
            (busy, toggle.IsEnabled) = (false, true);
        }

        toggle.Toggled += async (_, _) =>
        {
            if (setting) return;
            toggle.IsEnabled = false;
            // One look may still be under way; this one counts.
            while (busy) await Task.Delay(50);
            await (toggle.IsOn ? AskAndShow("on", "--socket", Daemon.PipeName) : AskAndShow("off"));
        };
        var look = card.DispatcherQueue.CreateTimer();
        look.Interval = Again;
        look.Tick += async (_, _) => await AskAndShow("status");
        card.Loaded += async (_, _) =>
        {
            look.Start();
            await AskAndShow("status");
        };
        card.Unloaded += (_, _) => look.Stop();
    }
}
