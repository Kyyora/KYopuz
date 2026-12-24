<div align="center">

<img src="../kyopuz/docs/pictures/icon.png" width="112" alt="">

# KYopuz

**The [Kopuz](https://github.com/Kopuz-org/kopuz) music player for Windows, with your choice of looks and lyrics that sing along.**

### [⬇ Download for Windows](https://github.com/Kyyora/KYopuz/releases/latest/download/KYopuz-Setup.exe)

Windows 10 and 11, 64-bit · no administrator rights · [all versions](https://github.com/Kyyora/KYopuz/releases) · [what's new](../kyopuz/CHANGELOG.md)

<br>

<img src="../kyopuz/docs/pictures/kopuz.png" width="820" alt="KYopuz in the Kopuz look, showing albums">

</div>

## What you get

- **One app, several looks.** The modern Kopuz look, a plain Windows one, and the looks of the old Kopuz Legacy. Change it in
  *Settings › Appearance*.
- **Lyrics+.** Lines, words and letters light up as they are sung, from several lyrics services or your own files, with
  translation and pronunciation if you want them.
- **Everything Kopuz can do.** Your own files, Jellyfin and other servers, playlists, radio: KYopuz is Kopuz, with more on top.
- **Made to fit.** Make the whole app larger or smaller with <kbd>Ctrl</kbd> <kbd>+</kbd> and <kbd>Ctrl</kbd> <kbd>−</kbd>, and pull the side panels as wide as you like.

## The looks

<table>
<tr>
<td width="50%"><img src="../kyopuz/docs/pictures/windows.png" alt="The Windows look"><br><b>Windows</b>: Windows 11 as you know it</td>
<td width="50%"><img src="../kyopuz/docs/pictures/legacy.png" alt="The Legacy look"><br><b>Legacy</b>: the old Kopuz, with its list at the left</td>
</tr>
<tr>
<td><img src="../kyopuz/docs/pictures/vaxry.png" alt="The Legacy Vaxry look"><br><b>Legacy Vaxry</b>: the old Kopuz made small</td>
<td><img src="../kyopuz/docs/pictures/material.png" alt="The Legacy Material 3 look"><br><b>Legacy Material 3</b>: round shapes and a floating player</td>
</tr>
</table>

And **Kopuz**, the picture above: tabs along the top, like the new Kopuz app. Every look takes every colour theme.

## Installing

1. Download **KYopuz-Setup.exe** and open it.
2. Windows may say *"Windows protected your PC"*, because small projects have no paid certificate. Choose **More info**, then
   **Run anyway**.
3. That's it. KYopuz opens, and has an icon in the Start menu.

A Kopuz you already have stays as it is. To remove KYopuz: *Windows Settings › Apps*.

## Updates

*Settings › Updates* has **two updaters**: one for **Kopuz**, one for **KYopuz**. You decide for each whether it asks, does it by
itself, or stays quiet.

An automatic job on GitHub takes in every new Kopuz within hours. It builds it, opens every page in every look, and hands it to you only if all of that
works. If a new version doesn't open on your PC, the one before comes back by itself. [How that works](../kyopuz/docs/updates.md)

## Something is wrong?

[Tell us here](https://github.com/Kyyora/KYopuz/issues/new/choose), **not** the Kopuz team: they can't help with what we changed.

<details>
<summary><b>For developers</b></summary>
<br>

This is a real fork: `main` is Kopuz plus our changes, which stay in [`apps/winui/KY`](../apps/winui/KY) and [`kyopuz`](../kyopuz).
See [building](../kyopuz/docs/building.md), [how it follows Kopuz](../kyopuz/docs/updates.md) and the
[notes for coding helpers](../kyopuz/AGENTS.md).

</details>

---

<sub>KYopuz is made by fans and is not an official Kopuz app. Kopuz is © its contributors, under the [EUPL-1.2](../LICENSE), and so is
KYopuz. [Everything it is made from](../kyopuz/THIRD-PARTY.md). Kopuz's own page: [README](../README.md).</sub>
