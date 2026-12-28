using System.Globalization;
using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using VirtualKeyModifiers = Windows.System.VirtualKeyModifiers;

namespace Kopuz;

/// <summary>The interface size: the whole window drawn smaller or larger, from Settings, the keyboard or Ctrl and the wheel.</summary>
public sealed partial class MainWindow
{
    /// <summary>The GPUI app's range, in steps of 5 %.</summary>
    internal static readonly double[] InterfaceSizes = [0.8, 0.85, 0.9, 0.95, 1.0, 1.05, 1.1, 1.15, 1.2, 1.25, 1.3, 1.35, 1.4];

    private static readonly string InterfaceSizePath = Path.Combine(App.SettingsPath, "interface-size");

    private readonly DispatcherQueueTimer _sizeHintTimer;
    private double _interfaceSize = ReadInterfaceSize();
    private WindowScale? _windowScale;
    private uint _scaledDpi;
    private int _zoomWheel;

    internal bool CanResizeInterface => _windowScale is not null;

    internal object? KyPage => ContentFrame.Content;

    internal bool KyBackdropWorks => Root.Children.Contains(_backdrop);

    internal event Action? InterfaceSizeChanged;

    internal static string InterfaceSizeLabel(double size) => $"{size * 100:0}%";

    /// <summary>Saved on this PC, like the look; the choice holds for the session even when saving it fails.</summary>
    internal double InterfaceSize
    {
        get => _interfaceSize;
        set
        {
            if (value == _interfaceSize || !CanResizeInterface) return;
            _interfaceSize = value;
            ApplyInterfaceSize();
            InterfaceSizeChanged?.Invoke();
            try
            {
                Directory.CreateDirectory(SettingsDirectory);
                File.WriteAllText(InterfaceSizePath, value.ToString(CultureInfo.InvariantCulture));
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
            }
        }
    }

    private static double ReadInterfaceSize()
    {
        try
        {
            return double.TryParse(File.ReadAllText(InterfaceSizePath), NumberStyles.Float, CultureInfo.InvariantCulture, out var saved)
                && InterfaceSizes.Contains(saved) ? saved : 1;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return 1;
        }
    }

    private void SetUpInterfaceSize()
    {
        KY.KyUpdates.Begin(DispatcherQueue);
        KY.KySelfTest.Begin(this);
        KY.KyHush.Begin(this);
        KY.KyCard.Begin(this);
        KY.KyHearts.Begin(this);
        KY.KyPhone.Begin(DispatcherQueue);
        KyPane();
        _windowScale = WindowScale.Find();
        if (_windowScale is null) WindowLog.Write("interface size unavailable");
        // Scrolling lists mark the wheel handled even when they leave Ctrl and the wheel alone.
        Root.AddHandler(UIElement.PointerWheelChangedEvent, new PointerEventHandler(OnZoomWheel), handledEventsToo: true);
        ApplyInterfaceSize();
    }

    private void ApplyInterfaceSize()
    {
        if (_closed || _windowScale is null) return;
        // Windows picks the mini player's size, so it stays at Windows' own scale.
        var size = _mini ? 1 : _interfaceSize;
        // Overriding the monitor's scale can't be undone, so a window that was never resized keeps following it.
        if (size == 1 && _scaledDpi == 0) return;
        _scaledDpi = WindowDpi;
        _windowScale.Set(_scaledDpi / 96.0 * size);
        SizeTitleRow();
    }

    /// <summary>Moving to a monitor with another scale: the override has to be worked out again.</summary>
    private void FollowMonitorScale()
    {
        if (_scaledDpi != 0 && WindowDpi != _scaledDpi) DispatcherQueue.TryEnqueue(ApplyInterfaceSize);
    }

    private uint WindowDpi => GetDpiForWindow(Win32Interop.GetWindowFromWindowId(AppWindow.Id)) is var dpi and > 0 ? dpi : 96;

    /// <summary>Windows draws the caption buttons at the monitor's scale, so a smaller interface leaves their row as tall as they are.</summary>
    private void SizeTitleRow()
    {
        var shrink = CanResizeInterface ? Math.Min(1, _interfaceSize) : 1;
        var height = (_look == Look.Kopuz ? 32 : 48) / shrink;
        Root.RowDefinitions[0].Height = new GridLength(height);
        AppTitleBar.Height = height;
        if (_nowPlaying is not null) _nowPlaying.TopInset = height;
    }

    private void StepInterfaceSize(int step)
    {
        if (_mini || !CanResizeInterface) return;
        var at = Math.Clamp(Array.IndexOf(InterfaceSizes, _interfaceSize) + step, 0, InterfaceSizes.Length - 1);
        InterfaceSize = InterfaceSizes[at];
        ShowSizeHint();
    }

    private void ResetInterfaceSize()
    {
        if (_mini || !CanResizeInterface) return;
        InterfaceSize = 1;
        ShowSizeHint();
    }

    private void OnZoomWheel(object sender, PointerRoutedEventArgs args)
    {
        if (args.KeyModifiers != VirtualKeyModifiers.Control) return;
        var wheel = args.GetCurrentPoint(Root).Properties;
        if (wheel.IsHorizontalMouseWheel) return;
        args.Handled = true;
        // Touchpads and smooth wheels send a notch in small parts.
        if (Math.Sign(wheel.MouseWheelDelta) != Math.Sign(_zoomWheel)) _zoomWheel = 0;
        _zoomWheel += wheel.MouseWheelDelta;
        if (Math.Abs(_zoomWheel) < 120) return;
        StepInterfaceSize(Math.Sign(_zoomWheel));
        _zoomWheel = 0;
    }

    /// <summary>Names the size for a moment where the eye already is, for keys and the wheel.</summary>
    private void ShowSizeHint()
    {
        SizeHintText.Text = InterfaceSizeLabel(_interfaceSize);
        SizeHint.OpacityTransition = Session.Config?.ReduceAnimations == true ? null : new ScalarTransition { Duration = TimeSpan.FromMilliseconds(160) };
        SizeHint.Opacity = 1;
        FrameworkElementAutomationPeer.FromElement(SizeHintText)?.RaiseAutomationEvent(AutomationEvents.LiveRegionChanged);
        _sizeHintTimer.Stop();
        _sizeHintTimer.Start();
    }

    /// <summary>Takes a notice away once it is no longer true.</summary>
    internal void KyCloseNotice(string text)
    {
        if (Notice.IsOpen && Notice.Message == WireText.T(text)) Notice.IsOpen = false;
    }
}
