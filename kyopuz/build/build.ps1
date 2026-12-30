# Build KYopuz as this checkout has it, test it and pack it.
#   pwsh kyopuz/build/build.ps1 -Helper <KYopuz.exe> -Work <empty folder> -Out <folder>
# dotnet publish -> the official service of the same Kopuz beside it, and our helper and Lyrics+ -> the app's self-test in
# every look -> KYopuz-<version>.zip, KYopuz-Setup.exe, SHA256SUMS.txt and notes.md in -Out.
# It is built twice: as .NET programs usually are, and as machine code (native.ps1), which starts in half the time and
# needs less memory. The second one is packed when it does and shows all that the first one does, else the first.
#   -Kopuz <tag>   take the service from this newer Kopuz, for a Kopuz our app does not fit yet (see docs/updates.md)
#   -Since <tag>   what is new from Kopuz counts from here
#   -Quick         only the first build and only three looks: for changes on their way in
# A failure ends with exit 1 and one line in <Out>\failed.txt. Needs git, gh, 7z and the .NET SDK.
param([Parameter(Mandatory)][string]$Helper, [Parameter(Mandatory)][string]$Work, [Parameter(Mandatory)][string]$Out,
    [string]$Kopuz = '', [string]$Since = '', [string]$NuGetConfig = '', [switch]$Quick, [switch]$NoTest)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot; $repo = (Resolve-Path "$here\..\..").Path
$version = Get-Content "$repo\kyopuz\version.json" -Raw | ConvertFrom-Json
$fits = 'v' + $version.kopuz                       # the Kopuz this source is made from
$Tag = if ($Kopuz) { $Kopuz } else { $fits }       # the Kopuz whose service comes along
$looks = if ($Quick) { 'kopuz', 'windows', 'legacy' } else { @(Get-Content "$here\looks.txt" | Where-Object { $_ }) }
New-Item -ItemType Directory -Force $Work, $Out | Out-Null
$Work = (Resolve-Path $Work).Path; $Out = (Resolve-Path $Out).Path; $Helper = (Resolve-Path $Helper).Path
$src = Join-Path $Work 'src'; $app = Join-Path $Work 'app'
function Stop-Build([string]$Why) { Set-Content (Join-Path $Out 'failed.txt') $Why; Write-Host "FAILED: $Why"; exit 1 }
# A copy to build in: native.ps1 changes the source.
git clone -q --shared --no-checkout $repo $src
git -C $src -c core.autocrlf=false checkout -q --detach (git -C $repo rev-parse HEAD)
if ($LASTEXITCODE) { Stop-Build 'the source could not be copied' }

# ---- the app ----
$numeric = [regex]::Match($fits, '^v(\d+\.\d+\.\d+)').Groups[1].Value
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'; $env:DOTNET_NOLOGO = '1'
$more = @(); if ($NuGetConfig) { $more += "-p:RestoreConfigFile=$NuGetConfig" }
# What is built and tested here is other people's code: it runs without the key to this project.
function Invoke-Alone([scriptblock]$Do) { $token = $env:GH_TOKEN; $env:GH_TOKEN = $null; try { & $Do } finally { $env:GH_TOKEN = $token } }
# Builds the source as it is into a folder; gives the first error, or nothing.
function Publish-App([string]$To, [string[]]$Set) {
    $log = Join-Path $Out "publish-$(Split-Path $To -Leaf).log"
    Invoke-Alone { & dotnet publish "$src\apps\winui\Kopuz.WinUI.csproj" -c Release -r win-x64 --self-contained true -p:Platform=x64 "-p:Version=$numeric" -p:KopuzFlavor=nightly -p:DebugType=none @more @Set -o $To -nodeReuse:false -v q *> $log }
    if (-not $LASTEXITCODE) { return }
    $first = Get-Content $log | Select-String ': (fatal )?error \w+' | Select-Object -First 1
    "$first".Trim() -replace '^.*[\\/]apps[\\/]winui[\\/]', '' -replace ' \[.*$' -replace '^$', 'dotnet publish failed'
}
# Compiled ahead for a faster start; what .NET would spend on recompiling and on cleaning up beside the app, this app
# does not win back (measured: a fifth less processor time without).
$why = Publish-App $app '-p:PublishReadyToRun=true', '-p:ConcurrentGarbageCollection=false', '-p:TieredPGO=false'
if ($why) { Stop-Build "it does not build: $why" }

# ---- the service of the same nightly, from Kopuz's own setup ----
$from = Join-Path $Work 'setup'; New-Item -ItemType Directory -Force $from | Out-Null
$asset = gh api "repos/Kopuz-org/kopuz/releases/tags/$Tag" | ConvertFrom-Json | ForEach-Object assets | Where-Object name -match '^Kopuz-Nightly-WinUI_.*_x64-setup\.exe$' | Select-Object -First 1
if (-not $asset) { Stop-Build "$Tag has no WinUI setup" }
gh release download $Tag -R Kopuz-org/kopuz -p $asset.name -D $from
if ($LASTEXITCODE) { Stop-Build 'the official setup could not be downloaded' }
$file = Join-Path $from $asset.name
$hash = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
if ($asset.digest -ne "sha256:$hash") { Stop-Build "the official setup has another checksum than GitHub says ($hash)" }
$7z = (Get-Command 7z -ErrorAction Ignore)?.Source ?? "$env:ProgramFiles\7-Zip\7z.exe"
& $7z e $file "-o$from\x" kopuzd.exe kopuzctl.exe -r -y | Out-Null
foreach ($f in 'kopuzd.exe', 'kopuzctl.exe') { if (-not (Test-Path "$from\x\$f")) { Stop-Build "the official setup holds no $f" }; Move-Item "$from\x\$f" $app -Force }

# ---- what it is ----
# From Kopuz: its own commit titles since the last version, without those about other systems, as plain lines.
$skip = '^(ci|build|docs?|tests?|deps|chore|android|nix|flatpak|macos|linux|gpui|release|scripts|repo)\b'
$news = @()
if ($Since) {
    if (-not (git -C $repo tag -l $Since)) { git -C $repo fetch -q --filter=blob:none https://github.com/Kopuz-org/kopuz "refs/tags/${Since}:refs/tags/$Since" }
    if (-not (git -C $repo tag -l $Tag)) { git -C $repo fetch -q --filter=blob:none https://github.com/Kopuz-org/kopuz "refs/tags/${Tag}:refs/tags/$Tag" }
    $news = @(git -C $repo log --no-merges --format=%s "$Since..$Tag" -- apps/winui daemon shared | Where-Object { $_ -notmatch $skip } | ForEach-Object {
        $line = ($_ -replace '\s*\(#\d+\)$' -replace '^[\w/,-]+(\([^)]*\))?!?:\s*').Trim()
        if ($line) { $line.Substring(0, 1).ToUpper() + $line.Substring(1) } })
    if ($news.Count -gt 8) { $rest = $news.Count - 7; $news = $news[0..6] + "and $rest smaller changes" }
}
# Kopuz's own release notes, for the cards on the Updates page (kopuz-notes.ps1; empty when GitHub can't say).
$notes = & "$here\kopuz-notes.ps1" -Tag $Tag -Since $Since | ConvertFrom-Json -NoEnumerate
# All of them, and our own, for the list of versions there; a file of its own, as a release's text has no room for it.
Copy-Item "$repo\kyopuz\CHANGELOG.md" "$app\kyopuz-versions.md"
& "$here\kopuz-notes.ps1" -Tag $Tag -All -Most 15 | Set-Content "$app\kopuz-versions.json" -Encoding utf8NoBOM
# From us: this version's part of the changelog.
$part = ((Get-Content "$repo\kyopuz\CHANGELOG.md" -Raw) -split '(?m)^## ' | Where-Object { $_ -match "^$([regex]::Escape($version.ours))(\s|$)" } | Select-Object -First 1)
if (-not $part) { Stop-Build "CHANGELOG.md says nothing about $($version.ours)" }
$mine = @($part -split "`n" | Where-Object { $_ -match '^- ' } | ForEach-Object { $_.Trim().Substring(2) -replace '\*\*' })
git -C $repo cat-file -e "$Tag^{commit}" 2>$null
if ($LASTEXITCODE) { git -C $repo fetch -q --filter=blob:none https://github.com/Kopuz-org/kopuz "refs/tags/${Tag}:refs/tags/$Tag" }
$schema = [long]((git -C $repo ls-tree -r --name-only $Tag daemon/db/migrations | Split-Path -Leaf | ForEach-Object { [regex]::Match($_, '^\d+').Value } | Where-Object { $_ } | Sort-Object { [long]$_ })[-1])
$info = [ordered]@{ ours = $version.ours; kopuz = $Tag.TrimStart('v'); schema = $schema; made = (Get-Date).ToUniversalTime().ToString('s') + 'Z'; news = [ordered]@{ ours = $mine; kopuz = $news; notes = $notes } }
if ($Tag -ne $fits) { $info.app = $version.kopuz }   # the app itself is still from this one
$info | ConvertTo-Json -Depth 12 | Set-Content (Join-Path $app 'ky-app.json') -Encoding utf8NoBOM
Copy-Item $Helper "$app\KYopuz.exe"
New-Item -ItemType Directory -Force "$app\lyrics-plus" | Out-Null
Copy-Item "$repo\kyopuz\lyrics-plus\main.js", "$repo\kyopuz\lyrics-plus\kopuz-plugin.json" "$app\lyrics-plus"
Copy-Item "$repo\LICENSE", "$repo\kyopuz\THIRD-PARTY.md" $app

# ---- the test ----
# One round of the self-test. The report comes back with what it took, and what went wrong in one line.
function Test-App([string]$Which, [string]$Look, [int]$Round) {
    $name = "$(Split-Path $Which -Leaf)-$Look-$Round"; $from = Get-Date
    $r = Invoke-Alone { & "$here\selftest.ps1" -App $Which -Look $Look -Measure -Lyrics:($Look -eq 'kopuz') -Out (Join-Path $Out "test-$name") }
    if ($null -eq $r.ok) {
        Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $from } -ErrorAction Ignore | Where-Object Message -match 'Kopuz' |
            ForEach-Object { "$($_.TimeCreated.ToString('s')) $($_.ProviderName)`n$($_.Message)`n" } | Set-Content (Join-Path $Out "crash-$name.txt")
    }
    $why = if ($null -eq $r.ok) { 'it closed without a report' } elseif (-not $r.ok) { ($r.wrong -join ' | ') -replace '\s+', ' ' } else { '' }
    $r | Add-Member why ($why.Length -gt 400 ? $why.Substring(0, 400) : $why)
    $line = '{0}, {1} look, round {2}: {3}; launch {4} ms, window {5} ms, service {6} ms, pages {7} ms, processor {8} ms, memory {9} MB' -f (Split-Path $Which -Leaf), $Look, $Round, ($why ? $why : 'all fine'), $r.launch, $r.window, $r.service, $r.pages, $r.cpu, $r.end
    $line | Tee-Object -Append (Join-Path $Out 'tests.txt') | Write-Host
    if ($r.lag) { $r.lag.PSObject.Properties | ForEach-Object { "    $($_.Name): $($_.Value -join ' ')" } | Add-Content (Join-Path $Out 'tests.txt') }
    $r
}
# What the second build does not show as the first one does, or nothing. The words on a page vary a little with what
# has loaded by then, so there are three rounds to show the same; Home, opened while the songs come in, is left out.
function Compare-App([string]$One, $First, [string]$Other, [string]$Look) {
    $ones = @($First); $others = @()
    foreach ($round in 1..3) {
        if ($round -gt 1) { $ones += Test-App $One $Look $round }
        $others += Test-App $Other $Look $round
        $left = $others[-1].why
        if ($null -eq $others[-1].ok) { return $left }   # it closed by itself: no second chance
        $good = @($others | Where-Object ok); if (-not $others[-1].ok) { continue }
        $all = { param($Of, $Page) foreach ($r in $Of) { $r.shown.$Page -join '/' } }
        $pages = @($ones) + $good | ForEach-Object { $_.shown.PSObject.Properties.Name } | Where-Object { $_ -ne 'Home' } | Sort-Object -Unique
        $left = @(foreach ($page in $pages) {
            $wanted = @(& $all $ones $page); $got = @(& $all $good $page)
            if (-not ($wanted | Where-Object { $_ -in $got })) { "$page shows $($got[-1]) and not $($wanted[-1])" }
        }) -join ', '
        if (-not $left) { return }
    }
    $left
}
$way = 'compiled'; $reason = ''; $first = @{}
if (-not $NoTest) {
    foreach ($look in $looks) {
        $r = Test-App $app $look 0
        if (-not $r.ok) { $r = Test-App $app $look 0 }   # once is no proof: the machine may have been busy
        if (-not $r.ok) { Stop-Build "it builds, but its self-test fails in the $look look: $($r.why)" }
        $first[$look] = $r
    }
}
if (-not $NoTest -and -not $Quick) {
    $native = Join-Path $Work 'native'
    try {
        [string[]]$set = & "$here\native.ps1" -Src $src
        Remove-Item "$src\apps\winui\obj", "$src\apps\winui\bin" -Recurse -Force -ErrorAction Ignore
        $reason = Publish-App $native $set
        if (-not $reason) {
            foreach ($f in 'kopuzd.exe', 'kopuzctl.exe', 'ky-app.json', 'KYopuz.exe', 'lyrics-plus', 'LICENSE', 'THIRD-PARTY.md', 'kyopuz-versions.md', 'kopuz-versions.json') { Copy-Item "$app\$f" $native -Recurse }
            foreach ($look in $looks) { if (-not $reason) { $reason = Compare-App $app $first[$look] $native $look } }
        }
    } catch { $reason = "$_" }
    if ($reason) { Write-Host "::warning::the native build is not used: $reason" } else { $way = 'native'; $app = $native }
}

# ---- the pack ----
$short = $info.kopuz -replace '^.*-nightly\.'
$zip = Join-Path $Out "KYopuz-$($version.ours)-kopuz.$short.zip"; $setup = Join-Path $Out 'KYopuz-Setup.exe'
Remove-Item $zip -ErrorAction Ignore
Push-Location $app
try { & $7z a -tzip -mx=7 $zip * | Out-Null } finally { Pop-Location }
if ($LASTEXITCODE) { Stop-Build 'packing failed' }
Copy-Item $Helper $setup
$zip, $setup | ForEach-Object { "$((Get-FileHash $_ -Algorithm SHA256).Hash.ToLower())  $(Split-Path $_ -Leaf)" } | Set-Content (Join-Path $Out 'SHA256SUMS.txt')

# ---- the text of the release ----
$day = if ($short -match '^(\d{4})(\d\d)(\d\d)(?:\.(\d+))?$') { ([datetime]"$($Matches[1])-$($Matches[2])-$($Matches[3])").ToString('d MMM', [cultureinfo]'en-GB') + $(if ($Matches[4]) { ", no. $($Matches[4])" }) }
$name = { param($v) $p = $v -split '-', 2; ($p[0] -replace '^(\d+\.\d+)\.0$', '$1') + $(if ($p[1]) { ' ' + $p[1].Replace('.', ' ') }) }
$title = "KYopuz $(& $name $version.ours) on Kopuz $(& $name ($info.kopuz -replace '-.*'))$(if ($day) { " ($day)" })"
Set-Content (Join-Path $Out 'title.txt') $title
$text = @("<!-- kyopuz $($info | ConvertTo-Json -Compress -Depth 12 -EscapeHandling EscapeHtml) -->", '', '### [Download KYopuz-Setup.exe](https://github.com/Kyyora/KYopuz/releases/latest/download/KYopuz-Setup.exe)', '',
    'Already have it? **Settings › Updates** brings this to you.', '')
if ($info.app) { $text += "> Kopuz $day changed something KYopuz builds on. This version has its new music engine; the app around it follows.", '' }
$text += (($part -split "`n" | Select-Object -Skip 1) -join "`n" -replace '(?m)^### ', '#### ').Trim() | ForEach-Object { "## New in KYopuz $(& $name $version.ours)", '', $_, '' }
if ($news) { $text += "## New from Kopuz", '' ; $text += $news | ForEach-Object { "- $_" }; $text += '' }
$text += '---', "<sub>Built and tested by GitHub from [this source](https://github.com/Kyyora/KYopuz/tree/@@TAG@@). Windows may warn about an unknown publisher: *More info*, then *Run anyway*. The checksums are in SHA256SUMS.txt.</sub>"
$text | Set-Content (Join-Path $Out 'notes.md') -Encoding utf8NoBOM
$info | ConvertTo-Json -Depth 12 | Set-Content (Join-Path $Out 'info.json') -Encoding utf8NoBOM
'{0}: {1:N0} MB, {2}{3}' -f $title, ((Get-Item $zip).Length / 1MB), $way, $(if ($reason) { " ($reason)" })
