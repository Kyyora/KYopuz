using Microsoft.UI.Xaml.Media;
using Color = Windows.UI.Color;

namespace Kopuz.KY;

/// <summary>
/// The cover behind the app as a haze: only its colours, where they are on the cover, soft and never louder than the
/// words over them. Nothing in it can be made out. The other way is the picture itself, blurred as much as one likes.
/// </summary>
internal static class KyHaze
{
    /// <summary>In Kopuz's percent. Far enough that no shape is left.</summary>
    public const int Blur = 90;

    /// <summary>The brightest a haze gets on average, out of 255: a white cover would light up the whole window.</summary>
    private const double Most = 118;

    private static readonly string Kept = Path.Combine(App.SettingsPath, "ky-cover-background");
    private static bool? _on;

    public static event Action? Changed;

    public static bool On
    {
        get => _on ??= Read();
        set
        {
            if (value == On) return;
            _on = value;
            try
            {
                Directory.CreateDirectory(App.SettingsPath);
                File.WriteAllText(Kept, value ? "haze" : "picture");
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                WindowLog.Write($"ky haze: {error.Message}");
            }
            Changed?.Invoke();
        }
    }

    private static bool Read()
    {
        try { return !File.Exists(Kept) || File.ReadAllText(Kept).Trim() != "picture"; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return true; }
    }

    public static double Thinnest(double dark) => .42 + dark * .45;

    /// <summary>The window's ground over the haze: thinnest at the top, thicker down to the player bar. How dark is still the user's to say.</summary>
    public static Brush Scrim(double dark, Func<double, Color> ground)
    {
        var share = Thinnest(dark) + .08;
        return new LinearGradientBrush
        {
            StartPoint = new(0, 0), EndPoint = new(0, 1),
            GradientStops = { new GradientStop { Offset = 0, Color = ground(Thinnest(dark)) }, new GradientStop { Offset = 1, Color = ground(Math.Min(.97, share + .10)) } },
        };
    }

    /// <summary>Takes a bright cover down as a whole, so that its colours keep their hue and their places.</summary>
    public static void Even(byte[] bgra)
    {
        double sum = 0;
        for (var i = 0; i + 3 < bgra.Length; i += 4) sum += .0722 * bgra[i] + .7152 * bgra[i + 1] + .2126 * bgra[i + 2];
        var mean = sum / Math.Max(1, bgra.Length / 4);
        if (mean <= Most) return;
        var by = Most / mean;
        for (var i = 0; i + 3 < bgra.Length; i += 4)
            for (var c = 0; c < 3; c++) bgra[i + c] = (byte)(bgra[i + c] * by);
    }
}
