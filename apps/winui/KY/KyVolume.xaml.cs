using System.ComponentModel;
using Grpc.Core;
using Kopuz.V1;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;

namespace Kopuz.KY;

/// <summary>Mute and a thin volume line that follows the hand.</summary>
public sealed partial class KyVolume : UserControl
{
    /// <summary>Runs while a hand is on the slider, so the daemon's answers to earlier values do not pull it back.</summary>
    private readonly DispatcherQueueTimer _hand;
    private bool _updating;
    private bool _sending;
    private bool _wide;
    private bool _showSlider = true;
    private double _wheel;

    public KyVolume()
    {
        InitializeComponent();
        _hand = DispatcherQueue.CreateTimer();
        _hand.Interval = TimeSpan.FromMilliseconds(400);
        _hand.IsRepeating = false;
        _hand.Tick += (_, _) => Update();
        PointerWheelChanged += OnWheel;
        Loaded += (_, _) =>
        {
            Session.Daemon.StateChanged += Update;
            Session.Daemon.PropertyChanged += OnDaemonChanged;
            Shortcuts.Changed += Update;
            Update();
        };
        Unloaded += (_, _) =>
        {
            Session.Daemon.StateChanged -= Update;
            Session.Daemon.PropertyChanged -= OnDaemonChanged;
            Shortcuts.Changed -= Update;
        };
    }

    public double SliderWidth
    {
        get => VolumeSlider.Width;
        set => VolumeSlider.Width = value;
    }

    /// <summary>The full player's wide form: the slider fills up to the row's 288 px and a spacer balances the mute button.</summary>
    public bool Wide
    {
        get => _wide;
        set
        {
            _wide = value;
            ApplyLayout();
        }
    }

    /// <summary>When its row is narrow, only the mute button stays; the wheel still changes the volume over it.</summary>
    public bool ShowSlider
    {
        get => _showSlider;
        set
        {
            _showSlider = value;
            ApplyLayout();
        }
    }

    public Brush? Fill
    {
        set => VolumeSlider.Foreground = value;
    }

    public Brush? GlyphBrush
    {
        set => MuteButton.Foreground = value;
    }

    public void RefreshLanguage() => Update();

    private void ApplyLayout()
    {
        var left = Looks.Now.PlayerLeft;
        VolumeRoot.MaxWidth = _wide && !left ? 288 : double.PositiveInfinity;
        SliderColumn.Width = _wide ? new GridLength(1, GridUnitType.Star) : GridLength.Auto;
        if (_wide) VolumeSlider.Width = double.NaN;
        VolumeSlider.Visibility = _showSlider ? Visibility.Visible : Visibility.Collapsed;
        Spacer.Visibility = _wide && _showSlider && !left ? Visibility.Visible : Visibility.Collapsed;
    }

    private void OnDaemonChanged(object? sender, PropertyChangedEventArgs args)
    {
        if (args.PropertyName == nameof(Daemon.Connected)) Update();
    }

    private void Update()
    {
        var state = Session.Daemon.State;
        MuteButton.IsEnabled = VolumeSlider.IsEnabled = Session.Daemon.Connected;
        var muted = state?.Muted == true;
        var volume = state?.Volume ?? 1;
        VolumeGlyph.Glyph = muted || volume <= 0 ? "\uE74F" : volume < .34 ? "\uE993" : volume < .67 ? "\uE994" : "\uE995";
        var label = WireText.T(muted ? "Unmute" : "Mute");
        AutomationProperties.SetName(MuteButton, label);
        if (!_showSlider) label = $"{WireText.T("Volume")} · {Math.Round(volume * 100)}%";
        ToolTipService.SetToolTip(MuteButton, Shortcuts.Text("mute") is { Length: > 0 } key ? $"{label} ({key})" : label);
        if (_hand.IsRunning || _sending || state is null) return;
        _updating = true;
        VolumeSlider.Value = Math.Round(Math.Clamp(volume, 0, 1) * 100);
        _updating = false;
    }

    /// <summary>The wheel moves the volume by the step the settings choose; touchpads send a notch in small parts.</summary>
    private void OnWheel(object sender, PointerRoutedEventArgs args)
    {
        // Ctrl and the wheel change the interface size.
        if (!VolumeSlider.IsEnabled || args.KeyModifiers == Windows.System.VirtualKeyModifiers.Control) return;
        var step = Session.Config?.VolumeScrollStep is > 0 and var chosen ? chosen <= 1 ? chosen * 100 : chosen : 5;
        _wheel += args.GetCurrentPoint(this).Properties.MouseWheelDelta / 120.0 * step;
        var whole = Math.Truncate(_wheel);
        _wheel -= whole;
        VolumeSlider.Value = Math.Clamp(VolumeSlider.Value + whole, 0, 100);
        args.Handled = true;
    }

    private void OnMute(object sender, RoutedEventArgs args) => Session.Daemon.SetMuted(Session.Daemon.State?.Muted != true);

    private void OnVolumeChanged(object sender, RangeBaseValueChangedEventArgs args)
    {
        if (_updating || !VolumeSlider.IsEnabled) return;
        _hand.Stop();
        _hand.Start();
        if (!_sending) _ = SendAsync();
    }

    /// <summary>Follows the slider at the daemon's own pace: one call at a time, and the last value always arrives.</summary>
    private async Task SendAsync()
    {
        _sending = true;
        try
        {
            for (var sent = -1.0; sent != VolumeSlider.Value;)
            {
                sent = VolumeSlider.Value;
                await Session.Daemon.Api.SetVolumeAsync(new SetVolume { Volume = (float)(sent / 100) }, cancellationToken: Session.Lifetime);
            }
        }
        catch (Exception error) when (error is RpcException or OperationCanceledException or ObjectDisposedException)
        {
        }
        finally
        {
            _sending = false;
        }
    }
}
