namespace Kopuz.Pages;

public sealed partial class SettingsPage
{
    /// <summary>Opens the settings at one of their tabs.</summary>
    internal static void KyShow(string category)
    {
        _category = category;
        if (Session.Window.KyPage is SettingsPage shown) shown.Reload();
        else Session.Navigate(typeof(SettingsPage));
    }
}
