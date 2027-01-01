using Kopuz.V1;
using Color = Windows.UI.Color;

namespace Kopuz.KY;

/// <summary>
/// What the words lie on when a cover is behind the window. However bright the cover, with the window's ground over it no
/// spot gets brighter than a level the words can still be read on (on a light window: none darker). A cover that is
/// dark enough by itself is left exactly as it is, and the colours keep their hue.
/// </summary>
internal static class KyGround
{
    /// <summary>Whether a picture may be behind the words.</summary>
    public static bool Covered => Session.Config is { } config && (config.CoverArtBackground || config.CustomBackgroundPath is { Length: > 0 });

    private static double Scrim => Math.Min(Session.Config?.CoverArtDarkening ?? 0, 95) / 100.0;

    /// <summary>The brightest grey behind the words, out of 255; on a light window the darkest. Darker still where the user asks for dark.</summary>
    private static double Level(bool dark) => dark ? 62 - 18 * Scrim : 214 + 18 * Scrim;

    /// <summary>The hardest ground the words may meet: that grey, or the palette's own where nothing is behind it.</summary>
    public static Color Hardest(Color bg, bool dark)
    {
        if (!Covered) return bg;
        var level = (byte)Math.Round(Level(dark));
        var grey = Color.FromArgb(255, level, level, level);
        return Theme.RelativeLuminance(bg) > Theme.RelativeLuminance(grey) == dark ? bg : grey;
    }

    /// <summary>For the key of what is painted: the colours of the words follow how dark the user wants it.</summary>
    public static string Key => Covered ? $"{Math.Round(Scrim * 20)}" : "";

    /// <summary>How bright the picture itself may be (on a light window: how dark), with <paramref name="share"/> of the ground over it.</summary>
    public static int Bound(Color ground, double share, bool dark)
    {
        // The ground in rough steps: from cover to cover it hardly differs, and the picture is not to be worked out twice for it.
        var under = Math.Round((.2126 * ground.R + .7152 * ground.G + .0722 * ground.B) / 16) * 16;
        var bound = (Level(dark) - share * under) / Math.Max(.05, 1 - share);
        return dark ? (int)(Math.Clamp(bound, 24, 255) / 5) * 5 : (int)Math.Ceiling(Math.Clamp(bound, 0, 235) / 5) * 5;
    }

    /// <summary>How much of a picture's own contrast is kept when it is toned down: at 1 all of it, and the dark parts get darker by as much.</summary>
    private const double Contrast = .85;

    /// <summary>
    /// Tones a picture down until its brightest parts are at <paramref name="bound"/> (on a light window: up, its darkest).
    /// All of it goes along, so that what is brighter on the cover is brighter here too: with only the bright spots held
    /// back, a face, white letters and a blue sky all end up as the same flat grey.
    /// </summary>
    public static void Fit(byte[] bgra, int bound, bool dark)
    {
        if (dark ? bound >= 255 : bound <= 0) return;
        const int Steps = 1024;
        var light = new float[256];
        for (var value = 0; value < 256; value++) light[value] = (float)Math.Pow(value / 255.0, 2.2);
        // The steps go by the square root of the light, where the eye wants them.
        int Step(int i) => (int)(MathF.Sqrt(Math.Min(1, .0722f * light[bgra[i]] + .7152f * light[bgra[i + 1]] + .2126f * light[bgra[i + 2]])) * (Steps - 1));
        // How far a step is from the window's own end: from black, on a light window from white.
        double Far(int step)
        {
            var level = 255 * Math.Pow(step / (Steps - 1.0), 2 / 2.2);
            return dark ? level : 255 - level;
        }
        var count = new int[Steps];
        for (var i = 0; i + 3 < bgra.Length; i += 4) count[Step(i)]++;
        // The brightest part that matters: a few glints are not to darken all the rest.
        var glints = bgra.Length / 4 / 50;
        var at = dark ? Steps - 1 : 0;
        for (var seen = count[at]; seen <= glints && (dark ? at > 0 : at < Steps - 1); seen += count[at]) at += dark ? -1 : 1;
        double most = dark ? bound : 255 - bound, peak = Far(at);
        // By how bright a spot is: how much of its colour (on a light window: of what it lacks to white) is kept.
        var keep = new float[Steps];
        for (var step = 0; step < Steps; step++)
        {
            var far = Math.Max(1, Far(step));
            var to = peak <= most ? most : most * Math.Pow(Math.Min(1, far / peak), Contrast);
            keep[step] = (float)Math.Min(1, to / far);
        }
        for (var i = 0; i + 3 < bgra.Length; i += 4)
        {
            var by = keep[Step(i)];
            if (by >= 1) continue;
            for (var c = 0; c < 3; c++) bgra[i + c] = dark ? (byte)(bgra[i + c] * by) : (byte)(255 - (255 - bgra[i + c]) * by);
        }
    }
}
