using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Grpc.Core;
using Kopuz.V1;

namespace Kopuz.KY;

/// <summary>
/// Kopuz's service opens every song at each start to see what changed, four at a time, and a hard disk rattles for
/// minutes over a big library. While it does, and only when the songs are on a disk that turns, the threads that look
/// through them read at the lowest priority: one song after another, and after everybody else. The threads that play
/// have names of their own and are left alone.
/// </summary>
internal static class KyDisk
{
    private const int Quiet = 0, Usual = 2;
    private static Daemon? _daemon;
    private static Process? _service;
    private static int _watching;

    /// <summary>After the app has started the service.</summary>
    public static void Service(Daemon daemon, Process? service)
    {
        _service = service;
        if (_daemon is null)
        {
            _daemon = daemon;
            daemon.JobProgressed += progress =>
            {
                if (progress.Kind == JobKind.Scan) Watch();
            };
        }
        Watch();
    }

    /// <summary>One watch at a time, for as long as songs are looked through.</summary>
    private static void Watch()
    {
        if (_daemon is not { } daemon || _service is not { } service || Interlocked.Exchange(ref _watching, 1) == 1) return;
        _ = Task.Run(async () =>
        {
            var hushed = false;
            try
            {
                var folders = await FoldersAsync(daemon, service);
                if (!folders.Any(Turns)) return;
                // Threads come and go with the work, so they are gone over again as long as it lasts.
                while (!service.HasExited && await ScansAsync(daemon))
                {
                    var many = Set(service, Quiet);
                    if (!hushed) WindowLog.Write($"ky disk: {many} threads read quietly");
                    hushed = true;
                    await Task.Delay(400, Session.Lifetime);
                }
            }
            catch (Exception error) when (error is RpcException or OperationCanceledException or InvalidOperationException or System.ComponentModel.Win32Exception or ObjectDisposedException)
            {
                WindowLog.Write($"ky disk: {error.GetType().Name} {error.Message}");
            }
            finally
            {
                if (hushed)
                {
                    try { WindowLog.Write($"ky disk: {Set(service, Usual)} threads as usual"); }
                    catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { }
                }
                Interlocked.Exchange(ref _watching, 0);
            }
        });
    }

    /// <summary>The library's folders, as soon as the service answers.</summary>
    private static async Task<List<string>> FoldersAsync(Daemon daemon, Process service)
    {
        for (var wait = 0; ; wait++)
        {
            try
            {
                var view = await daemon.Api.GetConfigAsync(new GetConfigRequest(), deadline: DateTime.UtcNow.AddSeconds(5), cancellationToken: Session.Lifetime);
                return view.Config?.FolderSources.SelectMany(source => source.Directories).Distinct().ToList() ?? [];
            }
            catch (RpcException) when (wait < 100 && !service.HasExited)
            {
                await Task.Delay(100, Session.Lifetime);
            }
        }
    }

    private static async Task<bool> ScansAsync(Daemon daemon)
    {
        var jobs = await daemon.Api.GetJobsAsync(new GetJobsRequest(), deadline: DateTime.UtcNow.AddSeconds(5), cancellationToken: Session.Lifetime);
        return jobs.Jobs.Any(job => job is { Kind: JobKind.Scan, State: JobState.Running });
    }

    /// <summary>The service's working threads, by the name its runtime gives them; how many there were.</summary>
    private static int Set(Process service, int priority)
    {
        var many = 0;
        service.Refresh();
        foreach (ProcessThread thread in service.Threads)
        {
            var handle = OpenThread(0x0020 | 0x0800, false, thread.Id);   // set, and read the name
            if (handle == 0) continue;
            try
            {
                if (GetThreadDescription(handle, out var name) < 0) continue;
                var called = Marshal.PtrToStringUni(name);
                LocalFree(name);
                if (called?.StartsWith("tokio", StringComparison.Ordinal) == true && NtSetInformationThread(handle, 22, ref priority, sizeof(int)) >= 0) many++;
            }
            finally
            {
                CloseHandle(handle);
            }
        }
        return many;
    }

    /// <summary>Whether a folder is on a disk with a moving head. One that doesn't say, as many in a USB case, is taken for one.</summary>
    internal static bool Turns(string folder)
    {
        var root = new StringBuilder(260);
        var volume = new StringBuilder(64);
        if (!GetVolumePathNameW(folder, root, root.Capacity) || GetDriveTypeW(root.ToString()) is not (2 or 3)) return false;
        if (!GetVolumeNameForVolumeMountPointW(root.ToString(), volume, volume.Capacity)) return false;
        // Asked without any right to read, so it needs no administrator and wakes no sleeping disk.
        var disk = CreateFileW(volume.ToString().TrimEnd('\\'), 0, 3, 0, 3, 0, 0);
        if (disk == -1) return true;
        try
        {
            var query = new int[] { 7, 0, 0 };   // does seeking cost anything?
            var answer = new int[3];
            return !DeviceIoControl(disk, 0x002D1400, query, 12, answer, 12, out var got, 0) || got < 9 || (answer[2] & 0xFF) != 0;
        }
        finally
        {
            CloseHandle(disk);
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool GetVolumePathNameW(string path, StringBuilder root, int length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool GetVolumeNameForVolumeMountPointW(string root, StringBuilder name, int length);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern uint GetDriveTypeW(string root);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern nint CreateFileW(string name, uint access, uint share, nint security, uint how, uint flags, nint template);
    [DllImport("kernel32.dll")] private static extern bool DeviceIoControl(nint device, uint code, int[] input, int inputSize, [Out] int[] output, int outputSize, out int got, nint overlapped);
    [DllImport("kernel32.dll")] private static extern nint OpenThread(uint access, bool inherit, int id);
    [DllImport("kernel32.dll")] private static extern int GetThreadDescription(nint thread, out nint name);
    [DllImport("kernel32.dll")] private static extern nint LocalFree(nint memory);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(nint handle);
    [DllImport("ntdll.dll")] private static extern int NtSetInformationThread(nint thread, int what, ref int value, int size);
}
