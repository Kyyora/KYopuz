namespace Kopuz.KY;

/// <summary>What this build is: KYopuz's own, built from Kopuz's source with this folder added.</summary>
internal static class KyBuild
{
    /// <summary>The official setup leaves its uninstaller beside the app. Without it this is our own build, which the
    /// official update would close and replace with the official app.</summary>
    public static bool Own { get; } = !File.Exists(Path.Combine(AppContext.BaseDirectory, "Uninstall.exe"));
}
