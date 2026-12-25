using System.Globalization;
using System.Text.Json;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Kopuz.KY;

/// <summary>
/// One list of favorites for this PC's library and a Jellyfin server with the same songs. Our helper does the work
/// (kyopuz/helper/src/hearts.rs); this has the switch in Settings › Library and says when it is time.
/// Off until somebody turns it on, for it writes to the Jellyfin account.
/// </summary>
internal static class KyHearts
{
    private static readonly string Switch = Path.Combine(App.SettingsPath, "ky-favorites");
    private static readonly TimeSpan Soon = TimeSpan.FromSeconds(3), Later = TimeSpan.FromHours(1);

    private static DispatcherQueueTimer? _timer;
    private static bool _busy, _again;
    private static string _said = "";

    private static event Action? Changed;

    private static bool On => File.Exists(Switch);

    public static void Begin(Window window)
    {
        if (!KyUpdates.Here || _timer is not null) return;
        _timer = window.DispatcherQueue.CreateTimer();
        _timer.Interval = Later;
        _timer.Tick += async (_, _) =>
        {
            // Now and then even when nothing happens here: a heart may have been given on the phone.
            _timer.Interval = Later;
            await LookAsync();
        };
        Session.FavoritesChanged += Wake;
        Session.SourceChanged += Wake;
        window.Closed += (_, _) =>
        {
            _timer.Stop();
            Session.FavoritesChanged -= Wake;
            Session.SourceChanged -= Wake;
        };
        if (On) Wake();
    }

    /// <summary>In a moment, and once for many changes in a row.</summary>
    private static void Wake()
    {
        if (_timer is null || !On) return;
        _timer.Stop();
        _timer.Interval = Soon;
        _timer.Start();
    }

    private static async Task LookAsync()
    {
        if (!On || !Session.Daemon.Connected) return;
        if (_busy)
        {
            _again = true;
            return;
        }
        _busy = true;
        try
        {
            _said = Told(await AskAsync());
        }
        catch (Exception error)
        {
            WindowLog.Write($"ky favorites: {error.Message}");
            _said = "This didn't work just now. It is tried again by itself.";
        }
        _busy = false;
        Changed?.Invoke();
        if (!_again) return;
        _again = false;
        Wake();
    }

    private static async Task<JsonElement> AskAsync(params string[] more)
    {
        var line = await KyUpdates.RunAsync(null, ["hearts", "--pid", Environment.ProcessId.ToString(CultureInfo.InvariantCulture), "--socket", Daemon.PipeName, .. more]);
        using var answer = JsonDocument.Parse(line);
        return answer.RootElement.Clone();
    }

    private static string Text(JsonElement of, string name) => of.TryGetProperty(name, out var value) ? value.GetString() ?? "" : "";

    private static int Count(JsonElement of, string name) => of.TryGetProperty(name, out var value) && value.TryGetInt32(out var number) ? number : 0;

    private static string Songs(int count) => count == 1 ? "1 song" : $"{count:N0} songs";

    private static string Told(JsonElement answer)
    {
        switch (Text(answer, "state"))
        {
            case "no-login": return "There is no Jellyfin server to share them with, or KYopuz has no login for it yet.";
            case "waiting": return "Choose the library on this PC once, so that its favorites are known.";
            case "failed": return "Jellyfin can't be reached right now. It is tried again by itself.";
        }
        if (answer.TryGetProperty("held", out var held) && held.ValueKind == JsonValueKind.True)
            return "Many favorites were gone from one side at once. That looked like an accident, so they were put back.";
        var wait = Count(answer, "waiting");
        return wait > 0 ? $"{Songs(wait)} changed on Jellyfin. This PC's library takes that over the next time you choose it." : "Both sides have the same favorites.";
    }

    /// <summary>The card in Settings › Library.</summary>
    public static void Fill(StackPanel body, string name)
    {
        if (!KyUpdates.Here) return;
        var toggle = new ToggleSwitch { IsOn = On, OnContent = WireText.T("On"), OffContent = WireText.T("Off"), MinWidth = 0 };
        AutomationProperties.SetName(toggle, "Same favorites here and on Jellyfin");
        var card = KyUpdates.Card(body, "\uEB51", toggle);
        card.Name = name;
        // Right below the music sources, which it is about.
        body.Children.Remove(card);
        body.Children.Insert(Math.Min(2, body.Children.Count), card);
        var asking = false;
        void Show() => KyUpdates.Say(card, "Same favorites here and on Jellyfin", asking ? "Comparing both sides…"
            : "A song you favorite on one side is a favorite on the other, and removing it counts too. For songs that are the same files on both." + (On && _said.Length > 0 ? "\n" + _said : ""));
        Show();
        toggle.Toggled += async (_, _) =>
        {
            if (toggle.IsOn == On) return;
            try
            {
                if (!toggle.IsOn) File.Delete(Switch);
                else
                {
                    (asking, toggle.IsEnabled) = (true, false);
                    Show();
                    var yes = await AgreeAsync();
                    (asking, toggle.IsEnabled) = (false, true);
                    if (yes)
                    {
                        File.WriteAllText(Switch, "");
                        Wake();
                    }
                    else toggle.IsOn = false;
                }
            }
            catch (Exception error)
            {
                WindowLog.Write($"ky favorites: {error.Message}");
                (asking, toggle.IsEnabled) = (false, true);
                toggle.IsOn = On;
                Session.Notify("That didn't work: " + error.Message, InfoBarSeverity.Warning);
            }
            Show();
        };
        toggle.Loaded += (_, _) =>
        {
            Changed -= Show;
            Changed += Show;
        };
        toggle.Unloaded += (_, _) => Changed -= Show;
    }

    /// <summary>Says what will happen before anything does.</summary>
    private static async Task<bool> AgreeAsync()
    {
        var answer = await AskAsync("--look");
        if (Text(answer, "state") != "look")
        {
            await Dialogs.ShowAsync(Dialogs.Create("Not yet", Told(answer), "", "Close"));
            return false;
        }
        var (there, here) = (Count(answer, "server"), Count(answer, "local"));
        var known = answer.TryGetProperty("here", out var now) && now.ValueKind == JsonValueKind.True;
        return await Dialogs.ConfirmAsync("Make one list of favorites?",
            $"Already on both sides: {Songs(Count(answer, "both"))}.\nAdded to Jellyfin: {Songs(there)}.\nAdded to this PC's library: {Songs(here)}{(known ? "" : ", once you choose it, and only those it has")}.\n\nNothing is removed now, and a copy of both lists is saved first. From then on, a favorite you remove on one side goes on the other too.",
            "Make one list");
    }
}
