using System.Globalization;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>
/// The inner edge of a side panel, its left one unless said otherwise: drag it to make the panel wider or narrower, press it twice for the usual width, or
/// use the arrow keys. The width is kept on this PC under the panel's name.
/// </summary>
internal sealed partial class KyEdge : Grid
{
    private const double Reach = 10;
    private readonly Func<double> _now;
    private readonly Action<double?> _set;
    private readonly Border _line = new() { Width = 2, HorizontalAlignment = HorizontalAlignment.Left, Opacity = 0, IsHitTestVisible = false };
    private double _from, _at;
    private readonly int _way;
    private bool _held, _due;
    private long _pressed;

    /// <param name="now">The panel's width at the moment.</param>
    /// <param name="set">Gives it another one; null is the usual width.</param>
    /// <param name="right">For a panel at the window's left, which grows the other way.</param>
    public KyEdge(Func<double> now, Action<double?> set, bool right = false)
    {
        _way = right ? -1 : 1;
        if (right) _line.HorizontalAlignment = HorizontalAlignment.Center;
        (_now, _set) = (now, set);
        Width = Reach;
        HorizontalAlignment = HorizontalAlignment.Left;
        Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent);
        ProtectedCursor = InputSystemCursor.Create(InputSystemCursorShape.SizeWestEast);
        IsTabStop = true;
        UseSystemFocusVisuals = true;
        _line.OpacityTransition = new ScalarTransition { Duration = TimeSpan.FromMilliseconds(120) };
        Graft.Paint(_line, (Border.BackgroundProperty, "Background", "AccentFillColorDefaultBrush"));
        Children.Add(_line);
        AutomationProperties.SetName(this, WireText.T("Panel width"));
        PointerEntered += (_, _) => _line.Opacity = 0.7;
        PointerExited += (_, _) => { if (!_held) _line.Opacity = 0; };
        PointerPressed += (_, args) =>
        {
            if (!args.GetCurrentPoint(this).Properties.IsLeftButtonPressed) return;
            args.Handled = true;
            var (before, at) = (_pressed, X(args));
            _pressed = Environment.TickCount64;
            if (_pressed - before < 400 && Math.Abs(at - _at) < 4)
            {
                _pressed = 0;
                _set(null);
                return;
            }
            if (CapturePointer(args.Pointer)) (_held, _from, _at) = (true, _way * at + _now(), at);
        };
        PointerMoved += (_, args) =>
        {
            if (!_held) return;
            _at = X(args);
            args.Handled = true;
            // A mouse reports up to a thousand times a second, and everything in the panel is laid out anew each time.
            if (_due) return;
            _due = true;
            CompositionTarget.Rendering += Step;
        };
        PointerReleased += (_, args) => ReleasePointerCapture(args.Pointer);
        PointerCaptureLost += (_, _) => (_held, _line.Opacity) = (false, 0);
        KeyDown += (_, args) =>
        {
            var step = args.Key switch { Windows.System.VirtualKey.Left => 20, Windows.System.VirtualKey.Right => -20, _ => 0 };
            if (step == 0) return;
            _set(_now() + _way * step);
            args.Handled = true;
        };
    }

    private static double X(PointerRoutedEventArgs args) => args.GetCurrentPoint(null).Position.X;

    private void Step(object? sender, object args)
    {
        CompositionTarget.Rendering -= Step;
        _due = false;
        if (_held) _set(_from - _way * _at);
    }

    // ---- the widths people chose ----

    private static readonly Dictionary<string, double?> Known = [];

    private static string File(string name) => Path.Combine(App.SettingsPath, $"width-{name}");

    /// <summary>The width chosen for a panel, or null while it has its usual one.</summary>
    public static double? Chosen(string name)
    {
        if (Known.TryGetValue(name, out var known)) return known;
        double? width = null;
        try
        {
            if (double.TryParse(System.IO.File.ReadAllText(File(name)), NumberStyles.Float, CultureInfo.InvariantCulture, out var saved) && saved is > 0 and < 10000) width = saved;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        return Known[name] = width;
    }

    public static void Choose(string name, double? width)
    {
        Known[name] = width;
        // Written once the hand rests, not at every step of the way.
        var stamp = Stamp[name] = Stamp.GetValueOrDefault(name) + 1;
        _ = Task.Delay(500).ContinueWith(_ =>
        {
            lock (Stamp)
            {
                if (Stamp[name] != stamp) return;
                try
                {
                    Directory.CreateDirectory(App.SettingsPath);
                    if (width is { } value) System.IO.File.WriteAllText(File(name), value.ToString("0.#", CultureInfo.InvariantCulture));
                    else System.IO.File.Delete(File(name));
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            }
        }, TaskScheduler.Default);
    }

    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, int> Stamp = new();
}
