using Windows.Graphics.Imaging;
using Windows.UI.ViewManagement;
using Color = Windows.UI.Color;

namespace Kopuz.KY;

/// <summary>
/// The colours a cover lends the window, worked out as the GPUI app does (its <c>store/palette.rs</c> and
/// <c>theme/system.rs</c>): the colour the cover has most of seeds a Material content scheme.
/// </summary>
internal static class KyPalette
{
    private const int Sample = 48;
    private const double GreyBelow = 15;

    /// <summary>The palette of the cover in <paramref name="decoder"/>; null outside the Kopuz look or when it can't be read.</summary>
    public static async Task<Palette?> ReadAsync(BitmapDecoder decoder, string name)
    {
        if (!KyLook.On) return null;
        var fit = Math.Min(1.0, Sample / (double)Math.Max(decoder.PixelWidth, decoder.PixelHeight));
        var transform = new BitmapTransform
        {
            ScaledWidth = (uint)Math.Max(1, Math.Round(decoder.PixelWidth * fit)), ScaledHeight = (uint)Math.Max(1, Math.Round(decoder.PixelHeight * fit)),
            InterpolationMode = BitmapInterpolationMode.Fant,
        };
        var data = await decoder.GetPixelDataAsync(BitmapPixelFormat.Rgba8, BitmapAlphaMode.Straight, transform,
            ExifOrientationMode.IgnoreExifOrientation, ColorManagementMode.DoNotColorManage);
        if (Swatches(data.DetachPixelData()) is not { } swatches) return null;
        return FromCover(name, swatches.Vibrant, swatches.Dominant, WindowsIsDark);
    }

    private static bool WindowsIsDark => Palette.Luminance(new UISettings().GetColorValue(UIColorType.Background)) < 0.5;

    /// <summary>
    /// What the cover is mostly made of, and its colour; the first stands in for the second on a grey cover. The colour is
    /// that of the hue the cover has most of. The GPUI app takes the liveliest one however little there is of it: on one
    /// coloured cover in twelve that is a speck nobody would name, such as a guitar's neck in a red room.
    /// </summary>
    internal static (Color Dominant, Color Vibrant)? Swatches(byte[] rgba)
    {
        var counts = new int[4096];
        var sums = new int[4096 * 3];
        for (var i = 0; i + 3 < rgba.Length; i += 4)
        {
            if (rgba[i + 3] < 128) continue;
            var bucket = (rgba[i] >> 4) << 8 | (rgba[i + 1] >> 4) << 4 | rgba[i + 2] >> 4;
            counts[bucket]++;
            for (var c = 0; c < 3; c++) sums[bucket * 3 + c] += rgba[i + c];
        }
        Color Average(int bucket)
        {
            byte At(int c) => (byte)(sums[bucket * 3 + c] / Math.Max(1, counts[bucket]));
            return Color.FromArgb(255, At(0), At(1), At(2));
        }
        var busiest = 0;
        // The last of equals wins, as Rust's max_by_key has it.
        for (var bucket = 0; bucket < counts.Length; bucket++)
            if (counts[bucket] >= counts[busiest]) busiest = bucket;
        if (counts[busiest] == 0) return null;
        var dominant = Average(busiest);
        // Each bucket counts for its hue by how much of the cover it is and how colourful.
        const int Hues = 36;
        var found = new List<(Color Color, double Hue, double Weight)>();
        var circle = new double[Hues];
        var all = 0;
        for (var bucket = 0; bucket < counts.Length; bucket++)
        {
            if (counts[bucket] == 0) continue;
            all += counts[bucket];
            var color = Average(bucket);
            var (hue, chroma, tone) = Hct.Of(color);
            if (chroma < 10 || tone is < 8 or > 96) continue;
            var weight = counts[bucket] * Math.Min(chroma, 60) / 60;
            found.Add((color, hue, weight * Math.Sqrt(Math.Min(chroma, 60) / 60)));
            circle[(int)(hue / 360 * Hues) % Hues] += weight;
        }
        double Near(int at) => circle[at] + .75 * (circle[(at + 1) % Hues] + circle[(at + Hues - 1) % Hues]) + .35 * (circle[(at + 2) % Hues] + circle[(at + Hues - 2) % Hues]);
        var most = Enumerable.Range(0, Hues).MaxBy(Near);
        if (Near(most) < all * .012) return (dominant, dominant);
        var middle = (most + .5) * 360 / Hues;
        var family = found.Where(one => Math.Abs((one.Hue - middle + 540) % 360 - 180) <= 25).ToList();
        var whole = family.Sum(one => one.Weight);
        if (whole <= 0) return (dominant, dominant);
        byte Mean(Func<Color, byte> part) => (byte)Math.Round(family.Sum(one => part(one.Color) * one.Weight) / whole);
        return (dominant, Color.FromArgb(255, Mean(color => color.R), Mean(color => color.G), Mean(color => color.B)));
    }

    /// <summary>Material's content scheme for a coloured cover, its monochrome one for a grey cover, on Kopuz's thirteen tokens.</summary>
    internal static Palette FromCover(string name, Color vibrant, Color dominant, bool dark)
    {
        var seed = Hct.Of(vibrant);
        if (seed.Chroma < GreyBelow) seed = Hct.Of(dominant);
        var (hue, chroma, tone) = seed;
        var grey = chroma < GreyBelow;
        if (grey) chroma = 0;

        string Neutral(double light) => Hex(hue, chroma / 8, light);
        string Quiet(double light) => Hex(hue, grey ? 0 : chroma / 8 + 4, light);
        string Accent(double light) => Hex(hue, chroma, Math.Clamp(light, 0, 100));
        // The container keeps the cover's own tone, and the accent stays ten tones clear of it.
        var container = grey ? dark ? 85 : 25 : tone;
        var accent = grey ? dark ? 100 : 0 : dark ? Clear(80, container, 1) : Clear(40, container, -1);
        var step = dark ? 5 : -5;
        // Hovered and pressed keep the hue and chroma the accent came out with, which can be less than asked for.
        var worn = Hct.Of(Palette.Parse(Accent(accent)));
        string Toned(double by) => Hex(worn.Hue, worn.Chroma, Math.Clamp(worn.Tone + by, 0, 100));
        return new Palette(name, dark, Bg: Neutral(dark ? 6 : 98), Raised: Neutral(dark ? 12 : 94), Surface: Quiet(dark ? 80 : 30),
            Text: Neutral(dark ? 90 : 10), TextMuted: Quiet(dark ? 80 : 30),
            Accent: Accent(accent), AccentSoft: Toned(step), AccentAlt: Toned(step * 2), AccentDeep: Accent(container),
            Highlight: Hex(hue + 60, chroma, dark ? 80 : 40), HighlightDark: Hex(hue + 60, chroma, tone),
            Progress: Accent(accent), Danger: Hex(25, 84, dark ? 80 : 40));
    }

    private static double Clear(double accent, double container, int away)
    {
        if ((accent - container) * away < 10) accent = Math.Clamp(container + 10 * away, 0, 100);
        // Material keeps both off the fifties, where neither black nor white reads well on them.
        return accent is >= 50 and < 60 ? away > 0 ? 60 : 49 : accent;
    }

    private static string Hex(double hue, double chroma, double tone)
    {
        var color = Hct.Color(hue, chroma, tone);
        return $"#{color.R:x2}{color.G:x2}{color.B:x2}";
    }

    /// <summary>Material's hue, chroma and tone: CAM16 under its standard viewing conditions, with L* for the tone.</summary>
    internal static class Hct
    {
        private const double Surround = 0.69;
        private static readonly double N = LuminanceOf(50) / 100;
        private static readonly double Nbb = 0.725 / Math.Pow(N, 0.2);
        private static readonly double Z = 1.48 + Math.Sqrt(N);
        private static readonly double Fl = FlOf(200 / Math.PI * LuminanceOf(50) / 100);
        private static readonly double[] Adapt = AdaptTo(Cones(95.047, 100, 108.883), 200 / Math.PI * LuminanceOf(50) / 100);
        private static readonly double White = Achromatic(Compress(Cones(95.047, 100, 108.883)));

        private static double FlOf(double light)
        {
            var k = 1 / (5 * light + 1);
            var k4 = k * k * k * k;
            return k4 * light + 0.1 * (1 - k4) * (1 - k4) * Math.Cbrt(5 * light);
        }

        private static double[] AdaptTo(double[] white, double light)
        {
            var d = Math.Clamp(1 - 1 / 3.6 * Math.Exp((-light - 42) / 92), 0, 1);
            return [d * (100 / white[0]) + 1 - d, d * (100 / white[1]) + 1 - d, d * (100 / white[2]) + 1 - d];
        }

        private static double[] Cones(double x, double y, double z) =>
        [
            0.401288 * x + 0.650173 * y - 0.051461 * z,
            -0.250268 * x + 1.204414 * y + 0.045854 * z,
            -0.002079 * x + 0.048952 * y + 0.953127 * z,
        ];

        private static double[] Compress(double[] cones)
        {
            var to = new double[3];
            for (var c = 0; c < 3; c++)
            {
                var value = Adapt[c] * cones[c];
                var f = Math.Pow(Fl * Math.Abs(value) / 100, 0.42);
                to[c] = Math.Sign(value) * 400 * f / (f + 27.13);
            }
            return to;
        }

        private static double Achromatic(double[] a) => (40 * a[0] + 20 * a[1] + a[2]) / 20 * Nbb;

        private static double Eccentricity(double hue) => 0.25 * (Math.Cos(hue + 2) + 3.8);

        private static readonly double Inner = Math.Pow(1.64 - Math.Pow(0.29, N), 0.73);

        public static (double Hue, double Chroma, double Tone) Of(Color color)
        {
            var (r, g, b) = (Linear(color.R), Linear(color.G), Linear(color.B));
            var x = 0.41233895 * r + 0.35762064 * g + 0.18051042 * b;
            var y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            var z = 0.01932141 * r + 0.11916382 * g + 0.95034478 * b;
            var a = Compress(Cones(x, y, z));
            var redGreen = (11 * a[0] - 12 * a[1] + a[2]) / 11;
            var yellowBlue = (a[0] + a[1] - 2 * a[2]) / 9;
            var hue = Math.Atan2(yellowBlue, redGreen);
            if (hue < 0) hue += 2 * Math.PI;
            var lightness = 100 * Math.Pow(Achromatic(a) / White, Surround * Z);
            var turned = hue < 20.14 / 180 * Math.PI ? hue + 2 * Math.PI : hue;
            var t = 50000 / 13.0 * Eccentricity(turned) * Nbb * Math.Sqrt(redGreen * redGreen + yellowBlue * yellowBlue)
                / ((20 * a[0] + 20 * a[1] + 21 * a[2]) / 20 + 0.305);
            return (hue * 180 / Math.PI, Math.Pow(t, 0.9) * Inner * Math.Sqrt(lightness / 100), ToneOf(y));
        }

        /// <summary>The colour at this hue and tone with the chroma asked for, or the most the screen can show there.</summary>
        public static Color Color(double hue, double chroma, double tone)
        {
            var y = LuminanceOf(tone);
            if (chroma < 0.0001 || tone is < 0.0001 or > 99.9999) return Grey(y);
            var radians = (hue % 360 + 360) % 360 / 180 * Math.PI;
            if (Solve(radians, chroma, y) is { } exact) return exact;
            var (low, high, best) = (0.0, chroma, Grey(y));
            for (var round = 0; round < 24; round++)
            {
                var middle = (low + high) / 2;
                if (Solve(radians, middle, y) is { } shown) (low, best) = (middle, shown);
                else high = middle;
            }
            return best;
        }

        private static Color Grey(double y)
        {
            var level = Delinear(y);
            return global::Windows.UI.Color.FromArgb(255, level, level, level);
        }

        private static Color? Solve(double hue, double chroma, double y)
        {
            var j = Math.Sqrt(y) * 11;
            var p1 = Eccentricity(hue) * (50000 / 13.0) * Nbb;
            var (sin, cos) = Math.SinCos(hue);
            for (var round = 0; round < 5; round++)
            {
                var scaled = j / 100;
                var t = Math.Pow((chroma == 0 || j == 0 ? 0 : chroma / Math.Sqrt(scaled)) / Inner, 1 / 0.9);
                var p2 = White * Math.Pow(scaled, 1 / Surround / Z) / Nbb;
                var gamma = 23 * (p2 + 0.305) * t / (23 * p1 + 11 * t * cos + 108 * t * sin);
                var (a, b) = (gamma * cos, gamma * sin);
                var red = Expand((460 * p2 + 451 * a + 288 * b) / 1403, 0);
                var green = Expand((460 * p2 - 891 * a - 261 * b) / 1403, 1);
                var blue = Expand((460 * p2 - 220 * a - 6300 * b) / 1403, 2);
                var x = 1.8620678 * red - 1.0112547 * green + 0.14918678 * blue;
                var up = 0.38752654 * red + 0.62144744 * green - 0.00897398 * blue;
                var z = -0.01584150 * red - 0.03412294 * green + 1.0499644 * blue;
                var r = 3.2413774792388685 * x - 1.5376652402851851 * up - 0.49885366846268053 * z;
                var g = -0.9691452513005321 * x + 1.8758853451067872 * up + 0.04156585616912061 * z;
                var bl = 0.05562093689691305 * x - 0.20395524564742123 * up + 1.0571799111220335 * z;
                if (r < 0 || g < 0 || bl < 0) return null;
                var got = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
                if (got <= 0) return null;
                if (round == 4 || Math.Abs(got - y) < 0.002)
                    return r > 100.01 || g > 100.01 || bl > 100.01 ? null
                        : global::Windows.UI.Color.FromArgb(255, Delinear(r), Delinear(g), Delinear(bl));
                j -= (got - y) * j / (2 * got);
            }
            return null;
        }

        private static double Expand(double adapted, int cone)
        {
            var size = Math.Abs(adapted);
            var f = Math.Max(0, 27.13 * size / (400 - size));
            return Math.Sign(adapted) * (100 / Fl) * Math.Pow(f, 1 / 0.42) / Adapt[cone];
        }

        private static double LuminanceOf(double tone)
        {
            var f = (tone + 16) / 116;
            return 100 * (f * f * f > 216.0 / 24389 ? f * f * f : (116 * f - 16) / (24389.0 / 27));
        }

        private static double ToneOf(double y)
        {
            var t = y / 100;
            return 116 * (t > 216.0 / 24389 ? Math.Cbrt(t) : (24389.0 / 27 * t + 16) / 116) - 16;
        }

        private static double Linear(byte channel)
        {
            var value = channel / 255.0;
            return 100 * (value <= 0.040449936 ? value / 12.92 : Math.Pow((value + 0.055) / 1.055, 2.4));
        }

        private static byte Delinear(double channel)
        {
            var value = channel / 100;
            return (byte)Math.Clamp(Math.Round(255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * Math.Pow(value, 1 / 2.4) - 0.055)), 0, 255);
        }
    }
}
