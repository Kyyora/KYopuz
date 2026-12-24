using System.Numerics;
using Kopuz.Controls;
using Kopuz.V1;
using Microsoft.UI.Composition;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Hosting;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;

namespace Kopuz.KY;

/// <summary>The full-window player laid out like the GPUI app: the cover and its controls on a stage, lyrics, queue or plugins beside it.</summary>
public sealed partial class KyPlayer : UserControl
{
    private const int VisualizerBars = 24;
    private const double VisualizerMaxHeight = 36.0;
    private static string _side = "Lyrics";
    private string _preAmbientSide = "Lyrics";
    private static string _lastSide = "Lyrics";
    private bool _choosing;
    private bool _ambient;
    private bool _visualizer;
    private bool _windowVisible = true;
    private readonly Rectangle[] _bars = new Rectangle[VisualizerBars];
    private readonly Visual[] _barVisuals = new Visual[VisualizerBars];
    private readonly double[] _barHeights = new double[VisualizerBars];
    private readonly DispatcherQueueTimer _vizTimer;
    private double _vizPhase;
    private readonly KyEdge _edge;

    public KyPlayer()
    {
        InitializeComponent();
        _edge = new KyEdge(() => SideHost.ActualWidth, ResizeSide) { Margin = new Thickness(-4, 0, 0, 0), Visibility = Visibility.Collapsed };
        Grid.SetColumn(_edge, 1);
        Body.Children.Add(_edge);
        Queue.HeaderVisible = false;
        if (KyLook.On) Queue.Margin = new Thickness(0);
        Graft.Side(Queue);
        PlayerTransport.Active = false;
        CoverFrame.Shadow = new ThemeShadow();
        CoverFrame.Translation = new System.Numerics.Vector3(0, 0, 32);
        CoverSlot.SizeChanged += (_, args) => LayoutCover(args.NewSize);
        BuildVisualizer();
        _vizTimer = DispatcherQueue.CreateTimer();
        _vizTimer.Interval = TimeSpan.FromMilliseconds(33);
        _vizTimer.Tick += (_, _) => StepVisualizer();
        Loaded += (_, _) =>
        {
            Session.Daemon.TrackChanged += Update;
            Session.Daemon.StateChanged += SyncVisualizerTimer;
            Session.Window.BackdropChanged += ApplyBackground;
            Session.FavoritesChanged += UpdateFavorite;
            Session.ConfigChanged += Update;
            Session.PluginsChanged += OnPluginsChanged;
            global::Kopuz.Theme.Changed += OnThemeChanged;
            Tint();
            Update();
            ApplySide();
        };
        Unloaded += (_, _) =>
        {
            _vizTimer.Stop();
            Session.Daemon.TrackChanged -= Update;
            Session.Daemon.StateChanged -= SyncVisualizerTimer;
            Session.Window.BackdropChanged -= ApplyBackground;
            Session.FavoritesChanged -= UpdateFavorite;
            Session.ConfigChanged -= Update;
            Session.PluginsChanged -= OnPluginsChanged;
            global::Kopuz.Theme.Changed -= OnThemeChanged;
        };
        SizeChanged += (_, args) => ApplySize(args.NewSize);
        KeyDown += OnKeyDown;
    }

    /// <summary>The height of the window's title strip: the Kopuz look keeps it above the player, the Windows look lets the player run up behind it.</summary>
    internal double TopInset
    {
        set
        {
            var under = Math.Max(0, value - 8);
            Stage.Padding = new Thickness(0, KyLook.On ? value + 20 : under, 0, 32);
            SideHeader.Padding = new Thickness(16, KyLook.On ? value + 12 : under, 16, 12);
        }
    }

    private bool _toolsWanted;

    /// <summary>The stage's extra buttons show while a pointer or the keyboard is at them, and while one of them is on.</summary>
    private void ShowTools(bool? wanted = null)
    {
        _toolsWanted = wanted ?? _toolsWanted;
        StageTools.Opacity = _toolsWanted || _visualizer || _ambient ? 1 : 0;
    }

    private void OnHeaderEntered(object sender, PointerRoutedEventArgs args) => ShowTools(true);

    private void OnHeaderExited(object sender, PointerRoutedEventArgs args) => ShowTools(false);

    private void OnToolsFocused(object sender, RoutedEventArgs args) => ShowTools(true);

    private void OnToolsLeft(object sender, RoutedEventArgs args) => ShowTools(false);

    private void OnShare(object sender, RoutedEventArgs args)
    {
        if (Session.Daemon.Track is { } track) _ = Actions.ShareAsync(track);
    }

    private ResourceDictionary? _night;

    /// <summary>The player's own colours: the palette's where it is a dark one, plain white on a light one, for the player is always dark.</summary>
    private void Tint()
    {
        Graft.Do("player colours", () =>
        {
            var night = KyLook.Night();
            if (night is null && _night is null) return;
            if (_night is not null) Resources.MergedDictionaries.Remove(_night);
            if ((_night = night) is not null) Resources.MergedDictionaries.Add(night);
            // What is on the screen looks its colours up again only when its theme changes.
            RequestedTheme = ElementTheme.Light;
            RequestedTheme = ElementTheme.Dark;
        });
        if (!Looks.Now.Thick) Volume.Fill = global::Kopuz.Theme.Brush("KyStrong", dark: true);
        Volume.GlyphBrush = global::Kopuz.Theme.Brush("TextFillColorSecondaryBrush", dark: true);
        PlayerTransport.Tint();
        var ground = KyLook.On && global::Kopuz.Theme.Brush("KyGround", dark: true) is SolidColorBrush { Color: var own } ? own : Microsoft.UI.Colors.Black;
        Darken.Fill = new SolidColorBrush(ground);
        Scrim.Opacity = KyLook.On ? 0 : 1;
        SideHost.Background = new SolidColorBrush(Windows.UI.Color.FromArgb(KyLook.On ? (byte)64 : (byte)89, ground.R, ground.G, ground.B));
    }

    private void BuildVisualizer()
    {
        VisualizerHost.ColumnSpacing = 4;
        var fill = global::Kopuz.Theme.Brush("AccentFillColorDefaultBrush", dark: true);
        for (var i = 0; i < VisualizerBars; i++)
        {
            VisualizerHost.ColumnDefinitions.Add(new ColumnDefinition());
            var bar = new Rectangle
            {
                Height = VisualizerMaxHeight,
                RadiusX = 2,
                RadiusY = 2,
                VerticalAlignment = VerticalAlignment.Bottom,
                Fill = fill,
                Opacity = 0.85,
            };
            Grid.SetColumn(bar, i);
            VisualizerHost.Children.Add(bar);
            _bars[i] = bar;
            _barVisuals[i] = ElementCompositionPreview.GetElementVisual(bar);
            _barVisuals[i].CenterPoint = new Vector3(0, (float)VisualizerMaxHeight, 0);
            SetBar(i, 4.0);
        }
    }

    /// <summary>Straight to the compositor: a transform on 24 elements has the whole window walked thirty times a second.</summary>
    private void SetBar(int i, double height)
    {
        _barHeights[i] = height;
        _barVisuals[i].Scale = new Vector3(1, (float)(height / VisualizerMaxHeight), 1);
    }

    private void OnThemeChanged()
    {
        var fill = global::Kopuz.Theme.Brush("AccentFillColorDefaultBrush", dark: true);
        foreach (var bar in _bars) bar.Fill = fill;
        Tint();
        ApplyHighContrast();
        SyncVisualizerTimer();
    }

    private void ApplyHighContrast()
    {
        var hc = global::Kopuz.Theme.HighContrast;
        RequestedTheme = hc ? ElementTheme.Default : ElementTheme.Dark;
        Backdrop.Visibility = Scrim.Visibility = Darken.Visibility =
            hc ? Visibility.Collapsed : Visibility.Visible;
        Root.Background = hc
            ? global::Kopuz.Theme.Brush("ApplicationPageBackgroundThemeBrush")
            : new Microsoft.UI.Xaml.Media.SolidColorBrush(Windows.UI.Color.FromArgb(255, 11, 11, 11));
    }

    private void SyncVisualizerTimer()
    {
        var shouldRun = _active && _windowVisible && _visualizer && Session.Daemon.Playing && !global::Kopuz.Theme.ReduceAnimations;
        if (shouldRun)
        {
            if (!_vizTimer.IsRunning) _vizTimer.Start();
        }
        else
        {
            if (_vizTimer.IsRunning) _vizTimer.Stop();
            if (_visualizer)
            {
                for (var i = 0; i < VisualizerBars; i++) SetBar(i, 4.0);
            }
        }
    }

    private void StepVisualizer()
    {
        if (!_visualizer || !_active || !_windowVisible || Visibility != Visibility.Visible) return;
        var playing = Session.Daemon.Playing;
        if (!playing)
        {
            SyncVisualizerTimer();
            return;
        }
        _vizPhase += 0.24;
        for (var i = 0; i < VisualizerBars; i++)
        {
            var target = 6 + 28 * Math.Abs(Math.Sin(_vizPhase * (0.7 + (i % 5) * 0.18) + i * 0.55) * Math.Cos(_vizPhase * 0.41 + i * 0.27));
            SetBar(i, _barHeights[i] * 0.55 + target * 0.45);
        }
    }

    private bool _active;
    private int _activationGeneration;

    public void Activate()
    {
        _active = true;
        _activationGeneration++;
        PlayerTransport.Active = true;
        ApplyHighContrast();
        Update();
        ApplySide();
        Lyrics.Active = _side == "Lyrics";
        Lyrics.SetWindowVisible(_windowVisible);
        SyncVisualizerTimer();
        UpdateFullscreenIcon();
        CloseButton.Focus(FocusState.Programmatic);
    }

    public void Deactivate()
    {
        _active = false;
        _activationGeneration++;
        _vizTimer.Stop();
        PlayerTransport.Active = false;
        Lyrics.Active = false;
        Queue.Show(SidePane.None);
        // Release large 840px/1280px surfaces while Now Playing is closed so they don't pin RAM/VRAM.
        Art.SetKey(Cover, null);
        Art.SetKey(Backdrop, null);
        Backdrop.Source = null;
        if (Session.Window.AppWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen)
            Session.Window.AppWindow.SetPresenter(AppWindowPresenterKind.Default);
    }

    public void SetWindowVisible(bool visible)
    {
        _windowVisible = visible;
        Lyrics.SetWindowVisible(visible);
        SyncVisualizerTimer();
    }

    public void SelectSide(SidePane pane)
    {
        _side = pane switch
        {
            SidePane.Queue => "Queue",
            SidePane.Lyrics => "Lyrics",
            _ => "None",
        };
        ExitAmbientIfSideVisible();
        ApplySide();
    }

    private void ExitAmbientIfSideVisible()
    {
        if (_side == "None" || !_ambient) return;
        _ambient = false;
        AmbientToggle.IsChecked = false;
        ShowTools();
        ApplyAlbum();
        QualityText.Visibility = ActualHeight >= 760 ? Visibility.Visible : Visibility.Collapsed;
    }

    public void ToggleFullscreen() => OnToggleFullscreen(this, new RoutedEventArgs());

    public void RefreshLanguage()
    {
        Update();
        PlayerTransport.RefreshLanguage();
        Volume.RefreshLanguage();
        Queue.RefreshLanguage();
    }

    private void OnPluginsChanged()
    {
        if (_active) _ = LoadPluginPanelsAsync();
    }

    private void Update()
    {
        if (!_active) return;
        var track = Session.Daemon.Track;
        TitleText.Text = track?.Title ?? WireText.T("Nothing playing");
        UpdateFullscreenIcon();
        ArtistText.Text = track?.Artist ?? "";
        AlbumText.Text = track?.Album ?? "";
        ArtistLink.IsEnabled = track?.Credits.Any(credit => credit.HasKey) == true;
        ApplyAlbum();
        AlbumLink.IsEnabled = track?.AlbumId.Length > 0;
        MoreButton.IsEnabled = ShareButton.IsEnabled = track is not null;
        QualityText.Text = Quality(track);
        var key = Art.For(track);
        Art.SetKey(Cover, key);
        ApplyBackground();
        UpdateFavorite();
        SyncVisualizerTimer();
        if (_active) _ = LoadPluginPanelsAsync();
    }

    private void ApplyAlbum()
    {
        var album = Session.Daemon.Track?.Album;
        var shown = !_ambient && !string.IsNullOrEmpty(album);
        AlbumLink.Visibility = shown ? Visibility.Visible : Visibility.Collapsed;
        DotText.Visibility = shown ? Visibility.Visible : Visibility.Collapsed;
    }

    private async Task LoadPluginPanelsAsync()
    {
        if (!_active) return;
        var generation = _activationGeneration;
        var key = Session.Daemon.Track?.Key;
        var count = await PluginPanels.PopulateAsync(PluginsHost, PanelPlace.NowPlaying, key is not null ? new RenderPluginPanelRequest { TrackKey = key } : null);
        // A newer track's load or a deactivation superseded this visit.
        if (!_active || generation != _activationGeneration || count == PluginPanels.Superseded) return;
        PluginsTab.Visibility = count > 0 ? Visibility.Visible : Visibility.Collapsed;
        if (count == 0 && _side == "Plugins")
        {
            SetSide("Lyrics");
        }
    }

    /// <summary>The cover, a picture of the user's own, or nothing behind the player, darkened as the settings say.</summary>
    private void ApplyBackground()
    {
        ApplyHighContrast();
        if (global::Kopuz.Theme.HighContrast) return;
        Backdrop.Source = Session.Window.BackdropPicture;
        Darken.Opacity = Math.Clamp((Session.Config?.CoverArtDarkening ?? 0) / 100.0, MinDarkening, 0.95);
    }

    /// <summary>The words are always light here, so a bright cover is never shown as it is.</summary>
    private static readonly double MinDarkening = KyLook.On ? 0.72 : 0.60;

    private static string Quality(TrackInfo? track)
    {
        if (track is null) return "";
        var format = track.HasFormat ? track.Format : null;
        var depth = track.BitDepth > 0 ? $"{track.BitDepth}-bit" : null;
        var rate = track.Khz > 0 ? $"{track.Khz / 1000.0:0.#} kHz" : null;
        var bitrate = track.BitDepth == 0 && track.Bitrate > 0 ? $"{track.Bitrate} kbps" : null;
        return Format.Join(format, depth, rate, bitrate);
    }

    private void UpdateFavorite()
    {
        var track = Session.Daemon.Track;
        var favorite = track is not null && Session.IsFavorite(track.Key);
        FavoriteButton.Visibility = Session.FavoritesKnown ? Visibility.Visible : Visibility.Collapsed;
        FavoriteButton.IsEnabled = track is not null && Session.FavoritesKnown;
        FavoriteButton.IsChecked = favorite;
        var label = WireText.T(favorite ? "Remove from favorites" : "Add to favorites");
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(FavoriteButton, label);
        ToolTipService.SetToolTip(FavoriteButton, label);
        FavoriteGlyph.Glyph = favorite ? "\uEB52" : "\uEB51";
    }

    /// <summary>The cover takes whatever the slot leaves after its padding and the 0.9 width share, never a constant.</summary>
    private void LayoutCover(Windows.Foundation.Size slot)
    {
        if (slot.Width <= 0 || slot.Height <= 0) return;
        var side = Math.Clamp(Math.Min(0.9 * (slot.Width - 80), slot.Height - 24), 120, 840);
        CoverFrame.Width = CoverFrame.Height = side;
        VisualizerHost.Width = side;
        VisualizerHost.MaxWidth = side;
    }

    /// <summary>The side panel's width: the share the GPUI app gives it until somebody drags its edge.</summary>
    private static double SideWidth(double window) => Math.Clamp(KyEdge.Chosen("player") ?? Math.Min(window * (Looks.Now.PlayerLeft ? 0.5 : 0.38), 1000), 340, Math.Max(340, window - 420));

    private void ResizeSide(double? width)
    {
        KyEdge.Choose("player", width);
        if (width is not null) KyEdge.Choose("player", SideWidth(ActualWidth));
        ApplySize(new Windows.Foundation.Size(ActualWidth, ActualHeight));
    }

    private void ApplySize(Windows.Foundation.Size size)
    {
        if (size.Width <= 0 || size.Height <= 0) return;
        var compact = size.Height < 760;
        var sideWidth = SideWidth(size.Width);
        var showSide = size.Width >= 900 && _side != "None";
        SideColumn.Width = showSide ? new GridLength(sideWidth) : new GridLength(0);
        SideHost.Visibility = _edge.Visibility = showSide ? Visibility.Visible : Visibility.Collapsed;
        RevealButton.Visibility = size.Width >= 900 && _side == "None" ? Visibility.Visible : Visibility.Collapsed;

        var stageWidth = size.Width - (showSide ? sideWidth : 0);
        var controlsWidth = Math.Max(0, Math.Min(stageWidth, 640));
        Controls.Width = controlsWidth;
        var innerControls = Math.Max(0, controlsWidth - 48);

        TitleText.FontSize = compact ? 22 : 28;
        TitleText.TextWrapping = compact ? TextWrapping.NoWrap : TextWrapping.Wrap;
        TitleText.MaxLines = compact ? 1 : 2;
        QualityText.Visibility = !_ambient && !compact ? Visibility.Visible : Visibility.Collapsed;

        if (compact)
        {
            Place(TitleText, 0, 0, 3);
            Place(MetaRow, 1, 0, 3);
            Place(ActionsRow, 2, 0, 3);
            Place(PlayerTransport, 2, 0, 3);
            Place(VolumeRow, 2, 0, 3);
            // Every child spans the row, so the share of the free width never pushes the transport off the stage's centre line.
            ActionsRow.HorizontalAlignment = HorizontalAlignment.Left;
            ActionsRow.VerticalAlignment = VerticalAlignment.Bottom;
            ActionsRow.Margin = new Thickness(0, 8, 0, 4);
            PlayerTransport.HorizontalAlignment = HorizontalAlignment.Stretch;
            PlayerTransport.VerticalAlignment = VerticalAlignment.Bottom;
            PlayerTransport.Margin = new Thickness(0, 8, 0, 0);
            VolumeRow.HorizontalAlignment = HorizontalAlignment.Right;
            VolumeRow.VerticalAlignment = VerticalAlignment.Bottom;
            VolumeRow.Margin = new Thickness(0, 8, 0, 6);
            VolumeRow.Width = double.NaN;
            VolumeRow.MaxWidth = double.PositiveInfinity;
            PlayerTransport.Size = TransportSize.Compact;
            Volume.Wide = false;
            Volume.SliderWidth = 108;
            Volume.ShowSlider = innerControls >= 520;
        }
        else
        {
            Place(TitleText, 0, 0, 3);
            Place(MetaRow, 1, 0, 3);
            Place(ActionsRow, 2, 0, 3);
            Place(QualityText, 3, 0, 3);
            Place(PlayerTransport, 4, 0, 3);
            Place(VolumeRow, 5, 0, 3);
            ActionsRow.HorizontalAlignment = HorizontalAlignment.Center;
            ActionsRow.VerticalAlignment = VerticalAlignment.Center;
            ActionsRow.Margin = new Thickness(0, 13, 0, 0);
            QualityText.Margin = new Thickness(0, 11, 0, 0);
            PlayerTransport.HorizontalAlignment = HorizontalAlignment.Stretch;
            PlayerTransport.VerticalAlignment = VerticalAlignment.Center;
            PlayerTransport.Margin = new Thickness(0, 17, 0, 0);
            VolumeRow.HorizontalAlignment = HorizontalAlignment.Center;
            VolumeRow.VerticalAlignment = VerticalAlignment.Center;
            VolumeRow.Margin = new Thickness(0, 15, 0, 0);
            VolumeRow.Width = 288;
            VolumeRow.MaxWidth = 288;
            PlayerTransport.Size = TransportSize.Hero;
            Volume.Wide = true;
            Volume.ShowSlider = true;
        }
        if (Looks.Now.PlayerLeft) Left(compact);
    }

    /// <summary>The old app's stage: words at the left, what can be done with the song at their right, the volume over the whole width.</summary>
    private void Left(bool compact)
    {
        TitleText.HorizontalAlignment = MetaRow.HorizontalAlignment = QualityText.HorizontalAlignment = HorizontalAlignment.Left;
        TitleText.TextAlignment = TextAlignment.Left;
        ShareButton.Visibility = Visibility.Collapsed;
        Place(TitleText, 0, 0, 2);
        Place(MetaRow, 1, 0, 2);
        Place(ActionsRow, 0, 2, 1);
        Grid.SetRowSpan(ActionsRow, 2);
        ActionsRow.HorizontalAlignment = HorizontalAlignment.Right;
        ActionsRow.VerticalAlignment = VerticalAlignment.Center;
        ActionsRow.Margin = new Thickness(16, 0, 0, 0);
        MetaRow.Margin = new Thickness(0, 6, 0, 0);
        if (SideTabs.Parent is Border box) box.HorizontalAlignment = HorizontalAlignment.Left;
        if (SideHeader.Children[0] is Border gap) gap.Visibility = Visibility.Collapsed;
        if (compact)
        {
            PlayerTransport.Margin = new Thickness(0, 12, 0, 0);
            Place(VolumeRow, 3, 0, 3);
            VolumeRow.Margin = new Thickness(0, 8, 0, 0);
        }
        else QualityText.Margin = new Thickness(0, 8, 0, 0);
        VolumeRow.HorizontalAlignment = HorizontalAlignment.Stretch;
        VolumeRow.Width = double.NaN;
        VolumeRow.MaxWidth = double.PositiveInfinity;
        Volume.Wide = Volume.ShowSlider = true;
    }

    private static void Place(FrameworkElement element, int row, int column, int span)
    {
        Grid.SetRow(element, row);
        Grid.SetColumn(element, column);
        Grid.SetColumnSpan(element, span);
    }

    private void SetSide(string side)
    {
        if (_side is "Lyrics" or "Queue" or "Plugins") _lastSide = _side;
        _side = side;
        ApplySide();
    }

    private void ApplySide()
    {
        _choosing = true;
        var shown = _side == "None" ? _lastSide : _side;
        LyricsTab.IsChecked = shown == "Lyrics";
        QueueTab.IsChecked = shown == "Queue";
        PluginsTab.IsChecked = shown == "Plugins";
        _choosing = false;
        Lyrics.Visibility = _side == "Lyrics" ? Visibility.Visible : Visibility.Collapsed;
        Queue.Visibility = _side == "Queue" ? Visibility.Visible : Visibility.Collapsed;
        PluginsScroll.Visibility = _side == "Plugins" ? Visibility.Visible : Visibility.Collapsed;
        Lyrics.Active = _active && _side == "Lyrics";
        Queue.Show(_active && _side == "Queue" ? SidePane.Queue : SidePane.None);
        ApplySize(new Windows.Foundation.Size(ActualWidth, ActualHeight));
    }

    private void OnHidePanel(object sender, RoutedEventArgs args) => SetSide("None");

    private void OnShowPanel(object sender, RoutedEventArgs args) => SetSide(_lastSide);

    private void OnToggleVisualizer(object sender, RoutedEventArgs args)
    {
        _visualizer = VisualizerToggle.IsChecked == true;
        VisualizerHost.Visibility = _visualizer ? Visibility.Visible : Visibility.Collapsed;
        ShowTools();
        SyncVisualizerTimer();
    }

    private void OnToggleAmbient(object sender, RoutedEventArgs args)
    {
        _ambient = AmbientToggle.IsChecked == true;
        ShowTools();
        ApplyAlbum();
        QualityText.Visibility = !_ambient && ActualHeight >= 760 ? Visibility.Visible : Visibility.Collapsed;
        if (_ambient && _side != "None")
        {
            _preAmbientSide = _side;
            SetSide("None");
        }
        else if (!_ambient && _side == "None" && _preAmbientSide != "None")
        {
            SetSide(_preAmbientSide);
        }
    }

    private void OnToggleFullscreen(object sender, RoutedEventArgs args)
    {
        var window = Session.Window.AppWindow;
        var full = window.Presenter.Kind == AppWindowPresenterKind.FullScreen;
        window.SetPresenter(full ? AppWindowPresenterKind.Default : AppWindowPresenterKind.FullScreen);
        UpdateFullscreenIcon();
    }

    private void UpdateFullscreenIcon()
    {
        var full = Session.Window.AppWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen;
        FullscreenGlyph.Glyph = full ? "\uE73F" : "\uE740";
        var fullscreenLabel = WireText.T(full ? "Exit fullscreen (F11)" : "Fullscreen (F11)");
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(FullscreenButton, fullscreenLabel);
        ToolTipService.SetToolTip(FullscreenButton, fullscreenLabel);
    }

    private void OnSideChecked(object sender, RoutedEventArgs args)
    {
        if (_choosing || sender is not RadioButton { Tag: string tag } radio || radio.IsChecked != true) return;
        SetSide(tag);
        ExitAmbientIfSideVisible();
    }

    private void OnMoreOpening(object? sender, object args)
    {
        Actions.PlayingMenu(MoreMenu);
        MoreMenu.Items.Add(new MenuFlyoutSeparator());
        void Mode(string name, string glyph, bool on, Action click)
        {
            var item = new MenuFlyoutItem { Text = WireText.T(name), Icon = new FontIcon { Glyph = on ? "\uE73E" : glyph } };
            item.Click += (_, _) => click();
            MoreMenu.Items.Add(item);
        }
        Mode("Visualizer", "\uE9D9", _visualizer, () =>
        {
            VisualizerToggle.IsChecked = !_visualizer;
            OnToggleVisualizer(MoreMenu, new RoutedEventArgs());
        });
        Mode("Ambient mode", "\uE708", _ambient, () =>
        {
            AmbientToggle.IsChecked = !_ambient;
            OnToggleAmbient(MoreMenu, new RoutedEventArgs());
        });
        Mode("Fullscreen", "\uE740", Session.Window.AppWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen, ToggleFullscreen);
        UiText.Apply(MoreMenu);
    }

    private void OnClose(object sender, RoutedEventArgs args) => Session.Window.ShowNowPlaying(false);

    private void OnKeyDown(object sender, KeyRoutedEventArgs args)
    {
        if (args.Key == Windows.System.VirtualKey.F11)
        {
            OnToggleFullscreen(sender, args);
            args.Handled = true;
            return;
        }
        if (args.Key != Windows.System.VirtualKey.Escape) return;
        Session.Window.ShowNowPlaying(false);
        args.Handled = true;
    }

    private void OnFavorite(object sender, RoutedEventArgs args)
    {
        if (Session.Daemon.Track is { } track) Session.SetFavorite(track.Key, !Session.IsFavorite(track.Key));
    }

    private void OnArtist(object sender, RoutedEventArgs args)
    {
        if (Session.Daemon.Track?.Credits.FirstOrDefault(credit => credit.HasKey) is not { } credit) return;
        Session.Window.ShowNowPlaying(false);
        Session.Navigate(typeof(Pages.ArtistPage), new ArtistInfo { Key = credit.Key, Name = credit.Name });
    }

    private void OnAlbum(object sender, RoutedEventArgs args)
    {
        if (Session.Daemon.Track?.AlbumId is not { Length: > 0 } album) return;
        Session.Window.ShowNowPlaying(false);
        Session.Navigate(typeof(Pages.DetailPage), new Detail.Album(album));
    }
}
