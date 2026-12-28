using System.Reflection;
using System.Runtime.InteropServices;
using Kopuz.Controls;
using Kopuz.Pages;
using Kopuz.V1;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>
/// The part of the check that opens things: menus, dialogs, the command list and the mini player, each closed again.
/// Much of the app is behind them. The app's own functions are called by name, and one that is gone is skipped.
/// </summary>
internal static partial class KySelfTest
{
    /// <summary>One step of the check: what goes wrong in it does not keep the next one from running.</summary>
    private static async Task Step(string name, Func<Task> work)
    {
        try { await work(); }
        catch (Exception error) { Fail($"{name}: {(error as TargetInvocationException)?.InnerException ?? error}"); }
    }

    private static object? Call(object on, string name, params object?[] with) => (on as Type ?? on.GetType())
        .GetMethods(BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic)
        .FirstOrDefault(method => method.Name == name && method.GetParameters().Length == with.Length)?.Invoke(on is Type ? null : on, with);

    private static IEnumerable<T> All<T>(DependencyObject of) where T : DependencyObject
    {
        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(of); i++)
        {
            var child = VisualTreeHelper.GetChild(of, i);
            if (child is T one) yield return one;
            foreach (var deeper in All<T>(child)) yield return deeper;
        }
    }

    private static IEnumerable<DependencyObject> Popups(MainWindow window) =>
        VisualTreeHelper.GetOpenPopupsForXamlRoot(window.Content.XamlRoot).Select(popup => popup.Child).OfType<DependencyObject>().ToArray();

    /// <summary>The menus behind a page's buttons.</summary>
    private static async Task MenusAsync(string name, DependencyObject page, Dictionary<string, int[]> shown)
    {
        int[] sum = [0, 0];
        foreach (var button in All<Button>(page).Where(button => button is { Flyout: not null, IsEnabled: true, ActualWidth: > 0 }).Take(8).ToArray())
        {
            button.Flyout.ShowAt(button);
            await Task.Delay(120);
            sum[0]++;
            sum[1] += (button.Flyout as MenuFlyout)?.Items.Count ?? 0;
            button.Flyout.Hide();
            await Task.Delay(60);
        }
        if (sum[0] > 0) shown[$"{name}, menus"] = sum;
    }

    /// <summary>The full player's own buttons, each on and off again.</summary>
    private static async Task PlayerAsync(MainWindow window, Dictionary<string, int[]> shown)
    {
        if (All<KyPlayer>(window.Content).FirstOrDefault() is not { Visibility: Visibility.Visible } player)
        {
            Fail("the full player did not open");
            return;
        }
        shown["the full player"] = Count(player);
        if (Covers(player) == 0) Fail("the full player shows no cover");
        await MenusAsync("the full player", player, shown);
        foreach (var button in new[] { "OnToggleVisualizer", "OnToggleAmbient", "OnToggleFullscreen" })
        {
            Call(player, button, player, new RoutedEventArgs());
            await Task.Delay(400);
            if (button == "OnToggleVisualizer") Call(player, "StepVisualizer");
            Call(player, button, player, new RoutedEventArgs());
            await Task.Delay(400);
        }
        foreach (var side in new[] { SidePane.Queue, SidePane.Lyrics })
        {
            player.SelectSide(side);
            await Task.Delay(300);
            shown[$"the full player, {side}"] = [Count(player)[1]];
        }
    }

    /// <summary>
    /// To the app's own lyrics, as Lyrics+'s settings do it, and back again with the mouse: the button goes away under it,
    /// which once closed the app. It has to be in reach as well, so not under the app's own button.
    /// </summary>
    private static async Task WayBackAsync(MainWindow window, string name, Dictionary<string, long> ms)
    {
        if (Graft.Find<WebView2>(window.Content) is not { CoreWebView2: { } page }) return;
        await page.ExecuteScriptAsync("chrome.webview.postMessage('native')");
        (LyricsView Own, Button Way)? Offered() => All<LyricsView>(window.Content)
            .Select(own => (own, (own.Parent as Panel)?.Children.OfType<Button>().FirstOrDefault(button => button.Content is string text && text.Contains("Lyrics+"))))
            .Where(at => at.Item2 is { ActualWidth: > 0 }).Select(at => ((LyricsView, Button)?)(at.own, at.Item2!)).FirstOrDefault();
        for (var wait = 0; wait < 100 && Offered() is null; wait++) await Task.Delay(50);
        if (Offered() is not var (own, way))
        {
            Fail($"{name}: the app's own lyrics offer no way back");
            return;
        }
        static Windows.Foundation.Rect Of(FrameworkElement at) => at.TransformToVisual(null).TransformBounds(new Windows.Foundation.Rect(0, 0, at.ActualWidth, at.ActualHeight));
        if (own.FindName("ResumeSyncButton") is Button resume)
        {
            var was = resume.Visibility;
            resume.Visibility = Visibility.Visible;
            await Task.Delay(200);
            await PictureAsync(name + ", the way back");
            var (one, other) = (Of(way), Of(resume));
            if (one.Left < other.Right && other.Left < one.Right && one.Top < other.Bottom && other.Top < one.Bottom) Fail($"{name}: the way back lies on \"Resume sync\"");
            resume.Visibility = was;
        }
        // The mouse is taken only on GitHub's machines, never from somebody who works at this one.
        if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") == "true")
        {
            var scale = window.Content.XamlRoot.RasterizationScale;
            for (var round = 0; round < 3 && Offered() is not null; round++)
            {
                var at = Of(way);
                Spot spot = new() { X = (int)((at.X + at.Width / 2) * scale), Y = (int)((at.Y + at.Height / 2) * scale) };
                ClientToScreen(WinRT.Interop.WindowNative.GetWindowHandle(window), ref spot);
                SetCursorPos(spot.X - 2, spot.Y);
                await Task.Delay(150);
                SetCursorPos(spot.X, spot.Y);
                await Task.Delay(150);
                mouse_event(0x0002, 0, 0, 0, 0);
                await Task.Delay(60);
                mouse_event(0x0004, 0, 0, 0, 0);
                foreach (var step in new[] { 1, 2, 60, 120 })
                {
                    await Task.Delay(100);
                    SetCursorPos(spot.X - step, spot.Y - step);
                }
                await Task.Delay(500);
            }
            if (Offered() is not null) Fail($"{name}: the way back does not take a click");
        }
        else (Microsoft.UI.Xaml.Automation.Peers.FrameworkElementAutomationPeer.CreatePeerForElement(way) as Microsoft.UI.Xaml.Automation.Provider.IInvokeProvider)?.Invoke();
        await LyricsAsync(window, name, ms);
        await PictureAsync(name);
    }

    /// <summary>A picture of the screen among the results: selftest.ps1 takes it when it finds the name in this file.</summary>
    private static async Task PictureAsync(string name)
    {
        if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true" || Path.GetDirectoryName(Report) is not { Length: > 0 } folder) return;
        var ask = Path.Combine(folder, "picture");
        File.WriteAllText(ask + ".new", name);
        File.Move(ask + ".new", ask, true);
        for (var wait = 0; wait < 40 && File.Exists(ask); wait++) await Task.Delay(50);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Spot { public int X, Y; }

    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref Spot at);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern void mouse_event(uint what, int x, int y, uint data, nuint extra);

    private static async Task HandsAsync(MainWindow window, TrackInfo? song, Dictionary<string, int[]> shown)
    {
        async Task Dialog(string name, object on, string method, params object?[] with) => await Step(name, async () =>
        {
            if (Call(on, method, with) is not Task task) return;
            ContentDialog? open = null;
            for (var wait = 0; wait < 100 && !task.IsCompleted && (open = Popups(window).OfType<ContentDialog>().FirstOrDefault()) is null; wait++) await Task.Delay(50);
            if (open is null)
            {
                await task.WaitAsync(TimeSpan.FromSeconds(1));
                Fail($"{name} did not open");
                return;
            }
            await Task.Delay(400);
            shown[name] = Count(open);
            open.Hide();
            await task.WaitAsync(TimeSpan.FromSeconds(5));
            await Task.Delay(150);
        });

        Session.Navigate(typeof(SongsPage), null);
        await Task.Delay(700);
        await Step("song menu", async () =>
        {
            if (window.KyPage is not DependencyObject page || All<ListViewItem>(page).FirstOrDefault(row => row.Content is TrackItem) is not { Content: TrackItem item } at) return;
            if (Call(typeof(Actions), "TrackMenu", item) is not MenuFlyout menu) return;
            menu.ShowAt(at);
            await Task.Delay(300);
            // A menu is a window of its own and has to follow the interface size (WindowScale.cs).
            var size = window.InterfaceSize;
            menu.Hide();
            window.InterfaceSize = 1.25;
            await Task.Delay(400);
            menu.ShowAt(at);
            await Task.Delay(500);
            var scales = WindowScale.PopupScales();
            if (window.CanResizeInterface && scales.Any(scale => Math.Abs(scale - window.Content.XamlRoot.RasterizationScale) > .01)) Fail($"a menu is drawn at {string.Join(", ", scales)} and the app at {window.Content.XamlRoot.RasterizationScale}");
            window.InterfaceSize = size;
            shown["song menu"] = [menu.Items.Count, menu.Items.OfType<MenuFlyoutSubItem>().Sum(sub => sub.Items.Count)];
            menu.Hide();
            await Task.Delay(150);
        });
        if (song is not null)
        {
            await Dialog("song information", typeof(Actions), "ShowInfoAsync", song);
            await Dialog("song tags", typeof(Actions), "EditMetadataAsync", song);
        }
        await Dialog("a new playlist", typeof(Actions), "CreatePlaylistAsync", null, null);
        await Dialog("the Home layout", typeof(HomeSections), "EditAsync");
        await Dialog("a new theme", typeof(ThemeEditor), "EditAsync", null, null, null);
        await Dialog("a question", typeof(Dialogs), "ConfirmAsync", "Title", "Message", "Yes", false);
        await Step("the command list", async () =>
        {
            window.TogglePalette();
            await Task.Delay(500);
            if (All<CommandPalette>(window.Content).FirstOrDefault() is { } palette)
            {
                if (All<TextBox>(palette).FirstOrDefault() is { } box) box.Text = "song";
                await Task.Delay(700);
                shown["the command list"] = Count(palette);
            }
            window.TogglePalette();
            await Task.Delay(300);
        });
        await Step("the mini player", async () =>
        {
            window.EnterMiniPlayer();
            await Task.Delay(700);
            if (!window.IsMiniPlayerOpen) Fail("the mini player did not open");
            window.AppWindow.SetPresenter(AppWindowPresenterKind.Default);
            await Task.Delay(700);
        });
    }
}
