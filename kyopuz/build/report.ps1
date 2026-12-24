# Say in one open issue that a Kopuz does not fit yet, or close it when one does. The app's Updates page reads its title.
#   -Tag <tag> -Why <text file>  open or renew it        -Fits  close it
param([string]$Tag = '', [string]$Why = '', [string]$Sha = '', [string]$Run = '', [switch]$Fits, [switch]$EngineOut)
$ErrorActionPreference = 'Stop'
$repo = $env:GITHUB_REPOSITORY ?? 'Kyyora/KYopuz'
$open = gh issue list -R $repo --label kopuz-clash --state open --json number --jq '.[0].number'
if ($Fits) {
    if ($open) { gh issue close $open -R $repo --comment "Kopuz $($Tag.TrimStart('v')) fits. It is out, and the app offers it." }
    exit 0
}
$name = $Tag.TrimStart('v')
$what = if (Test-Path $Why) { (Get-Content $Why -Raw).Trim() } else { $Why }
if ($what.Length -gt 40000) { $what = $what.Substring(0, 40000) + "`n…cut" }
$fence = '~~~~~~'
$body = @"
Kopuz $name changed something KYopuz builds on, so the robot could not put the two together by itself.
**Nobody has to hurry:** everyone keeps the version they have. $(if ($EngineOut) { 'The new music engine of this Kopuz is out already; only the app around it waits.' })

<details><summary>What went wrong</summary>

$fence
$what
$fence
</details>

### How to fix it
Give the text below to a coding helper (Claude Code, Codex, Copilot, …) in a checkout of this repository, or do it by hand:

$fence
In the repository $repo (branch main), Kopuz $Tag does not merge or build cleanly with our changes.
Read kyopuz/docs/updates.md, "When a new Kopuz does not fit", and follow it: merge with
``pwsh kyopuz/build/merge.ps1 -Tag $Tag``, keep what Kopuz changed, put our small hooks back where they belong now,
and don't change anything else. Open a pull request; the check has to be green.
$fence

$(if ($Run) { "Log: $Run" })
<!-- source $Sha -->
"@
$file = New-TemporaryFile; Set-Content $file $body -Encoding utf8NoBOM
gh label create kopuz-clash -R $repo --color D97706 --description 'A new Kopuz that does not fit yet' 2>$null
if ($open) { gh issue edit $open -R $repo --title "Kopuz $name does not fit yet" --body-file $file }
else { gh issue create -R $repo --title "Kopuz $name does not fit yet" --body-file $file --label kopuz-clash }
exit $LASTEXITCODE
