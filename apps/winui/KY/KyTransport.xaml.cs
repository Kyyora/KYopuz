using System.ComponentModel;
using Kopuz.V1;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Kopuz.Controls;

namespace Kopuz.KY;

/// <summary>How big one surface draws the transport, and whether the seek row sits above its buttons.</summary>
public enum TransportSize { Bar, Compact, Hero }

/// <summary>The app's transport drawn the GPUI way: round buttons, a thin seek line, the time under the pointer.</summary>
public sealed partial class KyTransport : UserControl
{
    private readonly DispatcherQueueTimer _clock;
    private readonly DispatcherQueueTimer _seek;
    private readonly TranslateTransform _previewShift = new();
    private TransportSize _size = TransportSize.Hero;
    private bool _active = true;
    private bool _updating;
    private bool _scrubbing;
    private bool _showRemaining;
    private string? _elapsedText;
    private string? _durationText;
    private string _sponsorKey = "";
    /// <summary>A seek on its way: the bar stays where it was let go instead of falling back to the old position.</summary>
    private ulong? _landing;
    private long _landingUntil;
    private int _landingId;
    /// <summary>The track and playback token a pending seek was made on; dropped if playback changes by then.</summary>
    private string? _seekTrack;
    private ulong? _seekToken;

    public KyTransport()
    {
        InitializeComponent();
        SeekPreview.RenderTransform = _previewShift;
        SeekBar.AddHandler(PointerPressedEvent, new PointerEventHandler(OnSeekPressed), true);
        SeekBar.AddHandler(PointerReleasedEvent, new PointerEventHandler(OnSeekReleased), true);
        SeekBar.AddHandler(PointerCaptureLostEvent, new PointerEventHandler(OnSeekReleased), true);
        SeekHost.AddHandler(PointerMovedEvent, new PointerEventHandler(OnSeekPointerMoved), true);
        SeekHost.PointerExited += (_, _) => HidePreview();
        SeekHost.SizeChanged += (_, _) =>
        {
            _sponsorKey = "";
            DrawSponsors();
            SyncClock();
        };
        _clock = DispatcherQueue.CreateTimer();
        _clock.Interval = TimeSpan.FromMilliseconds(250);
        _clock.Tick += (_, _) => UpdatePosition();
        _seek = DispatcherQueue.CreateTimer();
        _seek.Interval = TimeSpan.FromMilliseconds(180);
        _seek.IsRepeating = false;
        _seek.Tick += (_, _) => _ = SeekAsync();
        Loaded += (_, _) =>
        {
            Session.Daemon.StateChanged += Update;
            Session.ConfigChanged += Update;
            Session.Daemon.PropertyChanged += OnDaemonChanged;
            Shortcuts.Changed += Update;
            SponsorBlock.SegmentsChanged += DrawSponsors;
            global::Kopuz.Theme.Changed += ApplySize;
            ApplySize();
            Update();
        };
        Unloaded += (_, _) =>
        {
            Session.Daemon.StateChanged -= Update;
            Session.ConfigChanged -= Update;
            Session.Daemon.PropertyChanged -= OnDaemonChanged;
            Shortcuts.Changed -= Update;
            SponsorBlock.SegmentsChanged -= DrawSponsors;
            global::Kopuz.Theme.Changed -= ApplySize;
            _clock.Stop();
            _seek.Stop();
            _scrubbing = false;
            _landing = null;
            HidePreview();
        };
    }

    /// <summary>The player draws the seek row above the buttons; the bar draws it below them.</summary>
    public TransportSize Size
    {
        get => _size;
        set
        {
            if (_size == value) return;
            _size = value;
            ApplySize();
        }
    }

    /// <summary>Only the buttons or only the line, for a bar that has them apart; null for both.</summary>
    internal bool? Buttons { get; set; }

    /// <summary>Shuffle and repeat at the two ends of the row, as the old app's full player has them.</summary>
    private void Spread(bool apart)
    {
        if (ButtonsRow.Parent is not Grid whole) return;
        foreach (var (button, side, at) in new (Control, HorizontalAlignment, int)[] { (ShuffleButton, HorizontalAlignment.Left, 0), (RepeatButton, HorizontalAlignment.Right, ButtonsRow.Children.Count) })
        {
            if (apart == whole.Children.IndexOf(button) >= 0) continue;
            (apart ? (Panel)ButtonsRow : whole).Children.Remove(button);
            if (apart) whole.Children.Add(button);
            else ButtonsRow.Children.Insert(Math.Min(at == 0 ? 0 : ButtonsRow.Children.Count, ButtonsRow.Children.Count), button);
            button.HorizontalAlignment = apart ? side : HorizontalAlignment.Center;
            Grid.SetRow(button, Grid.GetRow(ButtonsRow));
        }
    }

    /// <summary>False while its host is hidden, so its clock stops.</summary>
    public bool Active
    {
        get => _active;
        set
        {
            if (_active == value) return;
            _active = value;
            if (_active && IsLoaded) Update();
            else SyncClock();
        }
    }

    public void RefreshLanguage() => Update();

    private void ApplySize()
    {
        var (side, step, play, sideGlyph, stepGlyph, playGlyph, gap) = _size switch
        {
            TransportSize.Bar => (36.0, 40.0, 40.0, 14.0, 20.0, 22.0, 8.0),
            TransportSize.Compact => (40.0, 44.0, 48.0, 15.0, 20.0, 20.0, 8.0),
            _ => (44.0, 56.0, 64.0, 18.0, 26.0, 28.0, 16.0),
        };
        ButtonsRow.Spacing = gap;
        SizeButton(ShuffleButton, ShuffleGlyph, side, sideGlyph);
        SizeButton(PreviousButton, PreviousGlyph, step, stepGlyph);
        SizeButton(ToggleButton, ToggleGlyph, play, playGlyph);
        SizeButton(NextButton, NextGlyph, step, stepGlyph);
        SizeButton(RepeatButton, RepeatGlyph, side, sideGlyph);
        var bar = _size == TransportSize.Bar;
        Grid.SetRow(SeekRow, bar ? 1 : 0);
        Grid.SetRow(ButtonsRow, bar ? 0 : 1);
        SeekRow.ColumnSpacing = 8;
        SeekRow.ColumnDefinitions[0].MinWidth = SeekRow.ColumnDefinitions[2].MinWidth = bar ? 44 : 20;
        Elapsed.FontSize = Duration.FontSize = 11;
        SeekRow.Margin = bar ? new Thickness(0, 8, 0, 0) : new Thickness(0, 0, 0, _size == TransportSize.Hero ? 16 : 10);
        if (Buttons is { } only)
        {
            SeekRow.Visibility = only ? Visibility.Collapsed : Visibility.Visible;
            ButtonsRow.Visibility = only ? Visibility.Visible : Visibility.Collapsed;
            SeekRow.Margin = new Thickness(0);
        }
        if (Looks.Now.PlayerLeft && Buttons is null) Spread(_size == TransportSize.Hero);
        if (Looks.Now.Thick)
        {
            ToggleButton.Width = Math.Round(play * 1.4);
            ToggleButton.Height = Math.Round(play * 1.1);
            ToggleButton.CornerRadius = new CornerRadius(16);
            ToggleGlyph.FontSize = playGlyph * .8;
            BufferedTrack.Height = 12;
            BufferedTrack.CornerRadius = new CornerRadius(6);
            if (bar) SeekRow.Margin = new Thickness(0, 4, 0, 0);
        }
        Tint();
    }

    private bool _named;

    /// <summary>The bar keeps the theme's colours; the full player is always dark, and its line is white in the Windows look.</summary>
    internal void Tint()
    {
        Brush Named(string key) => _size == TransportSize.Bar || global::Kopuz.Theme.HighContrast ? global::Kopuz.Theme.Brush(key) : global::Kopuz.Theme.Brush(key, dark: true);
        ShuffleButton.Foreground = RepeatButton.Foreground = Elapsed.Foreground = Duration.Foreground = Named("TextFillColorSecondaryBrush");
        PreviousButton.Foreground = NextButton.Foreground = Named((_size == TransportSize.Hero || Looks.Now.InkLine) && KyLook.On ? "TextFillColorSecondaryBrush" : "TextFillColorPrimaryBrush");
        if (Looks.Now.Thick && _size == TransportSize.Hero) SeekBar.ClearValue(ForegroundProperty);
        else SeekBar.Foreground = Named((_size == TransportSize.Bar || KyLook.On) && !Looks.Now.InkLine ? "AccentFillColorDefaultBrush" : "KyStrong");
        if (!Looks.Now.Thick) return;
        if (_size == TransportSize.Hero)
        {
            // By name, so that they are the night's own colours there under a light palette too.
            if (_named) return;
            _named = true;
            Graft.Paint(ToggleButton, (Control.BackgroundProperty, "Background", "AccentFillColorDefaultBrush"), (Control.ForegroundProperty, "Foreground", "TextOnAccentFillColorPrimaryBrush"));
            return;
        }
        ToggleButton.Background = Named("AccentFillColorDefaultBrush");
        ToggleButton.Foreground = Named("TextOnAccentFillColorPrimaryBrush");
    }

    private static void SizeButton(Control button, FontIcon glyph, double size, double glyphSize)
    {
        button.Width = button.Height = size;
        button.CornerRadius = new CornerRadius(size / 2);
        glyph.FontSize = glyphSize;
    }

    private void OnDaemonChanged(object? sender, PropertyChangedEventArgs args) => Update();

    private void SyncClock()
    {
        var run = _active && IsLoaded && SeekHost.ActualWidth > 0 && Session.Daemon.Connected
            && (Session.Daemon.Playing || _landing is not null) && !_scrubbing;
        if (run && !_clock.IsRunning) _clock.Start();
        else if (!run && _clock.IsRunning) _clock.Stop();
    }

    private static void Label(FrameworkElement element, string label, string shortcut)
    {
        AutomationProperties.SetName(element, label);
        ToolTipService.SetToolTip(element, Shortcuts.Text(shortcut) is { Length: > 0 } key ? $"{label} ({key})" : label);
    }

    private void Update()
    {
        if (!_active)
        {
            SyncClock();
            return;
        }
        var daemon = Session.Daemon;
        var state = daemon.State;
        var connected = daemon.Connected;
        var row = connected ? daemon.Track : null;
        ToggleGlyph.Glyph = daemon.Playing ? "\uE769" : "\uE768";
        Label(ToggleButton, WireText.T(daemon.ToggleLabel), "toggle");
        Label(PreviousButton, WireText.T("Previous song"), "previous");
        Label(NextButton, WireText.T("Next song"), "next");
        ToggleButton.IsEnabled = PreviousButton.IsEnabled = NextButton.IsEnabled = daemon.CanTransport;
        ShuffleButton.IsEnabled = RepeatButton.IsEnabled = connected;
        var loop = state?.Queue?.Loop ?? LoopMode.None;
        ShuffleButton.IsChecked = state?.Queue?.Shuffle == true;
        RepeatButton.IsChecked = loop is LoopMode.Track or LoopMode.Queue;
        RepeatGlyph.Glyph = loop == LoopMode.Track ? "\uE8ED" : "\uE8EE";
        Label(RepeatButton, WireText.T(loop switch
        {
            LoopMode.Track => "Repeat one",
            LoopMode.Queue => "Repeat all",
            _ => "Repeat: off",
        }), "repeat");
        Label(ShuffleButton, WireText.T(ShuffleButton.IsChecked == true ? "Shuffle: on" : "Shuffle: off"), "shuffle");

        var duration = Length(row);
        var live = row is not null && (row.Kind == TrackKind.Radio || !row.Seekable && duration == 0);
        var loading = connected && state?.Intent?.Loading is not null;
        _updating = true;
        SeekBar.Maximum = Math.Max(1, duration);
        SeekBar.IsEnabled = connected && row?.Seekable == true && duration > 0 && state?.Fading is null;
        LoadingBar.IsIndeterminate = loading;
        LoadingBar.Visibility = loading ? Visibility.Visible : Visibility.Collapsed;
        LiveBadge.Visibility = live ? Visibility.Visible : Visibility.Collapsed;
        DurationHost.Visibility = live ? Visibility.Collapsed : Visibility.Visible;
        LiveText.Text = WireText.T("LIVE");
        if (row?.Key != _seekTrack || !SeekBar.IsEnabled)
        {
            _seek.Stop();
            _scrubbing = false;
            _landing = null;
        }
        _updating = false;
        UpdatePosition();
        DrawSponsors();
        SyncClock();
    }

    private static ulong Length(TrackInfo? row) => row is { HasDurationMs: true } ? row.DurationMs : 0;

    private void UpdatePosition()
    {
        var daemon = Session.Daemon;
        var row = daemon.Connected ? daemon.Track : null;
        var duration = Length(row);
        if (_scrubbing || _seek.IsRunning) ShowTimes((ulong)SeekBar.Value, duration, row is not null);
        else
        {
            var position = row is null ? 0 : Math.Min(SeekBar.Maximum, daemon.PositionMs);
            if (_landing is { } target)
            {
                if (Environment.TickCount64 > _landingUntil || Math.Abs(position - target) < 1500)
                {
                    _landing = null;
                    SyncClock();
                }
                else position = Math.Min(SeekBar.Maximum, target);
            }
            // Each new value lays the bar out and draws the window again: only when the knob would move by a pixel.
            var pixel = SeekBar.Maximum / Math.Max(1, SeekHost.ActualWidth * (XamlRoot?.RasterizationScale ?? 1));
            if (Math.Abs(position - SeekBar.Value) >= pixel || position == 0)
            {
                _updating = true;
                SeekBar.Value = position;
                _updating = false;
            }
            ShowTimes((ulong)position, duration, row is not null);
        }
        var buffered = duration > 0 ? Math.Round(SeekHost.ActualWidth * Math.Clamp((double)daemon.BufferedMs / duration, 0, 1)) : 0;
        if (BufferedTrack.Width != buffered) BufferedTrack.Width = buffered;
    }

    private void ShowTimes(ulong position, ulong duration, bool playing)
    {
        var elapsed = Format.Duration(position);
        if (elapsed != _elapsedText) Elapsed.Text = _elapsedText = elapsed;
        var length = duration == 0 ? playing ? "" : "0:00"
            : _showRemaining ? $"-{Format.Duration(duration > position ? duration - position : 0)}" : Format.Duration(duration);
        if (length != _durationText) Duration.Text = _durationText = length;
    }

    private void DrawSponsors()
    {
        var row = Session.Daemon.Connected ? Session.Daemon.Track : null;
        var duration = Length(row);
        var width = SeekHost.ActualWidth;
        var shown = row is not null && duration > 0 && width > 0 && SponsorBlock.TrackKey == row.Key ? SponsorBlock.Segments.Count : 0;
        var key = shown == 0 ? "" : $"{row!.Key}|{shown}|{width}";
        if (key == _sponsorKey && key.Length > 0 || shown == 0 && SponsorCanvas.Children.Count == 0) return;
        _sponsorKey = key;
        SponsorCanvas.Children.Clear();
        if (shown == 0) return;
        var fill = global::Kopuz.Theme.Brush("SystemFillColorCautionBrush");
        foreach (var part in SponsorBlock.Segments)
        {
            var from = Math.Clamp((double)part.StartMs / duration, 0, 1) * width;
            var to = Math.Clamp((double)part.EndMs / duration, 0, 1) * width;
            var mark = new Rectangle { Width = Math.Max(3, to - from), Height = 4, RadiusX = 2, RadiusY = 2, Fill = fill, Opacity = 0.75 };
            Canvas.SetLeft(mark, from);
            SponsorCanvas.Children.Add(mark);
        }
    }

    private void OnSeekPointerMoved(object sender, PointerRoutedEventArgs args)
    {
        var width = SeekHost.ActualWidth;
        if (!SeekBar.IsEnabled || width <= 0)
        {
            HidePreview();
            return;
        }
        var x = Math.Clamp(args.GetCurrentPoint(SeekHost).Position.X, 0, width);
        SeekPreviewText.Text = Format.Duration((ulong)Math.Round(x / width * SeekBar.Maximum));
        SeekPreview.Visibility = Visibility.Visible;
        SeekPreview.Measure(new Windows.Foundation.Size(double.PositiveInfinity, double.PositiveInfinity));
        var label = SeekPreview.DesiredSize.Width;
        _previewShift.X = Math.Clamp(x - label / 2, 0, Math.Max(0, width - label));
    }

    private void HidePreview() => SeekPreview.Visibility = Visibility.Collapsed;

    private void OnSeekPressed(object sender, PointerRoutedEventArgs args)
    {
        if (!SeekBar.IsEnabled) return;
        _scrubbing = true;
        _seek.Stop();
        SyncClock();
    }

    private void OnSeekReleased(object sender, PointerRoutedEventArgs args)
    {
        HidePreview();
        if (!_scrubbing) return;
        _scrubbing = false;
        _seek.Stop();
        _ = SeekAsync();
    }

    private void OnSeekChanged(object sender, RangeBaseValueChangedEventArgs args)
    {
        if (_updating || !SeekBar.IsEnabled) return;
        var row = Session.Daemon.Track;
        ShowTimes((ulong)args.NewValue, Length(row), row is not null);
        _seekTrack = row?.Key;
        _seekToken = Session.Daemon.PositionToken;
        // Keys and the wheel settle first; a hand that lets go means it now.
        if (_scrubbing) return;
        _seek.Stop();
        _seek.Start();
    }

    private async Task SeekAsync()
    {
        var daemon = Session.Daemon;
        if (!daemon.Connected || daemon.Track?.Key != _seekTrack || daemon.PositionToken != _seekToken || !SeekBar.IsEnabled)
        {
            UpdatePosition();
            SyncClock();
            return;
        }
        var target = (ulong)SeekBar.Value;
        var id = ++_landingId;
        _landing = target;
        _landingUntil = Environment.TickCount64 + 1200;
        SyncClock();
        if (await daemon.TrySeekAsync(target, _seekToken, reportError: true) || id != _landingId || !IsLoaded) return;
        _landing = null;
        UpdatePosition();
        SyncClock();
    }

    private void OnDurationTapped(object sender, TappedRoutedEventArgs args)
    {
        _showRemaining = !_showRemaining;
        UpdatePosition();
    }

    private void OnToggle(object sender, RoutedEventArgs args) => Session.Daemon.Toggle();
    private void OnNext(object sender, RoutedEventArgs args) => Session.Daemon.Next();
    private void OnPrevious(object sender, RoutedEventArgs args) => Session.Daemon.Previous();

    private void OnShuffle(object sender, RoutedEventArgs args)
    {
        var next = Session.Daemon.State?.Queue?.Shuffle != true;
        ShuffleButton.IsChecked = next;
        Session.Daemon.SetMode(new SetMode { Shuffle = next });
    }

    private void OnRepeat(object sender, RoutedEventArgs args)
    {
        var next = Session.Daemon.State?.Queue?.Loop switch
        {
            LoopMode.Queue => LoopMode.Track,
            LoopMode.Track => LoopMode.None,
            _ => LoopMode.Queue,
        };
        RepeatButton.IsChecked = next is LoopMode.Track or LoopMode.Queue;
        RepeatGlyph.Glyph = next == LoopMode.Track ? "\uE8ED" : "\uE8EE";
        Session.Daemon.SetMode(new SetMode { Loop = next });
    }
}
