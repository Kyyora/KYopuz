#nullable disable
// Lyrics+ in the app's own lyrics places.
//
// When the user opens the lyrics (side pane or full player), one WebView2 page goes where the app's own lyrics view
// sits. `KYopuz.exe lyrics` (kyopuz/helper/src/lyrics.rs) writes that page and runs Lyrics+ in it. Anything that goes
// wrong puts the app's own view back and leaves a line in `host.log`; nothing here may ever take the app down with it.
//
// The app's own types are reached by name only, so that a change in them costs the lyrics and not the build.

using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;

namespace Kopuz.KY.Lyrics
{
    /// <summary>Called once, as the app starts. Without a helper to run there is nothing to do.</summary>
    internal static class KyHost
    {
        public static void Begin()
        {
            if (Settings.Read() is { } settings) new Thread(() => Host.WaitForWindow(settings)) { IsBackground = true, Name = "KYopuz" }.Start();
        }
    }

    /// <summary>What the helper passes in: where it is, its home, and the folder to write to. Without the last one Lyrics+ stays out.</summary>
    internal sealed record Settings(string Program, string Home, string Data)
    {
        public static Settings Read()
        {
            string Take(string name)
            {
                var value = Environment.GetEnvironmentVariable(name);
                Environment.SetEnvironmentVariable(name, null);
                return value;
            }
            var settings = new Settings(Take("KYOPUZ_PROGRAM"), Take("KYOPUZ_HOME"), Take("KYOPUZ_DATA"));
            // The Updates page asks the same program.
            AppContext.SetData("KYOPUZ_PROGRAM", settings.Program);
            AppContext.SetData("KYOPUZ_HOME", settings.Home);
            // For the window another look opens.
            AppContext.SetData("KYOPUZ_DATA", settings.Data);
            return settings.Program is { Length: > 0 } && settings.Home is { Length: > 0 } && settings.Data is { Length: > 0 } ? settings : null;
        }
    }

    /// <summary>Members of the app's internal types, by name.</summary>
    internal static class Reach
    {
        private const BindingFlags Any = BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly;

        private static IEnumerable<Type> Chain(object of)
        {
            for (var type = of as Type ?? of.GetType(); type is not null; type = type.BaseType) yield return type;
        }

        private static object Me(object of) => of is Type ? null : of;

        public static object Get(object of, string name)
        {
            foreach (var type in Chain(of))
            {
                if (type.GetProperty(name, Any) is { } property) return property.GetValue(Me(of));
                if (type.GetField(name, Any) is { } field) return field.GetValue(Me(of));
            }
            throw new MissingMemberException($"{(of as Type ?? of.GetType()).FullName}.{name}");
        }

        public static T Get<T>(object of, string name) where T : class =>
            Get(of, name) as T ?? throw new InvalidCastException($"{name} is not a {typeof(T).Name}");

        /// <summary>Calls a method if the app has it; false when it does not.</summary>
        public static bool Call(object of, string name, params object[] arguments)
        {
            foreach (var type in Chain(of))
            {
                var method = type.GetMethods(Any).FirstOrDefault(m => m.Name == name && m.GetParameters().Length == arguments.Length);
                if (method is null) continue;
                method.Invoke(Me(of), arguments);
                return true;
            }
            return false;
        }

        public static void Listen(Type of, string name, Action run) =>
            of.GetEvent(name, Any)?.GetAddMethod(true)?.Invoke(null, [run]);
    }

    /// <summary>One of the app's lyrics views and the empty box that takes its place.</summary>
    internal sealed class Place
    {
        private readonly FrameworkElement _native;
        private readonly UIElement[] _around;
        private readonly Panel _parent;
        private Button _way;

        public Place(string name, FrameworkElement native, Action changed, params UIElement[] around)
        {
            (Name, _native, _around) = (name, native, around);
            _parent = native.Parent as Panel ?? throw new InvalidOperationException($"the {name} lyrics view has no panel around it");
            Holder = new Grid { Margin = native.Margin, Visibility = native.Visibility };
            Grid.SetRow(Holder, Grid.GetRow(native));
            Grid.SetRowSpan(Holder, Grid.GetRowSpan(native));
            Grid.SetColumn(Holder, Grid.GetColumn(native));
            Grid.SetColumnSpan(Holder, Grid.GetColumnSpan(native));
            // The app keeps setting its own view's visibility, on screen or not: follow it.
            native.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) =>
            {
                Holder.Visibility = _native.Visibility;
                if (_way is not null) _way.Visibility = _native.Visibility;
                changed();
            });
            foreach (var element in around)
                element.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => changed());
        }

        public string Name { get; }
        public Grid Holder { get; }
        public bool Open => _native.Visibility == Visibility.Visible && _around.All(element => element.Visibility == Visibility.Visible);

        /// <summary>Puts our box (<paramref name="ours"/>) or the app's own view in the lyrics place.</summary>
        public void Swap(bool ours)
        {
            FrameworkElement from = ours ? _native : Holder, to = ours ? Holder : _native;
            var at = _parent.Children.IndexOf(from);
            if (at < 0) return;
            _parent.Children.RemoveAt(at);
            _parent.Children.Insert(at, to);
        }

        /// <summary>
        /// A button over the app's own lyrics: the way back to Lyrics+. Null takes it away. It stands above the place of the
        /// app's "Resume sync", which comes up in the same corner, and is solid because lines run under it. No pointer
        /// handlers here: taken away under the mouse, it still hears the mouse leave.
        /// </summary>
        public void Offer(Action back)
        {
            if (back is null)
            {
                if (_way is not null) _parent.Children.Remove(_way);
                _way = null;
                return;
            }
            if (_way is not null) return;
            _way = new Button
            {
                Content = "Back to Lyrics+", Style = Application.Current.Resources["AccentButtonStyle"] as Style, Visibility = _native.Visibility,
                HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(0, 0, 16, 60),
            };
            ToolTipService.SetToolTip(_way, "Show Lyrics+ here again");
            _way.Click += (_, _) => back();
            Grid.SetRow(_way, Grid.GetRow(Holder));
            Grid.SetRowSpan(_way, Grid.GetRowSpan(Holder));
            Grid.SetColumn(_way, Grid.GetColumn(Holder));
            Grid.SetColumnSpan(_way, Grid.GetColumnSpan(Holder));
            _parent.Children.Add(_way);
        }
    }

    /// <summary>The running `KYopuz.exe lyrics`: it writes the page, attaches to it and says when Lyrics+ is up.</summary>
    internal sealed class Helper
    {
        private readonly Process _process;
        private readonly TaskCompletionSource<string> _page = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource<string> _ready = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task<string> Page => _page.Task;
        public Task<string> Ready => _ready.Task;

        public Helper(Settings settings, string pipe, Action gone)
        {
            var start = new ProcessStartInfo(settings.Program)
            {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = settings.Data,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
            };
            foreach (var argument in new[]
            {
                "--home", settings.Home, "lyrics", "--pid", Environment.ProcessId.ToString(CultureInfo.InvariantCulture),
                "--data", settings.Data, "--socket", pipe,
            }) start.ArgumentList.Add(argument);
            _process = new Process { StartInfo = start, EnableRaisingEvents = true };
            _process.OutputDataReceived += (_, args) => OnLine(args.Data);
            _process.ErrorDataReceived += (_, args) => { if (args.Data is { } line) Log.Write("helper: " + line); };
            _process.Exited += (_, _) =>
            {
                End("the helper ended");
                gone();
            };
            _process.Start();
            _process.BeginOutputReadLine();
            _process.BeginErrorReadLine();
        }

        private void OnLine(string line)
        {
            if (line is null) return;
            Log.Write("helper: " + line);
            if (line.StartsWith("page ", StringComparison.Ordinal)) _page.TrySetResult(line[5..]);
            else if (line == "ready") _ready.TrySetResult(line);
            else if (line.StartsWith("fail ", StringComparison.Ordinal)) End(line[5..]);
        }

        private void End(string why)
        {
            var error = new InvalidOperationException(why);
            if (_page.TrySetException(error)) _ = _page.Task.Exception;
            if (_ready.TrySetException(error)) _ = _ready.Task.Exception;
        }

        /// <summary>Its input closing is what tells the helper to stop.</summary>
        public void Stop()
        {
            try { _process.StandardInput.Close(); }
            catch (Exception error) when (error is IOException or InvalidOperationException) { }
        }
    }

    internal sealed class Host
    {
        // WebView2's own defaults plus a DevTools port on this PC only, which is how the helper reaches the page
        // (the same line as `BROWSER_ARGS` in lyricswin.rs).
        private const string BrowserArguments =
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port=0 --remote-debugging-address=127.0.0.1";

        /// <summary>How long our empty box may stand in the lyrics place before the app's own view comes back.</summary>
        private static readonly TimeSpan Patience = TimeSpan.FromSeconds(8);
        private const int Tries = 3;
        /// <summary>Lyrics closed for this long give their memory back (about 250 MB); the next opening starts them again.</summary>
        private static readonly TimeSpan Keep = TimeSpan.FromMinutes(5);

        private enum State { Idle, Starting, Ready, Failed }

        private readonly Settings _settings;
        private readonly Window _window;
        private readonly Type _session;
        private readonly Type _shortcuts;
        private readonly object _daemon;
        private readonly Grid _root;
        private readonly UIElement _fullHost;
        private readonly Place _side;
        private readonly DispatcherQueueTimer _late;
        private readonly DispatcherQueueTimer _rest;
        private readonly DispatcherQueueTimer _sleep;
        private readonly DispatcherQueueTimer _again;
        private readonly DispatcherQueueTimer _seen;
        private readonly IntPtr _handle;
        private Thickness? _noticeAt;
        private bool _behind, _gone;
        private Place _full;
        private FrameworkElement _fullView;
        private Grid _overlay;
        private WebView2 _web;
        private Helper _helper;
        private readonly Stopwatch _up = new();
        /// <summary>This file is there while the user wants the app's own lyrics (`panelMode` in Lyrics+'s settings).</summary>
        private readonly string _choice;
        private bool _own;
        private State _state;
        private int _run;
        private int _tries;
        private bool _wasOpen;
        private bool _dropped;
        private bool _wide;
        private bool _aside;
        /// <summary>A look at what covers the page is on its way: the layout passes of one frame share it.</summary>
        private bool _asideQueued;
        private bool _placing;
        private string _shown = "";

        // ---- finding the window ----------------------------------------------

        public static void WaitForWindow(Settings settings)
        {
            try
            {
                Log.Open(settings.Data);
                // A native build of the app has this file compiled in (winui-app/native.ps1).
                var app = typeof(Host).Assembly is { } own && own.GetName().Name == "Kopuz" ? own : null;
                for (var tries = 0; tries < 1200; tries++)
                {
                    Thread.Sleep(100);
                    app ??= AppDomain.CurrentDomain.GetAssemblies().FirstOrDefault(a => a.GetName().Name == "Kopuz");
                    if (app is null || Reach.Get(app.GetType("Kopuz.Session", true), "Window") is not Window window) continue;
                    window.DispatcherQueue.TryEnqueue(() => Begin(settings, app, window));
                    return;
                }
                Log.Write("no window");
            }
            catch (Exception error) { Log.Write("start: " + error); }
        }

        private static void Begin(Settings settings, Assembly app, Window window)
        {
            try
            {
                if (window.Content is not Grid root) throw new InvalidOperationException("the window has no grid");
                if (root.IsLoaded) new Host(settings, app, window, root).Update();
                else
                {
                    RoutedEventHandler loaded = null;
                    loaded = (_, _) =>
                    {
                        root.Loaded -= loaded;
                        Guard("attach", () => new Host(settings, app, window, root).Update());
                    };
                    root.Loaded += loaded;
                }
                // The app is up: the helper counts starts that never got here.
                try { File.Delete(Path.Combine(settings.Data, "starting")); }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            }
            catch (Exception error) { Log.Write("attach: " + error); }
        }

        private Host(Settings settings, Assembly app, Window window, Grid root)
        {
            (_settings, _window, _root) = (settings, window, root);
            _choice = Path.Combine(settings.Data, "own-lyrics");
            _own = File.Exists(_choice);
            _session = app.GetType("Kopuz.Session", true);
            _shortcuts = app.GetType("Kopuz.Shortcuts");
            _daemon = Reach.Get(_session, "Daemon");
            _fullHost = Reach.Get<UIElement>(window, "NowPlayingHost");
            var pane = Reach.Get<FrameworkElement>(window, "Side");
            _side = new Place("side", Reach.Get<FrameworkElement>(pane, "Lyrics"), Update, Reach.Get<UIElement>(window, "PaneHost"));
            _fullHost.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) => Update());
            _late = Timer(Patience, () => { if (_state == State.Starting) Native("the page is slow"); });
            _rest = Timer(TimeSpan.FromSeconds(20), () => Memory(low: true));
            _sleep = Timer(Keep, () =>
            {
                if (_state != State.Ready || (_wasOpen && !_gone)) return;
                Stop("closed for a while");
                (_state, _tries) = (State.Idle, 0);
            });
            _again = Timer(TimeSpan.FromMilliseconds(200), StepAside);
            _handle = WinRT.Interop.WindowNative.GetWindowHandle(window);
            _seen = Timer(TimeSpan.FromMilliseconds(400), Seen);
            root.LayoutUpdated += (_, _) =>
            {
                if (_asideQueued) return;
                _asideQueued = true;
                window.DispatcherQueue.TryEnqueue(() => { _asideQueued = false; Guard("cover", StepAside); });
            };
            root.SizeChanged += (_, _) => window.DispatcherQueue.TryEnqueue(() => Guard("room", Room));
            Reach.Listen(_session, "ConfigChanged", () => window.DispatcherQueue.TryEnqueue(() => Guard("theme", Paint)));
            root.ActualThemeChanged += (_, _) => window.DispatcherQueue.TryEnqueue(() => Guard("theme", Paint));
            global::Kopuz.Theme.Changed += () => window.DispatcherQueue.TryEnqueue(() => Guard("theme", Paint));
            if (_daemon is INotifyPropertyChanged daemon)
                daemon.PropertyChanged += (_, args) =>
                {
                    if (args.PropertyName == "Connected") window.DispatcherQueue.TryEnqueue(() => Guard("connection", OnConnected));
                };
            Log.Write($"attached to {Path.GetDirectoryName(Environment.ProcessPath)}");
        }

        private DispatcherQueueTimer Timer(TimeSpan after, Action run)
        {
            var timer = _window.DispatcherQueue.CreateTimer();
            timer.Interval = after;
            timer.IsRepeating = false;
            timer.Tick += (_, _) => Guard("timer", run);
            return timer;
        }

        private static void Guard(string what, Action run)
        {
            try { run(); }
            catch (Exception error) { Log.Write($"{what}: {error}"); }
        }

        // ---- the lyrics places -----------------------------------------------

        private bool Connected => Reach.Get(_daemon, "Connected") is true;

        /// <summary>The place on screen: the full player covers the side pane.</summary>
        private Place Showing()
        {
            if (_full is null && _fullHost.Visibility == Visibility.Visible && _fullHost is Panel { Children.Count: > 0 } host)
            {
                _fullView = (FrameworkElement)host.Children[0];
                _full = new Place("full", Reach.Get<FrameworkElement>(_fullView, "Lyrics"), Update, _fullHost, Reach.Get<UIElement>(_fullView, "SideHost"));
            }
            return _full is { Open: true } ? _full : _fullHost.Visibility != Visibility.Visible && _side.Open ? _side : null;
        }

        /// <summary>Brings the page to the lyrics place on screen; called on every change that could move it.</summary>
        private void Update()
        {
            if (_placing) return;
            _placing = true;
            try
            {
                var place = Showing();
                var (opened, closed) = (place is not null && !_wasOpen, place is null && _wasOpen);
                _wasOpen = place is not null;
                if (place is null)
                {
                    if (_state == State.Ready && closed) Rest();
                    return;
                }
                if (_own)
                {
                    // Later: the button must not go away inside its own click.
                    place.Offer(() => _window.DispatcherQueue.TryEnqueue(() => Guard("choice", () => Choose(own: false))));
                    return;
                }
                if (_state == State.Failed && opened && _tries < Tries) _state = State.Idle;
                if (_state == State.Failed || (_state != State.Ready && !Connected)) return;
                if (_state == State.Idle && !_gone) _ = StartAsync(place);
                if (_state == State.Ready)
                {
                    _rest.Stop();
                    _sleep.Stop();
                    Memory(low: false);
                    place.Swap(ours: true);
                    if (!_wide) Move(place.Holder);
                    Paint();
                    _seen.Start();
                }
            }
            catch (Exception error)
            {
                Log.Write("place: " + error);
                Fail();
            }
            finally { _placing = false; }
        }

        private void Move(Panel to)
        {
            if (_web is null || ReferenceEquals(_web.Parent, to)) return;
            (_web.Parent as Panel)?.Children.Remove(_web);
            to.Children.Add(_web);
        }

        private void Native(string why)
        {
            Log.Write("the app's own lyrics: " + why);
            _side.Swap(ours: false);
            _full?.Swap(ours: false);
        }

        /// <summary>The app's own lyrics, or Lyrics+ again. The app's own need no page and no helper, so both end (about 250 MB).</summary>
        private void Choose(bool own)
        {
            if (_own == own) return;
            _own = own;
            if (own) File.WriteAllText(_choice, "");
            else File.Delete(_choice);
            if (own) Stop("chosen in the settings");
            else Log.Write("Lyrics+ again: chosen in the lyrics");
            (_state, _tries) = (State.Idle, 0);
            if (!own)
            {
                _side.Offer(null);
                _full?.Offer(null);
            }
            Update();
        }

        // ---- the page --------------------------------------------------------

        private async Task StartAsync(Place place)
        {
            var run = ++_run;
            _state = State.Starting;
            _tries++;
            var clock = Stopwatch.StartNew();
            try
            {
                place.Swap(ours: true);
                _late.Start();
                // The helper gets the page ready while the browser starts: they take about as long as each other.
                var folder = Path.Combine(_settings.Data, "webview");
                Guard("port", () => ForgetPort(folder));
                var name = Reach.Get(_daemon.GetType(), "PipeName") as string ?? throw new InvalidOperationException("no pipe name");
                _helper = new Helper(_settings, @"\\.\pipe\" + name, () => _window.DispatcherQueue.TryEnqueue(() => Guard("helper", () => OnGone(run))));
                var page = _helper.Page;
                _web = new WebView2
                {
                    DefaultBackgroundColor = Colors.Transparent, Opacity = 0, IsHitTestVisible = false,
                    OpacityTransition = new ScalarTransition { Duration = TimeSpan.FromMilliseconds(180) },
                };
                SeeThrough(_web);
                place.Holder.Children.Add(_web);
                // This variable would win over the folder below, where the helper looks for the port.
                Environment.SetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER", null);
                var options = new CoreWebView2EnvironmentOptions { AdditionalBrowserArguments = BrowserArguments };
                var environment = await CoreWebView2Environment.CreateWithOptionsAsync("", folder, options);
                Guard("above", Above.Arm);
                await _web.EnsureCoreWebView2Async(environment);
                if (run != _run) return;
                Log.Write("above the app: " + Above.Worked);
                Prepare(_web.CoreWebView2, run);
                Log.Write($"WebView2 {environment.BrowserVersionString} after {clock.ElapsedMilliseconds} ms");
                var html = await File.ReadAllTextAsync(await page.WaitAsync(TimeSpan.FromSeconds(15)));
                if (run != _run) return;
                _web.CoreWebView2.NavigateToString(html);
                await _helper.Ready.WaitAsync(TimeSpan.FromSeconds(30));
                if (run != _run) return;
                _late.Stop();
                _state = State.Ready;
                _up.Restart();
                _dropped = false;
                _shown = "";
                Log.Write($"Lyrics+ is up after {clock.ElapsedMilliseconds} ms");
                Update();
                _web.IsHitTestVisible = true;
                _web.Opacity = 1;
                _aside = false;
                // Not above the app after all: then the page paints the app's plain colour, or it would stand on black.
                if (!Above.Worked) _ = _web.CoreWebView2.ExecuteScriptAsync("document.documentElement.classList.add('ky-solid')");
                StepAside();
                if (!_wasOpen) Rest();
            }
            catch (Exception error) when (run == _run)
            {
                Log.Write("lyrics: " + error);
                Fail();
            }
            catch (Exception) { }
        }

        /// <summary>
        /// The browser writes its port into a file when it starts, and one that still runs does not write it again. It holds
        /// its lock file open for as long as it lives, so without one the port is an old browser's, and nobody answers there.
        /// </summary>
        private static void ForgetPort(string folder)
        {
            var browser = Path.Combine(folder, "EBWebView");
            if (!Directory.Exists(browser) || File.Exists(Path.Combine(browser, "lockfile"))) return;
            File.Delete(Path.Combine(browser, "DevToolsActivePort"));
            File.Delete(Path.Combine(folder, "DevToolsActivePort"));
        }

        /// <summary>
        /// The control fills its box with the theme's window colour behind the page, whatever DefaultBackgroundColor says.
        /// It asks the nearest resources for that colour, so its own answer "none".
        /// </summary>
        private static void SeeThrough(FrameworkElement web)
        {
            foreach (var theme in new[] { "Light", "Dark", "HighContrast" })
                web.Resources.ThemeDictionaries[theme] = new ResourceDictionary
                {
                    ["SolidBackgroundFillColorBase"] = Colors.Transparent,
                    ["SolidBackgroundFillColorBaseBrush"] = new Microsoft.UI.Xaml.Media.SolidColorBrush(Colors.Transparent),
                    ["ApplicationPageBackgroundThemeBrush"] = new Microsoft.UI.Xaml.Media.SolidColorBrush(Colors.Transparent),
                };
        }

        private void Prepare(CoreWebView2 core, int run)
        {
            var settings = core.Settings;
            settings.AreBrowserAcceleratorKeysEnabled = false;
            settings.AreDefaultContextMenusEnabled = false;
            settings.AreDevToolsEnabled = false;
            settings.IsStatusBarEnabled = false;
            settings.IsZoomControlEnabled = false;
            settings.IsPinchZoomEnabled = false;
            settings.IsSwipeNavigationEnabled = false;
            core.WebMessageReceived += (_, args) => Guard("message", () => OnMessage(args.TryGetWebMessageAsString()));
            core.NewWindowRequested += (_, args) => args.Handled = true;
            // The page is the only document this view may ever hold.
            var first = true;
            core.NavigationStarting += (_, args) => { args.Cancel = !first; first = false; };
            core.ProcessFailed += (_, args) => Guard("page", () =>
            {
                Log.Write($"page process: {args.ProcessFailedKind} {args.Reason}");
                if (run == _run && args.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited
                    or CoreWebView2ProcessFailedKind.RenderProcessExited) OnGone(run);
            });
        }

        /// <summary>The helper or the page died: start again, or give the place back after a few tries.</summary>
        private void OnGone(int run)
        {
            if (run != _run || _state is not (State.Ready or State.Starting)) return;
            // One that ran for a while was fine: only quick deaths count as tries.
            if (_state == State.Ready && _up.Elapsed > TimeSpan.FromMinutes(1)) _tries = 0;
            Fail();
            if (_tries >= Tries) return;
            _state = State.Idle;
            Update();
        }

        /// <summary>A new background service has a new address for the helper to be let in by: start over.</summary>
        private void OnConnected()
        {
            if (!Connected)
            {
                _dropped = _state is State.Ready or State.Starting;
                return;
            }
            if (_dropped)
            {
                Fail();
                (_dropped, _tries, _state) = (false, 0, State.Idle);
            }
            Update();
        }

        private void Fail() => Stop("Lyrics+ stopped");

        private void Stop(string why)
        {
            _run++;
            _state = State.Failed;
            _late.Stop();
            _rest.Stop();
            _sleep.Stop();
            _behind = false;
            Wide(false);
            var (web, helper) = (_web, _helper);
            (_web, _helper) = (null, null);
            helper?.Stop();
            // Emptied while they are still in the window: a box out of it no longer knows its page.
            Guard("empty", () =>
            {
                _side.Holder.Children.Clear();
                _full?.Holder.Children.Clear();
            });
            Guard("back", () => Native(why));
            if (web is not null) Guard("close", web.Close);
        }

        private void Rest()
        {
            _rest.Start();
            _sleep.Start();
        }

        private void Memory(bool low)
        {
            if (_web?.CoreWebView2 is { } core)
                core.MemoryUsageTargetLevel = low ? CoreWebView2MemoryUsageTargetLevel.Low : CoreWebView2MemoryUsageTargetLevel.Normal;
        }

        // ---- above the app -----------------------------------------------------

        /// <summary>
        /// The page lies above everything the app draws, so also above its dialogs and its command list: it fades out while one
        /// of them covers it. Menus and tooltips are windows of their own and need nothing.
        /// </summary>
        private void StepAside()
        {
            Notices();
            if (_state != State.Ready || _web is null || !Above.Worked) return;
            var covered = _wasOpen && Covered(_web);
            if (covered) _again.Start();
            if (covered == _aside) return;
            _aside = covered;
            _web.Opacity = covered ? 0 : 1;
        }

        private bool Covered(FrameworkElement web)
        {
            if (_root.XamlRoot is null || !web.IsLoaded || web.ActualWidth < 1 || web.ActualHeight < 1) return false;
            // A little less than the page: at some interface sizes the player bar's edge and the page's meet within a rounding error.
            var page = web.TransformToVisual(null).TransformBounds(new Windows.Foundation.Rect(2, 2, Math.Max(1, web.ActualWidth - 4), Math.Max(1, web.ActualHeight - 4)));
            // An open menu's "click anywhere to close it" layer is in every answer, whatever was asked about: it covers nothing.
            bool Over(UIElement above) => VisualTreeHelper.FindElementsInHostCoordinates(page, above).Any(hit =>
            {
                DependencyObject at = hit;
                while (at is not null && !at.Equals(above)) at = VisualTreeHelper.GetParent(at);
                return at is not null;
            });
            foreach (var popup in VisualTreeHelper.GetOpenPopupsForXamlRoot(_root.XamlRoot))
                if (popup.IsConstrainedToRootBounds && popup.Child is { } child && Over(child)) return true;
            DependencyObject ours = web;
            while (VisualTreeHelper.GetParent(ours) is { } parent && !parent.Equals(_root)) ours = parent;
            var at = _root.Children.IndexOf((UIElement)ours);
            var height = Canvas.GetZIndex((UIElement)ours);
            for (var i = 0; i < _root.Children.Count; i++)
            {
                var other = _root.Children[i];
                var z = Canvas.GetZIndex(other);
                if (i != at && other.Visibility == Visibility.Visible && (z > height || (z == height && i > at)) && Over(other)) return true;
            }
            return false;
        }

        /// <summary>The app's notices come up in the corner where the lyrics are. They move to the left of them, if there is room, so the lyrics can stay.</summary>
        private void Notices()
        {
            foreach (var notice in _root.Children.OfType<InfoBar>())
            {
                if (notice.HorizontalAlignment != HorizontalAlignment.Right || (!notice.IsOpen && _noticeAt is null)) continue;
                var usual = _noticeAt ??= notice.Margin;
                var right = usual.Right;
                if (_state == State.Ready && _wasOpen && !_wide && _web is { IsLoaded: true, ActualWidth: > 1 } web && _root.FlowDirection == FlowDirection.LeftToRight)
                {
                    var left = web.TransformToVisual(_root).TransformPoint(default).X;
                    if (left > Math.Max(notice.ActualWidth, 320) + 2 * usual.Right) right += _root.ActualWidth - left;
                }
                if (Math.Abs(notice.Margin.Right - right) > 1) notice.Margin = new Thickness(usual.Left, usual.Top, right, usual.Bottom);
            }
        }

        // ---- when nobody can see it --------------------------------------------

        /// <summary>
        /// Drawing lyrics nobody sees is wasted. Behind other windows they are drawn a few times a second (a thumbnail or a
        /// recording still shows them move); with the window minimised or in the tray the page draws nothing by itself, and
        /// after a while it gives its memory back like a closed one.
        /// </summary>
        private void Seen()
        {
            var open = _wasOpen && _state is State.Ready or State.Idle;
            var gone = open && !Sight.Shown(_handle);
            if (gone != _gone)
            {
                _gone = gone;
                if (gone) Rest();
                else Update();
            }
            if (_state == State.Ready && !gone && _web is { IsLoaded: true, CoreWebView2: { } core } web && _root.XamlRoot is { } root)
            {
                var at = web.TransformToVisual(null).TransformBounds(new Windows.Foundation.Rect(0, 0, web.ActualWidth, web.ActualHeight));
                var scale = root.RasterizationScale;
                var behind = Sight.Covered(_handle, (int)(at.X * scale), (int)(at.Y * scale), (int)(at.Width * scale), (int)(at.Height * scale));
                if (behind != _behind)
                {
                    _behind = behind;
                    _ = core.ExecuteScriptAsync(behind ? "ky.behind(true)" : "ky.behind(false)");
                }
            }
            // Already covered: a look a second is enough to see it come back, and spares walking every window 2.5 times a second.
            _seen.Interval = TimeSpan.FromMilliseconds(_behind ? 1000 : 400);
            if (open) _seen.Start();
        }

        /// <summary>While the page covers the app, its lyrics stay where the lyrics place is.</summary>
        private void Room()
        {
            if (!_wide || _web?.CoreWebView2 is not { } core || Showing() is not { } place || place.Holder.ActualWidth < 1) return;
            var at = place.Holder.TransformToVisual(_root).TransformPoint(default);
            _ = core.ExecuteScriptAsync(string.Create(CultureInfo.InvariantCulture,
                $"ky.room({at.X:0.##},{at.Y:0.##},{place.Holder.ActualWidth:0.##},{place.Holder.ActualHeight:0.##})"));
        }

        /// <summary>Lyrics+'s settings window needs more room than a lyrics pane: while it is open the page covers the app.</summary>
        private void Wide(bool on)
        {
            if (_wide == on || _web is null) return;
            _wide = on;
            if (on)
            {
                _overlay = new Grid();
                Grid.SetRowSpan(_overlay, Math.Max(1, _root.RowDefinitions.Count));
                Grid.SetColumnSpan(_overlay, Math.Max(1, _root.ColumnDefinitions.Count));
                Canvas.SetZIndex(_overlay, 100);
                _root.Children.Add(_overlay);
                Move(_overlay);
                Room();
                _web.Focus(FocusState.Programmatic);
                return;
            }
            _overlay.Children.Remove(_web);
            _root.Children.Remove(_overlay);
            _overlay = null;
            if (_state == State.Ready && (_full is { Open: true } ? _full : _side) is { } place) Move(place.Holder);
        }

        // ---- colours ---------------------------------------------------------

        /// <summary>Gives the page the app's colours; only when they or the place changed.</summary>
        private void Paint()
        {
            if (_state != State.Ready || _web?.CoreWebView2 is not { } core) return;
            var full = _fullHost.Visibility == Visibility.Visible;
            var (dark, bg, raised, surface, text, muted) = _root.ActualTheme == ElementTheme.Light
                ? (false, "#f3f3f3", "#ffffff", "#8a8a8a", "#1a1a1a", "#5d5d5d")
                : (true, "#202020", "#2b2b2b", "#7a7a7a", "#ffffff", "#c5c5c5");
            var color = new Windows.UI.ViewManagement.UISettings().GetColorValue(Windows.UI.ViewManagement.UIColorType.Accent);
            var accent = $"#{color.R:x2}{color.G:x2}{color.B:x2}";
            if (Reach.Get(_window, "Look").ToString() == "Kopuz")
            {
                var palette = Reach.Get(_window, "CurrentPalette");
                string Of(string name) => (string)Reach.Get(palette, name);
                (dark, bg, raised, surface, text, muted) = (Reach.Get(palette, "Dark") is true, Of("Bg"), Of("Raised"), Of("Surface"), Of("Text"), Of("TextMuted"));
                accent = Of("Accent");
            }
            // The full player is always light on dark, whatever the theme.
            if (full) (dark, bg, raised, surface, text, muted) = (true, "#101010", "#262626", "#7a7a7a", "#ffffff", "#c5c5c5");
            var script = $"ky.inside({Quote(full ? "full" : "side")},{(dark ? "true" : "false")},[{string.Join(",", new[] { bg, raised, surface, text, muted, accent }.Select(Quote))}])";
            if (script == _shown) return;
            _shown = script;
            _ = core.ExecuteScriptAsync(script);
        }

        /// <summary>A colour or a word for the page's script: anything else is left out.</summary>
        private static string Quote(string value) =>
            "\"" + string.Concat((value ?? "").Where(c => char.IsAsciiLetterOrDigit(c) || c == '#')) + "\"";

        // ---- what the page passes on -------------------------------------------

        private void OnMessage(string message)
        {
            var words = message.Split(' ');
            switch (words[0])
            {
                case "wide": Wide(words[1] == "1"); break;
                case "zoom": Reach.Call(_window, "StepInterfaceSize", words[1] == "-1" ? -1 : 1); break;
                // Later: the page must not be closed from inside its own message.
                case "native": _window.DispatcherQueue.TryEnqueue(() => Guard("choice", () => Choose(own: true))); break;
                case "key": OnKey(int.Parse(words[1], CultureInfo.InvariantCulture), int.Parse(words[2], CultureInfo.InvariantCulture)); break;
            }
        }

        /// <summary>The app's shortcuts keep working while the page has the keyboard. <paramref name="modifiers"/>: 1 Ctrl, 2 Alt, 4 Shift.</summary>
        private void OnKey(int key, int modifiers)
        {
            if (modifiers == 0 && _fullHost.Visibility == Visibility.Visible)
            {
                if (key == 0x1B)
                {
                    Reach.Call(_window, "ShowNowPlaying", false);
                    return;
                }
                if (key == 0x7A && Reach.Call(_fullView, "OnToggleFullscreen", null, null)) return;
            }
            if (_shortcuts is null || Reach.Get(_shortcuts, "All") is not IEnumerable all) return;
            bool Is(object chord) => chord is not null &&
                Convert.ToInt32(Reach.Get(chord, "Key")) == key && Convert.ToInt32(Reach.Get(chord, "Modifiers")) == modifiers;
            foreach (var shortcut in all)
            {
                // Space is not in the app's list: it plays and pauses wherever nothing else wants it.
                if (key == 0x20 && modifiers == 0 && Reach.Get(shortcut, "Id") is "toggle")
                {
                    Reach.Get<Action>(shortcut, "Run")();
                    return;
                }
                var main = Reach.Get(shortcut, "Key");
                var also = shortcut.GetType().GetProperty("Also")?.GetValue(shortcut) as IEnumerable;
                if (!Is(main) && !(also is not null && Equals(main, Reach.Get(shortcut, "Default")) && also.Cast<object>().Any(Is))) continue;
                Reach.Get<Action>(shortcut, "Run")();
                return;
            }
        }
    }

    /// <summary>
    /// The web control shows its page through a hole in the app's own drawing, so a see-through page shows the bare window
    /// (black) and never the app. The link that carries the page can also lie above the app, where it blends; the control
    /// keeps that link to itself, so it is caught at the one moment it is made. The slot is put back right after.
    /// </summary>
    internal static unsafe class Above
    {
        private const string Link = "Microsoft.UI.Content.ContentExternalOutputLink";
        private static readonly Guid Statics = new("b758f401-833e-587d-b0cd-a3934eba3721"); // IContentExternalOutputLinkStatics: 6 Create, 7 IsSupported
        private static readonly Guid Output = new("3dac8ec8-011f-5ad2-8db7-b73c4452f755"); // IContentExternalOutputLink: 11 get_ and 12 put_IsAboveContent
        private static WinRT.IObjectReference _factory;
        private static IntPtr* _slot;
        private static IntPtr _create;

        /// <summary>The next page to be shown lies above the app. Whether that worked out.</summary>
        public static bool Worked { get; private set; }

        public static void Arm()
        {
            Worked = false;
            if (_slot is not null) return;
            _factory ??= WinRT.ActivationFactory.Get(Link, Statics);
            _slot = *(IntPtr**)_factory.ThisPtr + 6;
            _create = *_slot;
            Put((IntPtr)(delegate* unmanaged<IntPtr, IntPtr, IntPtr*, int>)&Create);
        }

        public static void Disarm()
        {
            if (_slot is null) return;
            Put(_create);
            _slot = null;
        }

        private static void Put(IntPtr function)
        {
            if (!VirtualProtect((IntPtr)_slot, (nuint)sizeof(IntPtr), 0x04, out var before)) throw new Win32Exception();
            *_slot = function;
            VirtualProtect((IntPtr)_slot, (nuint)sizeof(IntPtr), before, out _);
        }

        [UnmanagedCallersOnly]
        private static int Create(IntPtr self, IntPtr compositor, IntPtr* made)
        {
            var result = ((delegate* unmanaged<IntPtr, IntPtr, IntPtr*, int>)_create)(self, compositor, made);
            try
            {
                Disarm();
                if (result < 0 || Marshal.QueryInterface(*made, in Output, out var link) < 0) return result;
                Worked = ((delegate* unmanaged<IntPtr, byte, int>)(*(IntPtr**)link)[12])(link, 1) >= 0;
                Marshal.Release(link);
            }
            catch (Exception error) { Log.Write("above: " + error); }
            return result;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool VirtualProtect(IntPtr at, nuint size, uint protect, out uint before);
    }

    /// <summary>Whether a window, or a part of it, can be seen on the screen.</summary>
    internal static unsafe class Sight
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct Box { public int Left, Top, Right, Bottom; }

        public static bool Shown(IntPtr window) => IsWindowVisible(window) && !IsIconic(window);

        /// <summary>
        /// Whether other programs' windows cover this part of the window completely. When in doubt it is not covered: see-through,
        /// oddly shaped and helper windows do not count, and neither does anything while the window itself is in use.
        /// </summary>
        public static bool Covered(IntPtr window, int x, int y, int width, int height)
        {
            if (width < 1 || height < 1 || GetForegroundWindow() == window) return false;
            var corner = new Point { X = x, Y = y };
            if (!ClientToScreen(window, &corner)) return false;
            var left = CreateRectRgn(corner.X, corner.Y, corner.X + width, corner.Y + height);
            var one = CreateRectRgn(0, 0, 0, 0);
            try
            {
                var other = window;
                for (var i = 0; i < 500 && (other = GetWindow(other, 3 /* the next one above */)) != IntPtr.Zero; i++)
                {
                    if (!Solid(other)) continue;
                    Box box;
                    if (DwmGetWindowAttribute(other, 9 /* its frame without the shadow */, &box, sizeof(Box)) != 0) continue;
                    SetRectRgn(one, box.Left, box.Top, box.Right, box.Bottom);
                    if (CombineRgn(left, left, one, 4 /* what is left */) == 1 /* nothing */) return true;
                }
                return false;
            }
            finally
            {
                DeleteObject(left);
                DeleteObject(one);
            }
        }

        private static bool Solid(IntPtr window)
        {
            if (!IsWindowVisible(window) || IsIconic(window)) return false;
            var style = (long)GetWindowLongPtrW(window, -20);
            if ((style & (0x20 | 0x80)) != 0) return false; // clicks go through it, or a tool window
            if ((style & 0x80000) != 0)
            {
                uint key, flags;
                byte alpha;
                if (!GetLayeredWindowAttributes(window, &key, &alpha, &flags) || flags != 2 || alpha != 255) return false;
            }
            int cloaked;
            if (DwmGetWindowAttribute(window, 14, &cloaked, sizeof(int)) == 0 && cloaked != 0) return false;
            Box shape;
            return GetWindowRgnBox(window, &shape) is 0 or 2; // no shape of its own, or a plain rectangle
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Point { public int X, Y; }

        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint which);
        [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, Point* at);
        [DllImport("user32.dll")] private static extern IntPtr GetWindowLongPtrW(IntPtr window, int which);
        [DllImport("user32.dll")] private static extern bool GetLayeredWindowAttributes(IntPtr window, uint* key, byte* alpha, uint* flags);
        [DllImport("user32.dll")] private static extern int GetWindowRgnBox(IntPtr window, Box* box);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int which, void* value, int size);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
        [DllImport("gdi32.dll")] private static extern bool SetRectRgn(IntPtr region, int left, int top, int right, int bottom);
        [DllImport("gdi32.dll")] private static extern int CombineRgn(IntPtr into, IntPtr a, IntPtr b, int how);
        [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr made);
    }

    internal static class Log
    {
        private static readonly object Gate = new();
        private static string _path;

        public static void Open(string folder)
        {
            Directory.CreateDirectory(folder);
            _path = Path.Combine(folder, "host.log");
            if (File.Exists(_path) && new FileInfo(_path).Length > 512 * 1024) File.Move(_path, _path + ".old", true);
            Write("---- start, pid " + Environment.ProcessId);
        }

        public static void Write(string line)
        {
            if (_path is null) return;
            try { lock (Gate) File.AppendAllText(_path, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {line}{Environment.NewLine}"); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }
}
