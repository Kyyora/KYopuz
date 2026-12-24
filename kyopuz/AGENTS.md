# For coding helpers

This is a fork of Kopuz that has to go on taking in every new Kopuz by itself. That decides how to work here:

- **Our code goes in `kyopuz/` and `apps/winui/KY/`.** In Kopuz's own files only single-line calls into `KY`, as few as can be.
  Don't tidy, rename, move or reformat Kopuz's code.
- Bring Kopuz in with merge commits only (`kyopuz/docs/updates.md`). Never rebase `main`, never squash a merge of Kopuz.
- A look may not cost another look anything: with the Windows look on, nothing of ours may show.
- `apps/winui/KY/KySelfTest.cs` opens every page. What you add should be opened by it too.
- Never test on somebody's real library. `kyopuz/build/selftest.ps1` makes one of its own.
- What people see is written for people who don't program: short and plain, no jargon.
- A change people notice gets a line in `kyopuz/CHANGELOG.md`.
- Don't open issues or pull requests at Kopuz-org/kopuz from here.

Kopuz's own guide for its code is `AGENTS.md` at the top.
