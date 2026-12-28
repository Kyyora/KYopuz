# What Kopuz itself says is new: the notes of its own releases on GitHub, tidied into parts the app draws as cards.
#   pwsh kyopuz/build/kopuz-notes.ps1 -Tag v1.4.0-nightly.20261224 [-Since v1.3.0-nightly.20261224]
# Only full releases have notes (a nightly has none). Given are the newest full release that is in -Tag, and those
# that came after -Since, at most three, newest first. -All: every one up to -Tag, for the app's list of versions. A nightly carries the number of the release before it, so
# "in -Tag" is "its number is not above -Tag's". Nothing here may stop a build: when GitHub can't be reached or the
# notes look different one day, the answer is an empty list and the app shows Kopuz's commit titles as before.
param([Parameter(Mandatory)][string]$Tag, [string]$Since = '', [int]$Most = 3, [switch]$All)
$ErrorActionPreference = 'Stop'

function Get-Number([string]$Of) { if ($Of -match '^v?(\d+)\.(\d+)\.(\d+)') { [version]"$($Matches[1]).$($Matches[2]).$($Matches[3])" } }

# One line of Markdown as plain text: no links, marks or issue numbers.
function Get-Plain([string]$Text) {
    $t = $Text -replace '\[([^\]]+)\]\([^)]+\)', '$1'                       # [words](link) -> words
    $t = $t -replace '\s*\((?:#\d+(?:,\s*)?)+\)', ''                        # (#1330) or (#1216, #1263)
    $t = $t -replace '\*\*|__|`', ''
    ($t -replace '\s+', ' ').Trim()
}

# The notes of one release: a summary, then sections of items. "What's Changed" and the like are for programmers.
function Get-Parts([string]$Body) {
    $chunks = ($Body -replace "`r", '') -split '(?m)^##+\s+'
    $summary = Get-Plain (($chunks[0] -split "`n`n" | Where-Object { $_.Trim() } | Select-Object -First 1) ?? '')
    $sections = foreach ($chunk in $chunks | Select-Object -Skip 1) {
        $name, $rest = $chunk -split "`n", 2
        $name = Get-Plain $name
        if ($name -match "^(what's changed|new contributors|full changelog|checksums|assets|downloads?)") { continue }
        $items = foreach ($block in ($rest ?? '') -split "`n\s*`n") {
            $lines = @($block -split "`n" | Where-Object { $_.Trim() -and $_ -notmatch '^\*\*Full Changelog' })
            if (-not $lines) { continue }
            if ($lines[0] -match '^\s*[-*]\s+') {
                foreach ($l in $lines) { if ($l -match '^\s*[-*]\s+(.*)$') { [ordered]@{ text = Get-Plain $Matches[1] } } }
            } else {
                $para = $lines -join ' '
                # "**A title.** What it does." -> a title of its own
                if ($para -match '^\s*\*\*([^*]+?)\*\*\s*(.*)$') { [ordered]@{ title = (Get-Plain $Matches[1]).TrimEnd('.'); text = Get-Plain $Matches[2] } }
                else { [ordered]@{ text = Get-Plain $para } }
            }
        }
        $items = @($items | Where-Object { $_.text -or $_.title })
        if ($items) { [ordered]@{ name = $name; items = $items } }
    }
    [ordered]@{ summary = $summary; sections = @($sections) }
}

try {
    $top = Get-Number $Tag
    $from = if ($Since) { Get-Number $Since }
    if (-not $top) { return '[]' }
    $releases = gh release list -R Kopuz-org/kopuz --exclude-pre-releases --exclude-drafts --limit 20 --json tagName,publishedAt | ConvertFrom-Json
    if ($LASTEXITCODE) { return '[]' }
    $in = @($releases | Where-Object { ($n = Get-Number $_.tagName) -and $n -le $top } | Sort-Object { Get-Number $_.tagName } -Descending)
    $chosen = @($in | Select-Object -First 1) + @($in | Select-Object -Skip 1 | Where-Object { $from -and (Get-Number $_.tagName) -gt $from })
    if ($All) { $chosen = $in }
    $notes = foreach ($r in $chosen | Select-Object -First $Most) {
        $body = gh release view $r.tagName -R Kopuz-org/kopuz --json body -q .body
        if ($LASTEXITCODE -or -not $body) { continue }
        $parts = Get-Parts ($body -join "`n")
        if (-not $parts.summary -and -not $parts.sections) { continue }
        [ordered]@{ version = $r.tagName.TrimStart('v'); date = ([datetime]$r.publishedAt).ToUniversalTime().ToString('yyyy-MM-dd') } + $parts
    }
    ConvertTo-Json @($notes) -Depth 8 -Compress
} catch {
    Write-Warning "Kopuz's notes: $($_.Exception.Message)"
    '[]'
}
