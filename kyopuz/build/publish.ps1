# Publish what build.ps1 made, as one release. The first release of a version of ours is v1.0.0; the same version on a
# newer Kopuz is v1.0.0-kopuz.20261230. Of those, the newest ten stay; every version of ours stays.
param([Parameter(Mandatory)][string]$Dir, [Parameter(Mandatory)][string]$Commit)
$ErrorActionPreference = 'Stop'
$repo = $env:GITHUB_REPOSITORY ?? 'Kyyora/KYopuz'
$info = Get-Content "$Dir\info.json" -Raw | ConvertFrom-Json
$tags = @(gh api "repos/$repo/releases?per_page=100" --jq '.[].tag_name')
$tag = "v$($info.ours)"
if ($tag -in $tags) { $tag += '-kopuz.' + ($info.kopuz -replace '^.*-nightly\.') }
if ($tag -in $tags) { Write-Host "$tag is published already"; exit 0 }
(Get-Content "$Dir\notes.md" -Raw).Replace('@@TAG@@', $tag) | Set-Content "$Dir\text.md" -NoNewline -Encoding utf8NoBOM
$files = @(Get-ChildItem "$Dir\KYopuz-*.zip", "$Dir\KYopuz-Setup.exe", "$Dir\SHA256SUMS.txt" | ForEach-Object FullName)
if ($files.Count -ne 3) { throw "expected a pack, a setup and their checksums, found: $files" }
# Test versions are marked as such, except while there is nothing else: the download link needs a "latest" to lead to.
$test = $info.ours -like '*-*' -and [bool]($tags | Where-Object { $_ -match '^v\d+\.\d+\.\d+(-kopuz\..+)?$' })
gh release create $tag @files -R $repo --target $Commit --title (Get-Content "$Dir\title.txt" -Raw).Trim() --notes-file "$Dir\text.md" $(if ($test) { '--prerelease' } else { '--latest' })
if ($LASTEXITCODE) { throw 'the release could not be made' }
$old = @($tags | Where-Object { $_ -match '^v.+-kopuz\.\d{8}(\.\d+)?$' } | Select-Object -Skip 10)
foreach ($t in $old) { gh release delete $t -R $repo --yes --cleanup-tag }
"published $tag"
