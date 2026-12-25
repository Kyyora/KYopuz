# How KYopuz stays up to date

Every version is a pair: **our number** and **the Kopuz it is made from**, written down in [`version.json`](../version.json).

| You see | Tag |
|---|---|
| KYopuz 1.0 on Kopuz 1.3 (24 Dec) | `v1.0.0` |
| the same KYopuz on a newer Kopuz | `v1.0.0-kopuz.20261230` |
| a new KYopuz | `v1.1.0` |
| a test version | `v1.1.0-beta.1` |

## In the app

Settings › Updates has two updaters. *Kopuz* looks for the same KYopuz on a newer Kopuz; *KYopuz* looks for a newer KYopuz on
the same Kopuz. When only a version with both exists, it says that the other one comes along. Each can ask first, update by
itself, or not look at all. The version before is kept, with a copy of the library, and comes back by itself if the new one
does not open.

## The automatic job on GitHub ([`follow-kopuz.yml`](../../.github/workflows/follow-kopuz.yml))

Every three hours it looks for a new Kopuz and tries, in this order:

1. **All of it.** Merge the new Kopuz, settle small clashes ([`settle.ps1`](../build/settle.ps1): both sides' changes are
   kept, or it is left alone), build it, and let the app open every page, menu and dialog in every look, with the
   lyrics. Only when nothing goes wrong is it put on `main` and published.
2. **The music engine alone.** When Kopuz changed something our app builds on, the app stays as it is and gets the new
   engine (`kopuzd`), if the same test passes with it.
3. **Nothing.** When that does not work either, nothing is published. Everyone keeps the version they have.

In the last two cases it opens an issue *"Kopuz … does not fit yet"* with the clash, the log and a ready text for a coding
helper. The app shows that a newer Kopuz waits. The issue closes itself once it fits.

## Why it seldom clashes

- Kopuz's own lines stay as they are. We add single lines that call something in `apps/winui/KY/`; we never delete or move a
  block, for whatever Kopuz changes in a block that is gone here is a clash nobody can settle but a person. What has to
  look different is changed on the finished page ([`KySettings.cs`](../../apps/winui/KY/KySettings.cs)).
- Measured on 25 December 2026 with 1,286 single edits from Kopuz's own history of the Windows app: 1,245 merged as they
  are, 21 were settled by `settle.ps1`, 20 are left for a person, mostly where Kopuz took away the code we hang on to.

## When a new Kopuz does not fit

For a person or a coding helper, in a checkout of `main`:

1. `git switch -c kopuz-<date>` and `pwsh kyopuz/build/merge.ps1 -Tag <tag>`. If it merges, the build or the test failed: the
   issue says where. If it clashes, run `git merge <tag>` and settle the files it names.
2. **Kopuz's side wins.** Take its version of the clashing file, then put our hook back where it belongs now. Our hooks are
   single lines that call something in `apps/winui/KY/`: `git diff <old tag> main -- <file>` shows what they were. If Kopuz
   renamed or moved what a file in `KY/` works on, change it there.
3. Throw Kopuz's changes under `.github/` away; that folder is ours. Set `kopuz` in `kyopuz/version.json` to the new version.
4. Open a pull request. **Check** builds it and runs the test; merge it when it is green, with a merge commit, never squashed
   or rebased: the next merge needs to know which Kopuz is in already.
5. Start **Follow Kopuz** or **Release** by hand if no version comes out by itself.

## Publishing a new KYopuz

Raise `ours` in `kyopuz/version.json` and `version` in `kyopuz/helper/Cargo.toml` (and `Cargo.lock`), write its part in
[`CHANGELOG.md`](../CHANGELOG.md), and merge that. **Release** does the rest. The number follows what people notice: something
new is 1.1, only repairs are 1.0.1.
