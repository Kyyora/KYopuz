using System.IO.Pipes;
using System.Runtime.InteropServices;
using Microsoft.UI.Xaml;
using Microsoft.Win32.SafeHandles;

namespace Kopuz.KY;

/// <summary>
/// A paused song leaves its last moment in Windows' sound buffer, at the volume it had then, and Windows plays it before
/// anything new. After turning the volume down that is a short loud burst. While the volume is lower than it was at the
/// pause, the service is muted in Windows' mixer; it is let through again just after the next song has begun.
/// The cause is Kopuz's own; once its service empties the buffer itself, this can go.
/// </summary>
internal static class KyHush
{
    // Longer than what a sound card keeps, shorter than anybody waits.
    private const int Rest = 120;
    private static readonly object Gate = new();
    private static float _before = -1;
    private static bool _hushed, _asked, _playing;
    private static uint _service;

    private static string Mark => Path.Combine(App.SettingsPath, "ky-hush");

    public static void Begin(Window window)
    {
        var daemon = Session.Daemon;
        daemon.StateChanged += Look;
        daemon.PropertyChanged += (_, args) =>
        {
            if (args.PropertyName == nameof(Daemon.Connected)) _service = 0;
        };
        window.Closed += (_, _) =>
        {
            daemon.StateChanged -= Look;
            // The window that takes over finds the mark and goes on from there.
            if (_asked && !KyHand.Leaving) Set(false);
        };
        // The app went away in the middle of it: Windows remembers the mute.
        _asked = File.Exists(Mark);
    }

    private static void Look()
    {
        if (Session.Daemon.State is not { } state) return;
        var level = state.Muted ? 0 : state.Volume;
        var started = Session.Daemon.Playing && !_playing;
        _playing = Session.Daemon.Playing;
        if (_playing)
        {
            _before = level;
            if (_asked && (started || !_hushed)) _ = Lift();
            return;
        }
        if (_before < 0) return;
        var want = level < _before - .005f;
        if (want == _asked) return;
        _asked = want;
        _ = Task.Run(() => Set(want));
    }

    private static async Task Lift()
    {
        await Task.Delay(Rest);
        if (!_playing) return;
        _asked = false;
        await Task.Run(() => Set(false));
    }

    private static void Set(bool on)
    {
        lock (Gate)
        {
            // Asked for and taken back before it was this one's turn.
            if (on != _asked && on) return;
            try
            {
                var done = Mute(on);
                if (on && done)
                {
                    _hushed = true;
                    Directory.CreateDirectory(App.SettingsPath);
                    File.WriteAllText(Mark, "");
                }
                else if (!on)
                {
                    _hushed = false;
                    File.Delete(Mark);
                }
            }
            catch (Exception error) { WindowLog.Write($"ky hush: {error.GetType().Name} {error.Message}"); }
        }
    }

    // ---- Windows' mixer ----

    [DllImport("ole32.dll")] private static extern unsafe int CoCreateInstance(Guid* type, IntPtr outer, uint context, Guid* face, IntPtr* made);
    [DllImport("ole32.dll")] private static extern int CoInitializeEx(IntPtr reserved, uint kind);
    [DllImport("ole32.dll")] private static extern void CoUninitialize();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint process);

    private static readonly Guid Enumerator = new("BCDE0395-E52F-467C-8E3D-C4579291692E"), EnumeratorFace = new("A95664D2-9614-4F35-A746-DE8DB63617E6"),
        Manager = new("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), Control = new("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), Volume = new("87CE5498-68D6-44E5-9215-6DA47EF883D8");

    private static unsafe void* Slot(IntPtr of, int at) => (*(void***)of)[at];

    private static uint Service()
    {
        if (_service != 0) return _service;
        using var pipe = new NamedPipeClientStream(".", Daemon.PipeName, PipeDirection.InOut, PipeOptions.None);
        pipe.Connect(500);
        return GetNamedPipeServerProcessId(pipe.SafePipeHandle, out var process) ? _service = process : 0;
    }

    /// <summary>Mutes the service's sound on every device, or lets it through; false when there was nothing of it.</summary>
    private static unsafe bool Mute(bool on)
    {
        var service = Service();
        if (service == 0) return false;
        var ours = CoInitializeEx(IntPtr.Zero, 0) >= 0;
        IntPtr devices = 0, list = 0;
        var done = false;
        try
        {
            var (type, face) = (Enumerator, EnumeratorFace);
            if (CoCreateInstance(&type, 0, 1, &face, &devices) < 0) return false;
            if (((delegate* unmanaged[Stdcall]<IntPtr, int, uint, IntPtr*, int>)Slot(devices, 3))(devices, 0, 1, &list) < 0) return false;
            uint count = 0;
            ((delegate* unmanaged[Stdcall]<IntPtr, uint*, int>)Slot(list, 3))(list, &count);
            for (uint at = 0; at < count; at++)
            {
                IntPtr device = 0;
                if (((delegate* unmanaged[Stdcall]<IntPtr, uint, IntPtr*, int>)Slot(list, 4))(list, at, &device) < 0) continue;
                try { done |= Mute(device, service, on); }
                finally { Marshal.Release(device); }
            }
            return done;
        }
        finally
        {
            if (list != 0) Marshal.Release(list);
            if (devices != 0) Marshal.Release(devices);
            if (ours) CoUninitialize();
        }
    }

    private static unsafe bool Mute(IntPtr device, uint service, bool on)
    {
        IntPtr manager = 0, sessions = 0;
        var done = false;
        var face = Manager;
        if (((delegate* unmanaged[Stdcall]<IntPtr, Guid*, uint, IntPtr, IntPtr*, int>)Slot(device, 3))(device, &face, 1, 0, &manager) < 0) return false;
        try
        {
            if (((delegate* unmanaged[Stdcall]<IntPtr, IntPtr*, int>)Slot(manager, 5))(manager, &sessions) < 0) return false;
            var count = 0;
            ((delegate* unmanaged[Stdcall]<IntPtr, int*, int>)Slot(sessions, 3))(sessions, &count);
            for (var at = 0; at < count; at++)
            {
                IntPtr session = 0;
                if (((delegate* unmanaged[Stdcall]<IntPtr, int, IntPtr*, int>)Slot(sessions, 4))(sessions, at, &session) < 0) continue;
                try
                {
                    if (Marshal.QueryInterface(session, in Control, out var control) < 0) continue;
                    uint process = 0;
                    ((delegate* unmanaged[Stdcall]<IntPtr, uint*, int>)Slot(control, 14))(control, &process);
                    Marshal.Release(control);
                    if (process != service || Marshal.QueryInterface(session, in Volume, out var volume) < 0) continue;
                    done |= ((delegate* unmanaged[Stdcall]<IntPtr, int, Guid*, int>)Slot(volume, 5))(volume, on ? 1 : 0, null) >= 0;
                    Marshal.Release(volume);
                }
                finally { Marshal.Release(session); }
            }
            return done;
        }
        finally
        {
            if (sessions != 0) Marshal.Release(sessions);
            Marshal.Release(manager);
        }
    }
}
