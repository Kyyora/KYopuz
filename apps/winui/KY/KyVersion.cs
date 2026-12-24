using System.Globalization;

namespace Kopuz.KY;

/// <summary>Version numbers as people read them.</summary>
internal static class KyVersion
{
    /// <summary>"1.0.0" is 1.0, "1.0.2" stays, "1.1.0-beta.2" is 1.1 beta 2.</summary>
    public static string Ours(string version)
    {
        var parts = version.Split('-', 2);
        return Short(parts[0]) + (parts.Length > 1 ? " " + parts[1].Replace('.', ' ') : "");
    }

    /// <summary>"1.3.0-nightly.20261224" is 1.3 (24 Dec), the second one of that day 1.3 (24 Dec, no. 2).</summary>
    public static string Kopuz(string version)
    {
        var parts = version.Split('-', 2);
        var words = parts.Length > 1 ? parts[1].Split('.') : [];
        if (words.Length < 2 || !DateTime.TryParseExact(words[1], "yyyyMMdd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var day)) return Short(parts[0]);
        var date = day.ToString(day.Year == DateTime.Today.Year ? "d MMM" : "d MMM yyyy", CultureInfo.CurrentCulture);
        return $"{Short(parts[0])} ({date}{(words.Length > 2 ? $", no. {words[2]}" : "")})";
    }

    private static string Short(string number) => number.EndsWith(".0", StringComparison.Ordinal) && number.Count(letter => letter == '.') == 2 ? number[..^2] : number;
}
