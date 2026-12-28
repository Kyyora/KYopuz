using Grpc.Core;
using Kopuz.V1;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using Microsoft.UI.Xaml.Media.Imaging;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;
using Color = Windows.UI.Color;

namespace Kopuz;

/// <summary>
/// The playing cover, or a picture of the user's own, behind the whole window. A cover is a haze of its colours unless
/// somebody wants the picture itself, which is blurred and darkened as the settings shared with the GPUI app say.
/// It is worked out once per picture, so a still backdrop costs nothing to keep.
/// </summary>
public sealed partial class MainWindow
{
    private readonly Grid _backdrop = new() { IsHitTestVisible = false, Opacity = 0, FlowDirection = FlowDirection.LeftToRight };
    private readonly Image _backdropLeaving = new() { Stretch = Stretch.UniformToFill, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
    private readonly Image _backdropShown = new() { Stretch = Stretch.UniformToFill, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
    private readonly Border _backdropScrim = new();
    private Storyboard? _backdropFade;
    private CancellationTokenSource? _backdropLoad;
    private string? _backdropKey;

    /// <summary>The picture behind the window now, so the full-screen player shows the same one.</summary>
    internal ImageSource? BackdropPicture { get; private set; }

    internal event Action? BackdropChanged;

    private void SetUpBackdrop()
    {
        KY.KyHaze.Changed += UpdateBackdrop;
        Grid.SetRowSpan(_backdrop, 3);
        _backdrop.Children.Add(_backdropLeaving);
        _backdrop.Children.Add(_backdropShown);
        _backdrop.Children.Add(_backdropScrim);
        Root.Children.Insert(0, _backdrop);
        Root.SizeChanged += (_, _) => UpdateBackdrop();
        Session.ConfigChanged += UpdateBackdrop;
        Daemon.TrackChanged += UpdateBackdrop;
        UpdateBackdrop();
    }

    private void UpdateBackdrop()
    {
        if (_closed || Session.Config is not { } config || Root.ActualWidth < 1) return;
        var ground = _look == Look.Kopuz ? Palette.Parse(CurrentPalette.Bg)
            : Root.ActualTheme == ElementTheme.Light ? Color.FromArgb(255, 0xF3, 0xF3, 0xF3) : Color.FromArgb(255, 0x20, 0x20, 0x20);
        var scrim = Math.Min(config.CoverArtDarkening, 95) / 100.0;
        var custom = config.CustomBackgroundPath is { Length: > 0 } path && File.Exists(path) ? path : null;
        var haze = custom is null && KY.KyHaze.On;
        Color Ground(double share) => Color.FromArgb((byte)Math.Round(255 * share), ground.R, ground.G, ground.B);
        _backdropScrim.Background = haze ? KY.KyHaze.Scrim(scrim, Ground) : new SolidColorBrush(Ground(scrim));

        var cover = custom is null && config.CoverArtBackground ? Art.For(Daemon.Track) : null;
        if (global::Kopuz.Theme.HighContrast) custom = cover = null;
        var blur = haze ? KY.KyHaze.Blur : (int)Math.Min(config.CoverArtBlur, 100);
        // Rounded up, so dragging the window's edge doesn't work the picture out again at every step.
        var width = Math.Ceiling(Root.ActualWidth / 320) * 320;
        var height = Math.Ceiling(Root.ActualHeight / 320) * 320;
        var dim = haze && Palette.Luminance(ground) < .5;   // on a light window a bright cover is right as it is
        var key = custom is null && cover is null ? "" : $"{custom ?? cover}|{(haze ? $"haze {dim}" : blur)}|{width}|{height}";
        if (key == _backdropKey) return;
        _backdropKey = key;
        _backdropLoad?.Cancel();
        _backdropLoad = CancellationTokenSource.CreateLinkedTokenSource(Lifetime);
        if (key.Length == 0) ShowBackdrop(null);
        else _ = LoadBackdropAsync(custom, cover, blur, dim, width, height, _backdropLoad.Token);
    }

    private async Task LoadBackdropAsync(string? custom, string? cover, int blur, bool dim, double width, double height, CancellationToken token)
    {
        ImageSource? picture = null;
        try
        {
            using var stream = custom is not null
                ? await FileRandomAccessStream.OpenAsync(custom, Windows.Storage.FileAccessMode.Read)
                : await OpenCoverAsync(cover!, BackdropAsk(blur, width, height), token);
            if (stream is { Size: > 0 }) picture = await RenderBackdropAsync(stream, blur, dim, width, height, token);
        }
        catch (Exception error) when (error is Grpc.Core.RpcException or OperationCanceledException or IOException or UnauthorizedAccessException
            or ArgumentException or System.Runtime.InteropServices.COMException)
        {
        }
        if (token.IsCancellationRequested || _closed) return;
        // Asked again at the next change: the service may have been starting.
        if (picture is null) _backdropKey = null;
        ShowBackdrop(picture);
    }

    /// <summary>How large a cover to ask for: a blurred one is drawn small (RenderBackdropAsync), so a small one does.</summary>
    private static int BackdropAsk(int blur, double width, double height) =>
        blur == 0 ? 1024 : (int)Math.Clamp(Math.Ceiling(4 * Math.Max(width, height) / blur / 128) * 128, 256, 1024);

    /// <summary>A cover's file as the daemon keeps it, at its start; null when it is too large or there is none to ask for.</summary>
    private static async Task<IRandomAccessStream?> OpenCoverAsync(string key, int size, CancellationToken token)
    {
        if (Art.Request(key, size) is not { } request) return null;
        using var response = Session.Daemon.Api.GetArtwork(request, cancellationToken: token);
        var stream = new InMemoryRandomAccessStream();
        var kept = false;
        try
        {
            await foreach (var chunk in response.ResponseStream.ReadAllAsync(token))
            {
                if (stream.Size + (ulong)chunk.Data.Length > 12 * 1024 * 1024) return null;
                await stream.WriteAsync(chunk.Data.ToByteArray().AsBuffer());
            }
            stream.Seek(0);
            kept = true;
            return stream;
        }
        finally
        {
            if (!kept) stream.Dispose();
        }
    }

    /// <summary>Decoded no larger than the blur leaves detail for, which keeps a soft backdrop down to a few kilobytes.</summary>
    private static async Task<ImageSource> RenderBackdropAsync(IRandomAccessStream stream, int blur, bool dim, double width, double height, CancellationToken token)
    {
        var decoder = await BitmapDecoder.CreateAsync(stream);
        var span = Math.Max(width, height);
        var wanted = blur == 0 ? Math.Min(span, 1920) : Math.Clamp(4 * span / blur, 128, 960);
        var fit = Math.Min(1, wanted / Math.Max(decoder.PixelWidth, decoder.PixelHeight));
        var w = Math.Max(1, (int)Math.Round(decoder.PixelWidth * fit));
        var h = Math.Max(1, (int)Math.Round(decoder.PixelHeight * fit));
        var data = await decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied,
            new BitmapTransform { ScaledWidth = (uint)w, ScaledHeight = (uint)h, InterpolationMode = BitmapInterpolationMode.Fant },
            ExifOrientationMode.RespectExifOrientation, ColorManagementMode.DoNotColorManage);
        var pixels = data.DetachPixelData();
        if (decoder.OrientedPixelWidth != decoder.PixelWidth) (w, h) = (h, w);
        if (blur > 0)
        {
            var sigma = blur / Math.Max(width / w, height / h);
            await Task.Run(() =>
            {
                Blur(pixels, w, h, sigma);
                if (dim) KY.KyHaze.Even(pixels);
            }, token);
        }
        var bitmap = new WriteableBitmap(w, h);
        pixels.CopyTo(0, bitmap.PixelBuffer, 0, pixels.Length);
        bitmap.Invalidate();
        return bitmap;
    }

    /// <summary>Three box blurs, which together are as good as a Gaussian of <paramref name="sigma"/>.</summary>
    private static void Blur(byte[] pixels, int w, int h, double sigma)
    {
        var radius = (int)Math.Round((Math.Sqrt(4 * sigma * sigma + 1) - 1) / 2);
        if (radius < 1) return;
        var from = new float[pixels.Length];
        var to = new float[pixels.Length];
        for (var i = 0; i < pixels.Length; i++) from[i] = pixels[i];
        for (var pass = 0; pass < 3; pass++)
        {
            Box(from, to, h, w, w * 4, 4, radius);
            Box(to, from, w, h, 4, w * 4, radius);
        }
        for (var i = 0; i < pixels.Length; i++) pixels[i] = (byte)Math.Clamp(from[i] + .5f, 0, 255);
    }

    private static void Box(float[] from, float[] to, int lines, int length, int lineStep, int step, int radius)
    {
        var share = 1f / (2 * radius + 1);
        for (var line = 0; line < lines; line++)
            for (var channel = 0; channel < 4; channel++)
            {
                var start = line * lineStep + channel;
                float At(int at) => from[start + Math.Clamp(at, 0, length - 1) * step];
                var sum = 0f;
                for (var at = -radius; at <= radius; at++) sum += At(at);
                for (var at = 0; at < length; at++)
                {
                    to[start + at * step] = sum * share;
                    sum += At(at + radius + 1) - At(at - radius);
                }
            }
    }

    private void ShowBackdrop(ImageSource? picture)
    {
        if (picture is null && BackdropPicture is null) return;
        _backdropFade?.Stop();
        var first = BackdropPicture is null;
        if (picture is not null)
        {
            _backdropLeaving.Source = BackdropPicture;
            _backdropShown.Source = picture;
        }
        BackdropPicture = picture;
        BackdropChanged?.Invoke();
        // Set outright: what the storyboard shows is dropped when it stops.
        _backdrop.Opacity = picture is null ? 0 : 1;
        _backdropShown.Opacity = 1;
        void Settle()
        {
            _backdropLeaving.Source = null;
            if (BackdropPicture is null) _backdropShown.Source = null;
        }
        if (Session.Config?.ReduceAnimations == true)
        {
            Settle();
            return;
        }
        var whole = picture is null || first;
        var fade = new DoubleAnimation
        {
            From = picture is null ? 1 : 0, To = picture is null ? 0 : 1, Duration = TimeSpan.FromMilliseconds(450),
            EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
        };
        Storyboard.SetTarget(fade, whole ? _backdrop : _backdropShown);
        Storyboard.SetTargetProperty(fade, "Opacity");
        var board = _backdropFade = new Storyboard { Children = { fade } };
        board.Completed += (_, _) => { if (ReferenceEquals(board, _backdropFade)) Settle(); };
        board.Begin();
    }
}
