using System.Security.Cryptography;
using System.Text;
using H.NotifyIcon;
using Microsoft.UI.Windowing;

namespace Kopuz.KY;

/// <summary>
/// The icon in the notification area. Windows ties its number to the folder of the program that first used it, and every
/// version of KYopuz has a folder of its own: with one number for all, Windows refused the icon and closing the window
/// ended the app.
/// </summary>
internal static class KyTray
{
    private static bool _there;

    /// <summary>A number of this version's own.</summary>
    public static Guid Id(Guid channel) =>
        new(SHA256.HashData(Encoding.UTF8.GetBytes($"{channel}|{Environment.ProcessPath?.ToLowerInvariant()}")).AsSpan(0, 16));

    /// <summary>Shows the icon. Without one the app goes on; it only can't hide its window then.</summary>
    public static void Create(TaskbarIcon icon)
    {
        _there = false;
        for (var round = 0; round < 2 && !_there; round++)
        {
            try
            {
                if (round > 0) icon.Id = Guid.NewGuid();
                icon.ForceCreate(enablesEfficiencyMode: false);
                _there = true;
            }
            catch (Exception error)
            {
                WindowLog.Write($"ky tray: {error.GetType().Name} {error.Message}");
            }
        }
    }

    /// <summary>A window without an icon to bring it back would be lost, so it goes to the taskbar instead.</summary>
    public static void Hide(AppWindow window)
    {
        if (_there) window.Hide();
        else if (window.Presenter is OverlappedPresenter presenter) presenter.Minimize();
    }
}
