using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Markup;
using Microsoft.UI.Xaml.Media;
using Color = Windows.UI.Color;

namespace Kopuz.KY;

/// <summary>
/// KYopuz's Kopuz look, laid over the app's own as the GPUI app draws it: its icons, sizes and colours go into the
/// app's resources here, and <see cref="Graft"/> moves the pieces of each control. Nothing in a file of the app's own
/// changes for it but the one line that calls in, and the Windows look never sees any of it.
/// </summary>
internal static class KyLook
{
    /// <summary>Settled when the app starts: controls are built once for one look, so another one comes with a window of its own.</summary>
    public static bool On { get; } = Theme.Current == Look.Kopuz;

    private static string? _asked;

    /// <summary>Keeps another look and has it take over; true when the app itself has nothing left to change.</summary>
    public static bool Later(Look look) => Later(Looks.Of(look));

    public static bool Later(LookOf look)
    {
        Looks.Keep(look);
        if (_asked is not null) Session.Window.KyCloseNotice(_asked);
        _asked = null;
        if (ReferenceEquals(look, Looks.Now)) return true;
        // Setup would start over in the new window; it takes over when that is done.
        if (!Session.Window.IsFirstRunOpen) Settle();
        return true;
    }

    /// <summary>Lets the chosen look take over, when it is not the one that shows.</summary>
    internal static void Settle()
    {
        if (!ReferenceEquals(Looks.Next, Looks.Now) && !KyHand.Over()) Ask();
    }

    /// <summary>The look could not take over by itself: it shows when the app starts again.</summary>
    internal static void Ask()
    {
        _asked = $"Kopuz has its {Looks.Next.Name} look when it opens again.";
        Session.Notify(_asked, InfoBarSeverity.Informational, "Restart now", () =>
        {
            if (!KyUpdates.Restart()) Session.Window.QuitForUpdate();
        }, persistent: true);
    }

    private static FontFamily? _icons;

    /// <summary>The look's drawings, and Segoe's for a code that has none.</summary>
    internal static FontFamily Icons => _icons ??= new FontFamily(Looks.Now.Icons);

    /// <summary>Before any control exists, so that what they look up is already ours.</summary>
    public static void Install()
    {
        if (!On) return;
        try
        {
            Resources(Application.Current.Resources);
        }
        catch (Exception error)
        {
            // A resource the app renamed costs its own change, never the start.
            WindowLog.Write($"ky look: {error}");
            KySelfTest.Fail($"look: {error.Message}");
        }
    }

    private static void Resources(ResourceDictionary app)
    {
        var look = Looks.Now;
        app["SymbolThemeFontFamily"] = Icons;
        if (look.Font is { } font) Letters(app, font);
        // The app's own icon elements name no font and take no notice of that key; this style reaches them.
        var icon = new Style(typeof(FontIcon));
        icon.Setters.Add(new Setter(FontIcon.FontFamilyProperty, Icons));
        app[typeof(FontIcon)] = icon;
        app["ControlCornerRadius"] = new CornerRadius(look.Tonal ? 20 : 8);
        app["OverlayCornerRadius"] = new CornerRadius(look.Tonal ? 16 : 8);
        if (look.Tonal) app["KyWordsOuter"] = app["KyWordsInner"] = new CornerRadius(20);
        if (look.Tonal) Implicit(app, typeof(HyperlinkButton), ("CornerRadius", "4"));
        if (look.Thick && app.TryGetValue("ThickSlider", out var thick)) app["ThinSlider"] = thick;
        app["PagePadding"] = new Thickness(32, 0, 32, 0);
        app["CoverRadius"] = new CornerRadius(12);
        app["SmallCoverRadius"] = new CornerRadius(6);
        app["TextControlBorderThemeThicknessFocused"] = new Thickness(1);

        if (app.TryGetValue(look.Words ? "KyWords" : "KySwitch", out var toggle)) app[typeof(ToggleSwitch)] = toggle;
        Restyle(app, "PageTitle", ("FontSize", $"{look.Title}"), ("LineHeight", $"{look.Title + 10}"), ("FontWeight", look.TitleWeight.Weight == 400 ? "Normal" : "SemiBold"));
        Restyle(app, "SectionTitle", ("FontSize", "24"), ("LineHeight", "32"), ("FontWeight", "SemiBold"));
        Restyle(app, "Card", ("CornerRadius", "12"));
        Restyle(app, "TrackListItem", ("Margin", "28,0,28,0"), ("Padding", "12,0,12,0"), ("CornerRadius", "8"), ("MinHeight", $"{look.Row}"));
        Restyle(app, "PaneListItem", ("Margin", "8,0,8,0"), ("Padding", "8,0,8,0"), ("MinHeight", "60"), ("CornerRadius", "8"));
        Restyle(app, "TileItem", ("Margin", "0,0,24,24"), ("CornerRadius", "12"));
        Restyle(app, "TileRowItem", ("Margin", "0,0,0,4"), ("Padding", "12,0,12,0"), ("CornerRadius", "8"));
        // Menus as tight as the GPUI app's: 28 to an item, the words close to their icon.
        app["MenuFlyoutItemPlaceholderThemeThickness"] = new Thickness(20, 0, 0, 0);
        app["MenuFlyoutItemDoublePlaceholderThemeThickness"] = new Thickness(40, 0, 0, 0);
        foreach (var item in new[] { typeof(MenuFlyoutItem), typeof(ToggleMenuFlyoutItem), typeof(RadioMenuFlyoutItem), typeof(MenuFlyoutSubItem) }) Implicit(app, item, ("Margin", "-3,-2,-3,-2"));
        Implicit(app, typeof(MenuFlyoutSeparator), ("Padding", "-4,3,-4,4"));
        Implicit(app, typeof(MenuFlyoutPresenter), ("Padding", "0,3,0,3"), ("CornerRadius", $"{look.Menu}"));
        // Quiet round icon buttons, the GPUI app's plain ones.
        Restyle(app, "SubtleButton", ("Foreground", "{ThemeResource TextFillColorSecondaryBrush}"), ("CornerRadius", "18"));
        Restyle(app, "SubtleToggle", ("Foreground", "{ThemeResource TextFillColorSecondaryBrush}"), ("CornerRadius", "18"));
    }

    /// <summary>The look's own letters, in every control and in each style of words, which name the system's by themselves.</summary>
    private static void Letters(ResourceDictionary app, string font)
    {
        app["ContentControlThemeFontFamily"] = new FontFamily(font);
        foreach (var words in new[] { "Base", "Caption", "Body", "BodyStrong", "Subtitle", "Title", "TitleLarge", "Display" }) Restyle(app, $"{words}TextBlockStyle", ("FontFamily", font));
        foreach (var words in new[] { "PageTitle", "SectionTitle", "Secondary" }) Restyle(app, words, ("FontFamily", font));
        Implicit(app, typeof(TextBlock), ("FontFamily", font));
        // These name the system's font in their own styles.
        foreach (var control in new[] { typeof(MenuFlyoutItem), typeof(ToggleMenuFlyoutItem), typeof(RadioMenuFlyoutItem), typeof(MenuFlyoutSubItem), typeof(ToolTip), typeof(ComboBoxItem), typeof(ContentDialog), typeof(InfoBar), typeof(CheckBox), typeof(RadioButton) })
            Implicit(app, control, ("FontFamily", font));
    }

    /// <summary>A few setters over what every control of a type wears.</summary>
    private static void Implicit(ResourceDictionary app, Type type, params (string Property, string Value)[] setters)
    {
        var lines = string.Concat(setters.Select(setter => $"<Setter Property=\"{setter.Property}\" Value=\"{setter.Value}\" />"));
        var style = (Style)XamlReader.Load($"<Style xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" TargetType=\"{type.Name}\">{lines}</Style>");
        if (app.TryGetValue(type, out var found) && found is Style under) style.BasedOn = under;
        app[type] = style;
    }

    /// <summary>The app's own style with a few setters on top; a style that is gone is left alone.</summary>
    private static void Restyle(ResourceDictionary app, string key, params (string Property, string Value)[] setters)
    {
        if (!app.TryGetValue(key, out var found) || found is not Style old)
        {
            KySelfTest.Fail($"look, the app has no style {key}");
            return;
        }
        var lines = string.Concat(setters.Select(setter => $"<Setter Property=\"{setter.Property}\" Value=\"{setter.Value}\" />"));
        // Read as XAML, so that a brush named here follows the palette.
        var style = (Style)XamlReader.Load(
            $"<Style xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" TargetType=\"{old.TargetType.Name}\">{lines}</Style>");
        style.BasedOn = old;
        app[key] = style;
    }

    /// <summary>The default palette's colours for what stays dark under a light one; null when the palette is dark already.</summary>
    public static ResourceDictionary? Night()
    {
        if (!On || Session.Window.CurrentPalette.Dark) return null;
        var colors = new ResourceDictionary();
        typeof(Theme).GetMethod("Kopuz", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Static)?.Invoke(null, [colors, Palette.Default]);
        Paint(colors, Palette.Default);
        var night = new ResourceDictionary();
        night.ThemeDictionaries["Dark"] = colors;
        return night;
    }

    /// <summary>The GPUI app's own mapping of the thirteen palette tokens (its <c>theme/src/lib.rs</c>), over the app's.</summary>
    public static void Paint(ResourceDictionary themed, Palette palette)
    {
        if (!On) return;
        var bg = Palette.Parse(palette.Bg);
        var raised = Palette.Parse(palette.Raised);
        var text = Palette.Parse(palette.Text);
        var accent = Palette.Parse(palette.Accent);
        var soft = Palette.Parse(palette.AccentSoft);
        var alt = Palette.Parse(palette.AccentAlt);
        Color? tone = null;
        if (Looks.Now.Tonal)
        {
            // Material's roles worked out of the same few colours: a lighter accent, and every surface with a breath of it.
            static Color Mix(Color under, Color top, double share) => Color.FromArgb(255, (byte)Math.Round(under.R + (top.R - under.R) * share), (byte)Math.Round(under.G + (top.G - under.G) * share), (byte)Math.Round(under.B + (top.B - under.B) * share));
            (accent, soft, alt) = (Mix(text, accent, .65), Mix(text, soft, .65), Mix(text, alt, .65));
            tone = Mix(raised, accent, .24);
            bg = Mix(raised, accent, .04);
            raised = Mix(bg, text, .10);
        }
        // The words have to be readable on the brightest spot a cover may have behind them as well (KyGround.cs).
        var hard = KyGround.Hardest(bg, palette.Dark);
        Color Reads(string token) => Clear(Palette.Parse(token));
        Color Clear(Color color) => Theme.ReadableOn(Theme.ReadableOn(Theme.ReadableOn(color, bg), raised), hard);
        var muted = Reads(palette.TextMuted);
        var dim = Reads(palette.Surface);
        Color Ink(double share) => Color.FromArgb((byte)Math.Round(255 * share), text.R, text.G, text.B);
        Color Ground(double share) => Color.FromArgb((byte)Math.Round(255 * share), bg.R, bg.G, bg.B);
        static Color Over(Color under, Color top)
        {
            double a = under.A / 255.0, b = top.A / 255.0, both = b + a * (1 - b);
            byte Mix(byte low, byte high) => (byte)Math.Round((high * b + low * a * (1 - b)) / both);
            return Color.FromArgb((byte)Math.Round(both * 255), Mix(under.R, top.R), Mix(under.G, top.G), Mix(under.B, top.B));
        }
        void Set(Color color, params string[] keys)
        {
            foreach (var key in keys) themed[key] = new SolidColorBrush(color);
        }
        // Half-clear ink as thin as wanted, or as thick as it takes to be read there.
        Color Words(double share, double ratio)
        {
            while (share < 1 && Theme.Contrast(Over(hard, Ink(share)), hard) < ratio) share += .02;
            return Ink(Math.Min(1, share));
        }

        // The window's own layers: side columns and both bars let 60 % of the cover through.
        Set(bg, "KyTitleRow", "KyGround");
        Set(Ground(.40), "KyPanel");
        Set(Ground(.40), "KyBar");
        // The settings' sections and the strip over them, a shade darker, and every other row of a section a touch lighter.
        Set(Ground(.54), "KyCard");
        Set(Ground(.49), "KyStrip");
        Set(Over(Ground(.54), Ink(.025)), "KyCardOdd");
        Set(Words(.65, 5.4), "KyCaption");
        Set(muted, "KySwitchOff");
        Set(raised, "KyRaised");
        Set(tone ?? Over(raised, Color.FromArgb(41, accent.R, accent.G, accent.B)), "KyTone");
        Set(Over(Ground(.62), Ink(.04)), "KyContainer");
        Set(Ink(.05), "KyFill", "KyHairline");
        Set(Ink(.10), "KyLit", "KyEdge");
        Set(Words(.50, 4.6), "KyFaint");
        Set(Ink(.90), "KyStrong");
        Set(Color.FromArgb(31, accent.R, accent.G, accent.B), "KyPlaying");

        Set(Color.FromArgb(41, accent.R, accent.G, accent.B), "KyChosen");
        Set(Ground(.55), "SmokeFillColorDefaultBrush");
        Set(muted, "TextFillColorSecondaryBrush");
        Set(dim, "TextFillColorTertiaryBrush");
        Set(Words(.50, 4.6), "TextControlPlaceholderForeground", "TextControlPlaceholderForegroundPointerOver", "TextControlPlaceholderForegroundFocused");
        Set(Ink(.05), "CardBackgroundFillColorDefaultBrush", "LayerFillColorAltBrush", "ControlFillColorDefaultBrush", "TextControlBackground",
            "DividerStrokeColorDefaultBrush", "ButtonBackground", "ComboBoxBackground", "ToggleButtonBackground", "DropDownButtonBackground");
        Set(Ink(.08), "TextControlBackgroundPointerOver", "TextControlBackgroundFocused", "ControlFillColorInputActiveBrush");
        Set(Ink(.10), "CardBackgroundFillColorSecondaryBrush", "CardStrokeColorDefaultBrush", "SurfaceStrokeColorDefaultBrush", "ControlStrokeColorDefaultBrush",
            "ControlStrokeColorSecondaryBrush", "ControlFillColorSecondaryBrush", "SubtleFillColorSecondaryBrush", "SubtleButtonBackgroundPointerOver",
            "ButtonBackgroundPointerOver", "ComboBoxBackgroundPointerOver", "ToggleButtonBackgroundPointerOver", "ComboBoxBorderBrush", "TextControlBorderBrush",
            "TextControlBorderBrushPointerOver", "MenuFlyoutPresenterBorderBrush", "FlyoutBorderThemeBrush", "ToolTipBorderBrush", "ButtonBorderBrush", "ButtonBorderBrushPointerOver",
            "MenuFlyoutItemBackgroundPointerOver", "MenuFlyoutSubItemBackgroundPointerOver", "MenuFlyoutSubItemBackgroundSubMenuOpened", "ToggleMenuFlyoutItemBackgroundPointerOver");
        Set(Ink(.20), "ControlFillColorTertiaryBrush", "SubtleFillColorTertiaryBrush", "ButtonBackgroundPressed", "ToggleButtonBackgroundPressed", "ComboBoxBackgroundPressed",
            "MenuFlyoutItemBackgroundPressed", "SliderTrackFill", "SliderTrackFillPointerOver", "SliderTrackFillPressed", "ThinSliderTrack");
        Set(Ink(.05), "ListViewItemBackgroundPointerOver", "GridViewItemBackgroundPointerOver");
        Set(Ink(.08), "ListViewItemBackgroundPressed", "GridViewItemBackgroundPressed");
        Set(Color.FromArgb(36, accent.R, accent.G, accent.B), "ListViewItemBackgroundSelected", "GridViewItemBackgroundSelected");
        Set(Color.FromArgb(48, accent.R, accent.G, accent.B), "ListViewItemBackgroundSelectedPointerOver", "ListViewItemBackgroundSelectedPressed",
            "GridViewItemBackgroundSelectedPointerOver", "GridViewItemBackgroundSelectedPressed");
        Set(Color.FromArgb(0, 0, 0, 0), "ListViewItemSelectionIndicatorBrush", "ListViewItemSelectionIndicatorPointerOverBrush", "ListViewItemSelectionIndicatorPressedBrush");
        Set(raised, "ToolTipBackground", "ToolTipBackgroundBrush", "MenuFlyoutPresenterBackground", "FlyoutPresenterBackground", "ComboBoxDropDownBackground", "ContentDialogBackground");
        Set(text, "ToolTipForeground", "ToolTipForegroundBrush", "MenuFlyoutItemForeground", "InfoBarTitleForeground", "InfoBarMessageForeground", "ContentDialogForeground",
            "AppBarButtonForeground", "AppBarButtonForegroundPointerOver", "AppBarButtonForegroundPressed");
        foreach (var item in new[] { "ListViewItem", "GridViewItem", "ComboBoxItem" })
            Set(text, $"{item}Foreground", $"{item}ForegroundPointerOver", $"{item}ForegroundPressed", $"{item}ForegroundSelected",
                $"{item}ForegroundSelectedPointerOver", $"{item}ForegroundSelectedPressed", $"{item}ForegroundSelectedUnfocused");

        Set(muted, "ComboBoxDropDownGlyphForeground", "ComboBoxDropDownGlyphForegroundFocused", "ComboBoxDropDownGlyphForegroundFocusedPressed",
            "DropDownButtonForegroundSecondary", "DropDownButtonForegroundSecondaryPointerOver", "DropDownButtonForegroundSecondaryPressed");
        Set(text, "ComboBoxForeground", "ComboBoxForegroundFocused", "ComboBoxForegroundFocusedPressed", "ComboBoxForegroundPointerOver", "ComboBoxForegroundPressed");
        Set(Clear(accent), "AccentTextFillColorPrimaryBrush", "AccentTextFillColorTertiaryBrush", "TextControlBorderBrushFocused", "ToggleButtonForegroundChecked",
            "ToggleButtonForegroundCheckedPointerOver", "ToggleButtonForegroundCheckedPressed", "HyperlinkButtonForeground");
        Set(soft, "AccentFillColorSecondaryBrush", "AccentButtonBackgroundPointerOver", "AccentTextFillColorSecondaryBrush", "HyperlinkButtonForegroundPointerOver");
        Set(alt, "AccentFillColorTertiaryBrush", "AccentButtonBackgroundPressed", "HyperlinkButtonForegroundPressed");
        Set(Color.FromArgb(0, 0, 0, 0), "ToggleButtonBackgroundChecked", "AccentButtonBorderBrush", "AccentButtonBorderBrushPointerOver", "AccentButtonBorderBrushPressed");
        Set(Ink(.10), "ToggleButtonBackgroundCheckedPointerOver", "ToggleButtonBackgroundCheckedPressed");
        if (tone is not null)
        {
            Set(Over(Ground(.66), Ink(.07)), "KyBar");
            Set(Ink(.07), "KyCard", "KyCardOdd");
            Set(Ink(.10), "KyStrip");
            Set(Ink(.18), "KyEdge");
            Set(Ink(.45), "ComboBoxBorderBrush", "KyOutline");
            Set(accent, "AccentFillColorDefaultBrush", "AccentButtonBackground", "ToggleSwitchFillOn", "ProgressBarForeground", "ProgressRingForegroundThemeBrush", "InfoBadgeBackground");
            Set(bg, "ApplicationPageBackgroundThemeBrush", "SolidBackgroundFillColorBaseBrush");
            Set(raised, "SolidBackgroundFillColorSecondaryBrush", "SolidBackgroundFillColorTertiaryBrush", "SolidBackgroundFillColorQuarternaryBrush", "AcrylicInAppFillColorDefaultBrush", "AcrylicBackgroundFillColorDefaultBrush");
        }
        else Set(Ink(.10), "KyOutline");
        // What sits on the accent is the page's own colour, wherever that reads.
        if (Theme.Contrast(bg, accent) >= 4.5)
            Set(bg, "TextOnAccentFillColorPrimaryBrush", "TextOnAccentFillColorSecondaryBrush", "AccentButtonForeground", "AccentButtonForegroundPointerOver", "AccentButtonForegroundPressed");

        // Sliders are ink rather than accent, and a switch that is off is a plain panel with an ink knob.
        Set(Ink(.90), "SliderTrackValueFill", "SliderTrackValueFillPointerOver", "SliderTrackValueFillPressed");
        Set(text, "SliderThumbBackground", "SliderThumbBackgroundPointerOver", "SliderThumbBackgroundPressed", "SliderOuterThumbBackground",
            "ToggleSwitchKnobFillOff", "ToggleSwitchKnobFillOffPointerOver", "ToggleSwitchKnobFillOffPressed",
            "ToggleSwitchKnobFillOn", "ToggleSwitchKnobFillOnPointerOver", "ToggleSwitchKnobFillOnPressed");
        Set(Color.FromArgb(0, 0, 0, 0), "SliderThumbBorderBrush", "ToggleSwitchStrokeOff", "ToggleSwitchStrokeOffPointerOver", "ToggleSwitchStrokeOffPressed");
        var off = Palette.Parse(palette.Surface);
        Set(Color.FromArgb(110, off.R, off.G, off.B), "ToggleSwitchFillOff", "ToggleSwitchFillOffPressed", "ScrollBarThumbFill", "ScrollBarPanningThumbBackground");
        Set(Color.FromArgb(150, off.R, off.G, off.B), "ToggleSwitchFillOffPointerOver", "ScrollBarThumbFillPointerOver", "ScrollBarThumbFillPressed");
        Set(soft, "ToggleSwitchFillOnPointerOver");
        Set(alt, "ToggleSwitchFillOnPressed");
    }
}
