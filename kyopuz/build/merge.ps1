# Bring a newer Kopuz into this branch, by an ordinary merge commit that is not pushed anywhere.
#   pwsh kyopuz/build/merge.ps1 -Tag v1.3.0-nightly.20261230
# Where both changed the same lines it settles what is only a clash of place (settle.ps1). Of anything else it lets go,
# puts everything back, and leaves the clash in -Clash for a person or a helper to read. Two places never clash: Kopuz's own robots and front page for GitHub, which this repository replaces.
param([Parameter(Mandatory)][string]$Tag, [string]$Clash = 'clash.txt')
$ErrorActionPreference = 'Stop'
Set-Location "$PSScriptRoot\..\.."
if (git status --porcelain) { throw 'there are changes that are not committed' }
if ($Tag -notmatch '^v\d+\.\d+\.\d+(-nightly\.\d{8}(\.\d+)?)?$') { throw "$Tag is not a version of Kopuz" }
git fetch -q https://github.com/Kopuz-org/kopuz "refs/tags/${Tag}:refs/tags/$Tag"
if ($LASTEXITCODE) { throw "$Tag could not be fetched" }
git -c merge.conflictStyle=diff3 merge --no-commit --no-ff $Tag
# .github is ours alone.
git rm -rfq --cached --ignore-unmatch .github
Remove-Item .github -Recurse -Force -ErrorAction Ignore
git checkout HEAD -- .github
$left = @(git diff --name-only --diff-filter=U)
. "$PSScriptRoot\settle.ps1"
$settled = @(foreach ($file in $left | Where-Object { $_ -match '\.(cs|xaml|csproj|rs|toml)$' }) {
    # The three sides as files; one that a side deleted or added has fewer and stays a clash.
    $sides = ((git checkout-index --stage=all --temp -- $file) -split "`t")[0] -split ' '
    try {
        if ($sides.Count -ne 3 -or $sides -contains '.') { continue }
        if (Merge-Small $sides[1] $sides[0] $sides[2]) { Copy-Item $sides[1] $file -Force; git add -- $file; $file }
    } finally { $sides | Where-Object { $_ -ne '.' } | Remove-Item -Force -ErrorAction Ignore }
})
$left = @($left | Where-Object { $_ -notin $settled })
if ($left) {
    $text = foreach ($file in $left) { "### $file"; git diff -- $file; '' }
    git merge --abort
    @("Files where Kopuz $Tag and KYopuz changed the same lines: $($left -join ', ')", '') + $text | Set-Content $Clash -Encoding utf8NoBOM
    Write-Host "clash in: $($left -join ', ')"
    exit 1
}
$file = 'kyopuz/version.json'
$version = Get-Content $file -Raw | ConvertFrom-Json
$version.kopuz = $Tag.TrimStart('v')
($version | ConvertTo-Json) + "`n" | Set-Content $file -NoNewline -Encoding utf8NoBOM
git add $file .github
$words = @('-m', "Kopuz $($Tag.TrimStart('v'))")
if ($settled) { $words += '-m', "Both sides had changed the same lines in, and both changes were kept: $($settled -join ', ')" }
git commit -q @words
if ($LASTEXITCODE) { throw 'the merge could not be committed' }
"merged $Tag"
