using Microsoft.UI.Xaml.Controls;

namespace Kopuz.Pages;

public sealed partial class SettingsPage
{
    internal StackPanel KyBody => _body;

    /// <summary>Opens the settings at one of their tabs.</summary>
    internal static void KyShow(string category)
    {
        _category = category;
        if (Session.Window.KyPage is SettingsPage shown) shown.Reload();
        else Session.Navigate(typeof(SettingsPage));
    }
}
