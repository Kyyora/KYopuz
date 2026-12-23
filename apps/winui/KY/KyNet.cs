namespace Kopuz.KY;

/// <summary>
/// One mistake behind a button is no reason to close the music player: an error nobody caught is written to crash.log, and
/// the app goes on. Not while it starts or closes, and not when the errors keep coming: then something is really broken.
/// </summary>
internal static class KyNet
{
    private const int Most = 5;
    private static readonly Queue<long> Recent = new();

    public static bool Holds()
    {
        if (Session.WindowClosed) return false;
        var now = Environment.TickCount64;
        Recent.Enqueue(now);
        while (now - Recent.Peek() > 60_000) Recent.Dequeue();
        return Recent.Count <= Most;
    }
}
