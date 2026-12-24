# What the robot has to do. Prints lines for GITHUB_OUTPUT: go, tag, since, sha.
#   go    true when Kopuz has a newer version than this source, and this source has not already failed on it
#   tag   the newest nightly of Kopuz that has a Windows setup
#   since the Kopuz of our newest release
param([string]$Force = 'false')
$ErrorActionPreference = 'Stop'
$repo = $env:GITHUB_REPOSITORY ?? 'Kyyora/KYopuz'
$version = Get-Content "$PSScriptRoot\..\version.json" -Raw | ConvertFrom-Json
$sha = (git rev-parse HEAD).Trim()
$tag = gh api 'repos/Kopuz-org/kopuz/releases?per_page=30' | ConvertFrom-Json |
    Where-Object { $_.tag_name -match '^v\d+\.\d+\.\d+-nightly\.\d{8}(\.\d+)?$' -and -not $_.draft -and ($_.assets.name -match '^Kopuz-Nightly-WinUI_.*_x64-setup\.exe$') } |
    Sort-Object { [datetime]$_.published_at } -Descending | Select-Object -First 1 -ExpandProperty tag_name
if (-not $tag) { throw 'no nightly with a Windows setup was found' }
$ours = @(gh api "repos/$repo/releases?per_page=60" | ConvertFrom-Json | ForEach-Object { if ($_.body -match '<!-- kyopuz (\{.*?\}) -->') { $Matches[1] | ConvertFrom-Json } })
# An open issue about this very Kopuz, written for this very source: trying again would end the same way.
$clash = gh api "repos/$repo/issues?labels=kopuz-clash&state=open&per_page=1" | ConvertFrom-Json | Select-Object -First 1
$stuck = $clash -and $clash.title -like "Kopuz $($tag.TrimStart('v')) *" -and $clash.body -like "*$sha*"
$since = if ($ours) { 'v' + $ours[0].kopuz } else { 'v' + $version.kopuz }
$behind = "v$($version.kopuz)" -ne $tag
"go=$((($behind -and -not $stuck) -or $Force -eq 'true').ToString().ToLower())"
"tag=$tag"
"since=$since"
"sha=$sha"
