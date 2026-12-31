using Kopuz.Controls;
using Kopuz.Pages;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>The date beside each song on Songs and Favorites. It stands in the length's column, which grows for it, so no other column moves.</summary>
internal static partial class Graft
{
    private const double LengthRoom = 64, DateRoom = 104, DateFrom = 960;

    private static SongsPage? SongsAround(DependencyObject? of)
    {
        while (of is not null and not SongsPage) of = VisualTreeHelper.GetParent(of);
        return of as SongsPage;
    }

    /// <summary>Rows and heading ask the page, so that both change at the same width.</summary>
    private static bool DateFits(SongsPage page) => KyDates.Known && page.ActualWidth >= DateFrom;

    private static bool Widen(Grid root, bool wide)
    {
        var room = LengthRoom + (wide ? DateRoom : 0);
        if (root.ColumnDefinitions[4].Width.Value != room) root.ColumnDefinitions[4].Width = new GridLength(room);
        return wide;
    }

    private static void Date(TrackRow row, Grid root)
    {
        if (!KyDates.Here) return;
        SongsPage? page = null;
        TextBlock? date = null;
        void Show()
        {
            if (page is null) return;
            var wide = Widen(root, DateFits(page));
            if (!wide && date is null) return;
            if (date is null)
            {
                date = new TextBlock { Name = "KyDate", VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.NoWrap };
                Microsoft.UI.Xaml.Documents.Typography.SetNumeralAlignment(date, FontNumeralAlignment.Tabular);
                Column(date, 4, HorizontalAlignment.Right, new Thickness(0, 0, LengthRoom, 0));
                Letter(date, 12);
                Ink(date, "KyFaint");
                root.Children.Add(date);
            }
            date.Visibility = wide ? Visibility.Visible : Visibility.Collapsed;
            var text = wide && row.DataContext is TrackItem item ? KyDates.Say(KyDates.Of(item.Key, page.KyLikes)) : "";
            if (date.Text != text) date.Text = text;
        }
        row.Loaded += (_, _) =>
        {
            page = SongsAround(row);
            KyDates.Changed -= Show;
            if (page is null) return;
            KyDates.Changed += Show;
            Show();
        };
        row.Unloaded += (_, _) => KyDates.Changed -= Show;
        row.DataContextChanged += (_, _) => Show();
        row.SizeChanged += (_, _) => Show();
    }

    private static void Date(TrackHeader header, Grid root)
    {
        if (!KyDates.Here || Part<Button>(header, "DurationButton") is not { } length) return;
        SongsPage? page = null;
        var arrow = new FontIcon { FontSize = 10, Visibility = Visibility.Collapsed };
        var button = new Button
        {
            Name = "KyDateButton", Style = header.Resources["HeaderButton"] as Style, Visibility = Visibility.Collapsed,
            Content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, Children = { arrow, new FontIcon { Glyph = "\uE787", FontSize = 12 } } },
        };
        Column(button, 4, HorizontalAlignment.Right, new Thickness(0, 0, LengthRoom, 0));
        Paint(button, (Control.ForegroundProperty, "Foreground", "KyFaint"));
        AutomationProperties.SetName(button, WireText.T("Date added"));
        ToolTipService.SetToolTip(button, WireText.T("Date added"));
        button.Click += (_, _) => page?.KyByDate();
        root.Children.Add(button);
        void Show()
        {
            if (page is null) return;
            var wide = Widen(root, DateFits(page));
            button.Visibility = wide ? Visibility.Visible : Visibility.Collapsed;
            // Else the length's button would lie under the date's.
            length.Margin = new Thickness(wide ? DateRoom : 0, 0, 0, 0);
            arrow.Visibility = page.KyDateWay is null ? Visibility.Collapsed : Visibility.Visible;
            arrow.Glyph = page.KyDateWay == true ? "\uE70D" : "\uE70E";
        }
        void Leave()
        {
            KyDates.Changed -= Show;
            if (page is not null) page.KyOrdered -= Show;
        }
        header.Loaded += (_, _) =>
        {
            Leave();
            page = SongsAround(header);
            if (page is null) return;
            KyDates.Changed += Show;
            page.KyOrdered += Show;
            Show();
        };
        header.Unloaded += (_, _) => Leave();
        header.SizeChanged += (_, _) => Show();
    }
}
