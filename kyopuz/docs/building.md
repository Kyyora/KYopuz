# Building KYopuz yourself

GitHub builds every change, so nobody has to. If you want to, on Windows 10 or 11, x64:

- [.NET SDK 10](https://dotnet.microsoft.com/download), [Rust](https://rustup.rs), [7-Zip](https://www.7-zip.org),
  [GitHub CLI](https://cli.github.com) (signed in) and PowerShell 7
- For the machine-code build also Visual Studio's *Desktop development with C++*

```powershell
cd kyopuz/helper; cargo build --release; cd ../..
pwsh kyopuz/build/build.ps1 -Helper kyopuz/helper/target/release/KYopuz.exe -Work D:\work -Out D:\out -Quick
```

`-Quick` builds once and tests three looks. `installtest.ps1` installs, updates, goes back and removes the finished pack. The test (`selftest.ps1`) starts the app with a library of its own in a temporary
folder; it never touches your music or settings.

To try a pack like an update, in folders of its own:

```powershell
$env:KYOPUZ_ROOT = 'D:\try'; $env:KYOPUZ_HOME = 'D:\try-home'
D:\out\KYopuz-Setup.exe update --zip D:\out\KYopuz-….zip --sums D:\out\SHA256SUMS.txt
```

## Where things are

| | |
|---|---|
| `apps/winui/KY/` | everything we add to the app: looks, player, updates page, Lyrics+'s place, the self-test |
| `kyopuz/helper/` | `KYopuz.exe`: starts the app, installs and takes back versions, runs Lyrics+ |
| `kyopuz/lyrics-plus/` | Lyrics+ |
| `kyopuz/build/` | building, testing, following Kopuz, publishing |
| everything else | Kopuz, untouched but for single-line hooks in `apps/winui` |
