using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Input;
using Windows.System;
using Windows.UI.Core;

namespace Kopuz.KY;

/// <summary>What the keys for the interface size need beyond Kopuz's own shortcuts.</summary>
internal static class KyKeys
{
    /// <summary>The other keys of a command, such as the number pad's, as long as it is on its default.</summary>
    public static void Also(UIElement host, IEnumerable<Shortcut> all, Func<Shortcut, bool>? canRun)
    {
        foreach (var shortcut in all)
        {
            if (shortcut.Also is not { } also || shortcut.Key != shortcut.Default) continue;
            foreach (var chord in also.Where(chord => Shortcuts.Using(chord) is null))
            {
                var accelerator = new KeyboardAccelerator { Key = chord.Key, Modifiers = chord.Modifiers };
                accelerator.Invoked += (_, args) =>
                {
                    if (canRun is not null && !canRun(shortcut)) return;
                    args.Handled = true;
                    shortcut.Run();
                };
                host.KeyboardAccelerators.Add(accelerator);
            }
        }
    }

    /// <summary>Text boxes turn Ctrl+- into a soft hyphen before accelerators are tried, so a command on it runs from here.</summary>
    public static void Minus(object sender, KeyRoutedEventArgs args)
    {
        var minus = new KeyChord((VirtualKey)0xBD, VirtualKeyModifiers.Control);
        if (args.Key != minus.Key || args.OriginalSource is not Microsoft.UI.Xaml.Controls.TextBox) return;
        static bool Down(VirtualKey key) => InputKeyboardSource.GetKeyStateForCurrentThread(key).HasFlag(CoreVirtualKeyStates.Down);
        if (!Down(VirtualKey.Control) || Down(VirtualKey.Shift) || Down(VirtualKey.Menu) || Shortcuts.Using(minus) is not { } shortcut) return;
        args.Handled = true;
        shortcut.Run();
    }
}
