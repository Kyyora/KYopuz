using System.Reflection;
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
