using Microsoft.UI.Xaml.Controls;

namespace Kopuz.KY;

/// <summary>Both directions for every order a list can have; the app offers one of them for most.</summary>
internal static class KySort
{
    // The orders of the album and artist pages that were turned around.
    private static readonly HashSet<(Type Page, int Order)> Turned = [];

    /// <summary>What the two directions of an order are called, the one from low to high first.</summary>
    private static (string Up, string Down) Ways(string order) => order switch
    {
        "Title" or "Artist" or "Album" or "Name" => ("A to Z", "Z to A"),
        "Recently added" or "Recent" or "Year" => ("Oldest first", "Newest first"),
        "Most played" or "Most songs" or "Most albums" => ("Fewest first", "Most first"),
        "Duration" => ("Shortest first", "Longest first"),
        _ => ("Ascending", "Descending"),
    };

    /// <summary>Puts the two directions under the orders of a sort menu, the usual one first.</summary>
    public static void Add(MenuFlyout menu, string order, bool usual, bool down, Action<bool> choose, bool none = false)
    {
        for (var at = menu.Items.Count - 1; at >= 0; at--)
            if (menu.Items[at].Name.StartsWith("KyWay", StringComparison.Ordinal)) menu.Items.RemoveAt(at);
        if (none) return;
        menu.Items.Add(new MenuFlyoutSeparator { Name = "KyWayLine" });
        var (up, back) = Ways(order);
        foreach (var way in new[] { usual, !usual })
        {
            var item = new RadioMenuFlyoutItem { Name = $"KyWay{way}", Text = WireText.T(way ? back : up), GroupName = "way", IsChecked = way == down };
            item.Click += (_, _) =>
            {
                if (way != down) choose(way);
            };
            menu.Items.Add(item);
        }
    }

    /// <summary>The order's name, with its direction when that is not the usual one.</summary>
    public static string Label(string order, bool usual, bool down) => usual == down ? WireText.T(order) : $"{WireText.T(order)}, {WireText.T(down ? Ways(order).Down : Ways(order).Up)}";

    /// <summary>The direction an album or artist page reads its order in.</summary>
    public static bool Down(object page, int order, bool usual) => usual != Turned.Contains((page.GetType(), order));

    /// <summary>The same for the sort menu of such a page.</summary>
    public static void Page(object page, MenuFlyout menu, TextBlock label, string[] orders, int order, Action reload)
    {
        if (order < 0 || order >= orders.Length) return;
        var name = orders[order];
        var usual = name is "Year" or "Recent" or "Most songs" or "Most albums";
        var down = Down(page, order, usual);
        label.Text = $"{WireText.T("Sort:")} {Label(name, usual, down)}";
        Add(menu, name, usual, down, way =>
        {
            if (way == usual) Turned.Remove((page.GetType(), order));
            else Turned.Add((page.GetType(), order));
            reload();
        });
    }
}
