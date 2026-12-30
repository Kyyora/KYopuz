using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using Kopuz.Controls;
using Kopuz.Pages;
using Kopuz.V1;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media.Imaging;
using Color = Windows.UI.Color;

namespace Kopuz.KY;

/// <summary>
/// The part of the check that uses the app as somebody does all day: one song after another with covers of every
/// brightness, closing it to the notification area and back, and switches turned on and off again with the mouse.
/// </summary>
internal static partial class KySelfTest
{
    [DllImport("user32.dll")] private static extern bool PostMessageW(IntPtr window, uint what, nint one, nint two);

    /// <summary>What it took, in milliseconds, and how well the words could be read: another machine gives other numbers.</summary>
    private static readonly Dictionary<string, int[]> Lag = [];

    private static readonly bool OnGitHub = Environment.GetEnvironmentVariable("GITHUB_ACTIONS") == "true";

    /// <summary>How long the window did not answer, asked over and over from outside: the longest time, and all that was longer than a frame.</summary>
    private sealed class Pulse : IDisposable
    {
        private readonly Thread _asks;
        private volatile bool _over;
        public double Longest, Late;

        public Pulse(DispatcherQueue queue)
        {
            _asks = new Thread(() =>
            {
                using var answered = new AutoResetEvent(false);
                while (!_over)
                {
                    var clock = Stopwatch.StartNew();
                    if (!queue.TryEnqueue(DispatcherQueuePriority.High, () => answered.Set())) return;
                    answered.WaitOne(20000);
                    var took = clock.Elapsed.TotalMilliseconds;
                    if (took > Longest) Longest = took;
                    if (took > 16) Late += took;
                    Thread.Sleep(3);
                }
            }) { IsBackground = true };
            _asks.Start();
        }

        public void Dispose()
        {
            _over = true;
            _asks.Join(1000);
        }
    }

    private static async Task WearAsync(MainWindow window, Dictionary<string, int[]> shown)
    {
        await Step("scrolling", () => ScrollAsync(window));
        await Step("song after song", () => SongAfterSongAsync(window));
        await Step("the notification area", () => AreaAsync(window));
        await Step("switches", () => SwitchesAsync(window, shown));
        await Step("menus under the mouse", () => FlurryAsync(window));
    }

    /// <summary>Quickly through the long lists: how long the window does not answer meanwhile.</summary>
    private static async Task ScrollAsync(MainWindow window)
    {
        foreach (var (name, type) in new[] { ("songs", typeof(SongsPage)), ("albums", typeof(AlbumsPage)) })
        {
            Session.Navigate(type, null);
            await Task.Delay(900);
            if (window.KyPage is not DependencyObject page || All<ScrollViewer>(page).MaxBy(one => one.ScrollableHeight) is not { ScrollableHeight: > 0 } view) continue;
            using var pulse = new Pulse(window.DispatcherQueue);
            var to = view.VerticalOffset;
            for (var step = 0; step < 90; step++)
            {
                view.ChangeView(null, to += 260, null, true);
                await Task.Delay(16);
            }
            Lag[$"scrolling, {name}"] = [(int)pulse.Longest, (int)pulse.Late, (int)view.VerticalOffset];
            if (view.VerticalOffset < 500) Fail($"{name}: the list does not scroll");
        }
    }

    /// <summary>
    /// Menus, tooltips and the side pane come and go while the mouse races over them: Windows App SDK 1.6 ended the app
    /// when the mouse was over one that was just going away (KyGuard.cs).
    /// </summary>
    private static async Task FlurryAsync(MainWindow window)
    {
        if (KyGuard.On == false) Fail("the guard does not know this Windows App SDK any more (KyGuard.cs)");
        if (!OnGitHub) return;
        Session.Navigate(typeof(SongsPage), null);
        await Task.Delay(700);
        var handle = WinRT.Interop.WindowNative.GetWindowHandle(window);
        Spot corner = default;
        ClientToScreen(handle, ref corner);
        var scale = window.Content.XamlRoot.RasterizationScale;
        var (wide, high) = ((int)(window.Content.ActualSize.X * scale), (int)(window.Content.ActualSize.Y * scale));
        var over = false;
        var races = new Thread(() =>
        {
            for (var turn = 0.0; !Volatile.Read(ref over); turn += .13)
            {
                SetCursorPos(corner.X + (int)(wide * (.5 + .16 * Math.Cos(turn))), corner.Y + (int)(high * (.45 + .2 * Math.Sin(turn * 1.7))));
                Thread.Sleep(1);
            }
        }) { IsBackground = true };
        races.Start();
        var seconds = int.TryParse(Environment.GetEnvironmentVariable("KYOPUZ_SELFTEST_FLURRY"), out var asked) ? asked : 8;
        var clock = Stopwatch.StartNew();
        var rounds = 0;
        try
        {
            while (clock.Elapsed.TotalSeconds < seconds)
            {
                var menu = new MenuFlyout { AreOpenCloseAnimationsEnabled = rounds % 2 == 0 };
                for (var item = 0; item < 12; item++) menu.Items.Add(new MenuFlyoutItem { Text = $"Item {item}" });
                menu.ShowAt(window.Content, new Windows.Foundation.Point(window.Content.ActualSize.X * .45, window.Content.ActualSize.Y * .3));
                await Task.Delay(20 + rounds % 7 * 9);
                menu.Hide();
                if (rounds % 3 == 0)
                {
                    var tip = new ToolTip { Content = "A tooltip", Placement = Microsoft.UI.Xaml.Controls.Primitives.PlacementMode.Mouse };
                    ToolTipService.SetToolTip(window.Content, tip);
                    tip.IsOpen = true;
                    await Task.Delay(25);
                    tip.IsOpen = false;
                    ToolTipService.SetToolTip(window.Content, null);
                }
                if (rounds % 10 == 0) window.SetPane(rounds % 20 == 0 ? SidePane.Lyrics : SidePane.None);
                await Task.Delay(8);
                rounds++;
            }
        }
        finally
        {
            Volatile.Write(ref over, true);
            races.Join(1000);
            window.SetPane(SidePane.None);
        }
        Lag["menus under the mouse"] = [rounds, KyGuard.On == true ? 1 : 0];
    }

    /// <summary>The theme that follows the cover, on a full page, as one song follows the other. Every cover has to leave the words readable.</summary>
    private static async Task SongAfterSongAsync(MainWindow window)
    {
        await SettingsPage.ApplyAsync(new ConfigEdit { Theme = "album-art" });
        await SettingsPage.ApplyAsync(new ConfigEdit { CoverArtBackground = true });
        await SettingsPage.ApplyAsync(new ConfigEdit { CoverArtBlur = 5 });
        await SettingsPage.ApplyAsync(new ConfigEdit { CoverArtDarkening = 40 });
        var api = Session.Daemon.Api;
        var found = await api.GetTracksAsync(new TracksRequest { Page = new V1.Page { Limit = 200 } });
        // Two of each album: the second one changes nothing about the colours.
        var songs = found.Items.GroupBy(track => track.AlbumId).Where(album => album.Count() > 1).Take(6).SelectMany(album => album.Take(2)).ToArray();
        if (songs.Length < 6) return;
        var kept = KyHaze.On;
        foreach (var (page, type) in new[] { ("songs", typeof(SongsPage)), ("albums", typeof(AlbumsPage)), ("settings", typeof(SettingsPage)) })
        {
            Session.Navigate(type, null);
            await Task.Delay(1200);
            foreach (var haze in page == "songs" ? new[] { false, true } : [false])
            {
                KyHaze.On = haze;
                double longest = 0, late = 0, same = 0;
                for (var at = 0; at < songs.Length; at++)
                {
                    using (var pulse = new Pulse(window.DispatcherQueue))
                    {
                        var keys = new QueueContext.Types.TrackKeys();
                        keys.Keys.Add(songs[at].Key);
                        Session.Daemon.Play(new QueueContext { Tracks = keys });
                        for (var wait = 0; wait < 40 && Session.Daemon.Track?.Key?.ToString() != songs[at].Key.ToString(); wait++) await Task.Delay(25);
                        await Task.Delay(page == "songs" ? 1100 : 500);
                        longest = Math.Max(longest, pulse.Longest);
                        late += pulse.Late;
                        if (at % 2 == 1) same += pulse.Late;
                    }
                    if (page == "songs" && at % 2 == 0 && Session.Daemon.Track is { } now) Readable(window, $"{now.Album}, {(haze ? "haze" : "picture")}");
                }
                Lag[$"song after song, {page}{(haze ? ", haze" : "")}"] = [(int)longest, (int)late / songs.Length, (int)same / (songs.Length / 2)];
            }
        }
        KyHaze.On = kept;
    }

    /// <summary>The words that lie straight on the cover, on the spot of it that suits them least.</summary>
    private static void Readable(MainWindow window, string name)
    {
        if (window.BackdropPicture is not WriteableBitmap picture || typeof(MainWindow).GetField("_backdropScrim", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(window) is not Border { Background: { } over }) return;
        var scrim = over switch { Microsoft.UI.Xaml.Media.SolidColorBrush flat => flat.Color, Microsoft.UI.Xaml.Media.GradientBrush { GradientStops: [var first, ..] } => first.Color, _ => default };
        var dark = window.Look != Look.Kopuz ? (window.Content as FrameworkElement)?.ActualTheme != ElementTheme.Light : window.CurrentPalette.Dark;
        static Color Over(Color under, Color top)
        {
            byte Mix(byte low, byte high) => (byte)Math.Round(high * top.A / 255.0 + low * (1 - top.A / 255.0));
            return Color.FromArgb(255, Mix(under.R, top.R), Mix(under.G, top.G), Mix(under.B, top.B));
        }
        var pixels = picture.PixelBuffer.ToArray();
        var (worst, light) = (default(Color), dark ? -1.0 : 2.0);
        for (var i = 0; i + 3 < pixels.Length; i += 4 * 7)
        {
            var spot = Over(Color.FromArgb(255, pixels[i + 2], pixels[i + 1], pixels[i]), scrim);
            var here = Theme.RelativeLuminance(spot);
            if (dark ? here > light : here < light) (worst, light) = (spot, here);
        }
        var least = 99.0;
        var which = "";
        foreach (var key in KyLook.On ? new[] { "TextFillColorPrimaryBrush", "TextFillColorSecondaryBrush", "TextFillColorTertiaryBrush", "KyCaption", "KyFaint", "KyStrong" } : ["TextFillColorPrimaryBrush", "TextFillColorSecondaryBrush"])
            if (Theme.Brush(key) is Microsoft.UI.Xaml.Media.SolidColorBrush ink && Theme.Contrast(Over(worst, ink.Color), worst) is var ratio && ratio < least) (least, which) = (ratio, key);
        // The words of a song's row as they really stand there: some looks make them fainter once more.
        if (window.KyPage is DependencyObject page && All<TrackRow>(page).FirstOrDefault(row => row.ActualHeight > 0) is { } song)
            foreach (var word in All<TextBlock>(song).Where(word => word is { Text.Length: > 0, ActualWidth: > 0, Visibility: Visibility.Visible } && word.Text.Any(char.IsLetterOrDigit)))
            {
                if (word.Foreground is not Microsoft.UI.Xaml.Media.SolidColorBrush ink) continue;
                var clear = ink.Opacity;
                for (DependencyObject at = word; at is UIElement part && at != (DependencyObject)song; at = Microsoft.UI.Xaml.Media.VisualTreeHelper.GetParent(at)) clear *= part.Opacity;
                if (clear > .05 && Theme.Contrast(Over(worst, Color.FromArgb((byte)(ink.Color.A * clear), ink.Color.R, ink.Color.G, ink.Color.B)), worst) is var ratio && ratio < least) (least, which) = (ratio, $"\"{word.Text}\" in a row");
            }
        Lag[$"readable, {name}"] = [(int)(least * 100), worst.R, worst.G, worst.B];
        if (least < 4.4) Fail($"{name}: {which} is hard to read on the cover ({least:0.0} to 1)");
    }

    /// <summary>With "keep running in the notification area" on, closing the window hides it, and it comes back.</summary>
    private static async Task AreaAsync(MainWindow window)
    {
        await SettingsPage.ApplyAsync(new ConfigEdit { MinimizeToTray = true });
        for (var wait = 0; wait < 60 && Session.Config?.MinimizeToTray != true; wait++) await Task.Delay(50);
        if (Session.Config?.MinimizeToTray != true)
        {
            Fail("\"keep running in the notification area\" can't be turned on");
            return;
        }
        for (var round = 0; round < 2; round++)
        {
            PostMessageW(WinRT.Interop.WindowNative.GetWindowHandle(window), 0x0010, 0, 0);   // what the X does
            for (var wait = 0; wait < 60 && window.AppWindow.IsVisible; wait++) await Task.Delay(50);
            if (window.AppWindow.IsVisible) Fail("the window does not close to the notification area");
            if (typeof(MainWindow).GetField("_tray", BindingFlags.Instance | BindingFlags.NonPublic)?.GetValue(window) is null) Fail("there is no icon in the notification area");
            await Task.Delay(300);
            Call(window, "ShowFromTray");
            for (var wait = 0; wait < 60 && !window.AppWindow.IsVisible; wait++) await Task.Delay(50);
            if (!window.AppWindow.IsVisible) Fail("the window does not come back from the notification area");
            await Task.Delay(500);
        }
        await SettingsPage.ApplyAsync(new ConfigEdit { MinimizeToTray = false });
        await Task.Delay(300);
    }

    /// <summary>
    /// A switch pressed with a hand that keeps still and with one that moves a little, on and off again: each press has to
    /// turn it once. The mouse is taken only on GitHub's machines, never from somebody who works at this one.
    /// </summary>
    private static async Task SwitchesAsync(MainWindow window, Dictionary<string, int[]> shown)
    {
        if (!OnGitHub) return;
        Session.Navigate(typeof(HomePage));
        await Task.Delay(300);
        Session.Navigate(typeof(SettingsPage), null);
        await Task.Delay(700);
        SettingsPage.KyShow("General");
        await Task.Delay(700);
        var handle = WinRT.Interop.WindowNative.GetWindowHandle(window);
        var area = window.Content.ActualSize;
        // Asked for anew each time: a moment after a change the page is built again, with other switches. Not the one for
        // the phone: without Tailscale on the machine it turns itself back.
        ToggleSwitch[] Toggles() => window.KyPage is DependencyObject page ? All<ToggleSwitch>(page).Where(one => one is { IsEnabled: true, ActualWidth: > 0, Tag: not "ky-phone" }).ToArray() : [];
        var turned = 0;
        var pressed = 0;
        for (var which = 0; which < Math.Min(3, Toggles().Length); which++)
        {
            Toggles()[which].StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = .5 });
            await Task.Delay(500);
            foreach (var drift in new[] { 0, 1, 3 })
                for (var round = 0; round < 2; round++)
                {
                    if (Toggles() is not { } now || now.Length <= which || now[which] is not { } toggle) return;
                    if (All<Microsoft.UI.Xaml.Controls.Primitives.Thumb>(toggle).FirstOrDefault() is not { } thumb) return;
                    // Two words beside each other: the one that is not chosen is the one to press.
                    var half = All<TextBlock>(toggle).FirstOrDefault(word => word.Name == (toggle.IsOn ? "OffWord" : "OnWord"));
                    FrameworkElement aim = half is null ? thumb : half;
                    var at = aim.TransformToVisual(null).TransformPoint(new Windows.Foundation.Point(aim.ActualWidth / 2, aim.ActualHeight / 2));
                    if (at.Y < 0 || at.Y > area.Y) return;
                    var scale = window.Content.XamlRoot.RasterizationScale;
                    Spot spot = new() { X = (int)(at.X * scale), Y = (int)(at.Y * scale) };
                    ClientToScreen(handle, ref spot);
                    var was = toggle.IsOn;
                    SetCursorPos(spot.X - 3, spot.Y);
                    await Task.Delay(80);
                    SetCursorPos(spot.X, spot.Y);
                    await Task.Delay(80);
                    mouse_event(0x0002, 0, 0, 0, 0);
                    await Task.Delay(40);
                    for (var step = 1; step <= drift; step++)
                    {
                        SetCursorPos(spot.X + step, spot.Y);
                        await Task.Delay(20);
                    }
                    mouse_event(0x0004, 0, 0, 0, 0);
                    // Past the page's own building anew, so that the next press does not fall into it.
                    await Task.Delay(1600);
                    pressed++;
                    if (Toggles() is { } then && then.Length > which && then[which].IsOn != was) turned++;
                    else Fail($"switch {which + 1} stays {(was ? "on" : "off")} when it is pressed{(drift > 0 ? $" and the mouse moves by {drift}" : "")}");
                }
        }
        shown["switches"] = [pressed, turned];
        if (Session.Config?.MinimizeToTray != false) Fail("\"keep running in the notification area\" was turned off and is still on");
        if (pressed == 0) Fail("no switch was found to press");
        await PictureAsync("switches");
    }
}
