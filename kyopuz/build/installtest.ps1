# Installs a finished pack the way people do, brings it a newer Kopuz and a newer KYopuz through the two updaters, goes
# back, and removes it again; all in a folder of its own, against a copy of GitHub on this computer.
#   pwsh kyopuz/build/installtest.ps1 -Out <folder build.ps1 filled> [-Start]
# -Start: also opens the app, and gives it a version that can't open, which has to be taken back by itself. That shows
# windows, so it is for GitHub's computers. Needs python and 7z. Exit 0 only when all went well.
param([Parameter(Mandatory)][string]$Out, [switch]$Start)
$ErrorActionPreference = 'Stop'
$Out = (Resolve-Path $Out).Path
$box = Join-Path ([IO.Path]::GetTempPath()) "kyopuz-install-$PID"; $root = "$box\KYopuz"; $web = "$box\web"
$at = "$web\repos\Kyyora\KYopuz"; $files = "$web\files"
foreach ($d in $at, $files, "$box\Roaming", "$box\Local\Temp") { New-Item -ItemType Directory -Force $d | Out-Null }
$7z = (Get-Command 7z -ErrorAction Ignore)?.Source ?? "$env:ProgramFiles\7-Zip\7z.exe"
$port = Get-Random -Minimum 20000 -Maximum 40000
$list = [Collections.Generic.List[object]]::new()
$real = Get-Content "$Out\info.json" -Raw | ConvertFrom-Json
# One more release in the copy of GitHub: the real pack, saying that it is another version. ("7z u" would keep the newer of two files.)
function Add-Release([string]$Ours, [string]$Kopuz, [switch]$Broken) {
    $name = "KYopuz-$Ours-kopuz.$($Kopuz -replace '^.*-nightly\.').zip"; $dir = "$files\$($list.Count)"; $in = "$box\in"
    New-Item -ItemType Directory -Force $dir, $in | Out-Null
    Copy-Item (Get-Item "$Out\KYopuz-*.zip") "$dir\$name"
    $info = $real | ConvertTo-Json -Depth 5 | ConvertFrom-Json; $info.ours = $Ours; $info.kopuz = $Kopuz
    $info | ConvertTo-Json -Depth 5 | Set-Content "$in\ky-app.json" -Encoding utf8NoBOM
    if ($Broken) { Copy-Item "$env:SystemRoot\System32\whoami.exe" "$in\Kopuz.exe" }
    Push-Location $in; try { & $7z a -mx=1 "$dir\$name" * | Out-Null } finally { Pop-Location }
    Remove-Item $in -Recurse
    "$((Get-FileHash "$dir\$name" -Algorithm SHA256).Hash.ToLower())  $name" | Set-Content "$dir\SHA256SUMS.txt"
    $asset = { param($n) @{ name = $n; size = (Get-Item "$dir\$n").Length; browser_download_url = "http://127.0.0.1:$port/files/$($list.Count)/$n" } }
    $list.Insert(0, @{ tag_name = "v$Ours"; draft = $false; prerelease = $Ours -like '*-*'; published_at = '2027-01-01T00:00:00Z'
        body = "<!-- kyopuz $($info | ConvertTo-Json -Compress -Depth 5) -->"; assets = @((& $asset $name), (& $asset 'SHA256SUMS.txt')) })
    ConvertTo-Json -InputObject $list.ToArray() -Depth 8 | Set-Content "$at\releases" -Encoding utf8NoBOM
    "$Ours+$Kopuz"
}
'[]' | Set-Content "$at\issues"
$set = @{ KYOPUZ_ROOT = $root; KYOPUZ_HOME = "$box\home"; KYOPUZ_API = "http://127.0.0.1:$port"; KYOPUZ_SHORTCUTS = "$box\icons"; KYOPUZ_PROGRAM = $null; KYOPUZ_DATA = $null
    USERPROFILE = $box; APPDATA = "$box\Roaming"; LOCALAPPDATA = "$box\Local"; TEMP = "$box\Local\Temp"; TMP = "$box\Local\Temp"; KOPUZ_SOCKET = "\\.\pipe\kyopuz-install-$PID" }
$before = @{}; $bad = 0; $server = $null
function Test-That([string]$What, [bool]$Good, $Seen = '') { if ($Good) { "ok    $What" } else { $script:bad++; "WRONG $What $(if ("$Seen") { "(got $Seen)" })" } }
# A windowed program: PowerShell itself would neither wait for it nor hear what it says.
function Invoke-KY([string[]]$Say) {
    $how = [Diagnostics.ProcessStartInfo]::new("$root\KYopuz.exe"); foreach ($w in $Say) { $how.ArgumentList.Add($w) }
    $how.UseShellExecute = $false; $how.CreateNoWindow = $true; $how.RedirectStandardOutput = $how.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($how); $wrong = $p.StandardError.ReadToEndAsync(); $said = $p.StandardOutput.ReadToEndAsync()
    if (-not $p.WaitForExit(180000)) { $p.Kill(); throw "KYopuz $Say did not end" }
    $script:code = $p.ExitCode; $script:err = $wrong.Result.Trim(); $said.Result
}
function Get-Current { (Get-Content "$root\app.json" -Raw | ConvertFrom-Json).current }
function Stop-All { Get-Process Kopuz, kopuzd, KYopuz -ErrorAction Ignore | Where-Object { $_.Path -like "$box\*" } | Stop-Process -Force -ErrorAction Ignore; Start-Sleep 1 }
# What the icon does. Nobody listens to it: the app it opens would hold the line for as long as it runs.
function Start-KY { if (-not (Start-Process "$root\KYopuz.exe" -PassThru).WaitForExit(60000)) { throw 'KYopuz did not end after opening the app' } }
# Windows' firewall asks once for every path a program listens from: the service may not move with the versions.
# It comes up a moment after the window.
function Test-Service {
    foreach ($i in 1..60) { $all = @(Get-Process kopuzd -ErrorAction Ignore | ForEach-Object Path); if ($all -like "$box\*") { break }; Start-Sleep -Milliseconds 500 }
    $from = @($all -like "$box\*"); $good = $from.Count -eq 1 -and $from[0] -eq "$root\service\kopuzd.exe"
    Test-That 'its service runs from its one place' $good "'$($all -join "', '")', there: $(Test-Path "$root\service\kopuzd.exe")"
}
# Opens it and waits until its window is there.
function Open-App {
    Start-KY
    foreach ($i in 1..120) { if (-not (Test-Path "$box\home\app\starting")) { return $true }; Start-Sleep -Milliseconds 500 }
    $false
}
try {
    $a = Add-Release $real.ours $real.kopuz
    $server = Start-Process python -ArgumentList '-m', 'http.server', $port, '--bind', '127.0.0.1', '-d', "`"$web`"" -WindowStyle Hidden -PassThru
    foreach ($i in 1..40) { try { $null = Invoke-WebRequest "http://127.0.0.1:$port/repos/Kyyora/KYopuz/issues"; break } catch { Start-Sleep -Milliseconds 250 } }
    foreach ($k in $set.Keys) { $before[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $set[$k]) }

    $p = Start-Process "$Out\KYopuz-Setup.exe" -ArgumentList 'setup', '--quiet' -Wait -PassThru -WindowStyle Hidden
    Test-That 'the setup installs it' ($p.ExitCode -eq 0 -and (Get-Current) -eq $a) "exit $($p.ExitCode)"
    Test-That 'with an icon in the Start menu and on the desktop' ((Test-Path "$box\icons\Programs\KYopuz.lnk") -and (Test-Path "$box\icons\Desktop\KYopuz.lnk"))
    $c = Invoke-KY 'check' | ConvertFrom-Json
    Test-That 'nothing is newer yet' ($code -eq 0 -and $c.status -and -not $c.kopuz.next -and -not $c.kyopuz.next -and -not $c.error) ($c | ConvertTo-Json -Compress -Depth 6)
    if ($Start) { Test-That 'it opens' (Open-App); Test-Service; Stop-All }

    # The same Kopuz, only far later: a number written here would one day be the older one.
    $newKopuz = Add-Release $real.ours ($real.kopuz -replace '-.*$' -replace '$', '-nightly.20991230'); $newOurs = Add-Release '9.0.0' $real.kopuz
    $c = Invoke-KY 'check' | ConvertFrom-Json
    Test-That 'the Kopuz updater offers the newer Kopuz' ($c.kopuz.next.id -eq $newKopuz -and -not $c.kopuz.next.together) $c.kopuz.next.id
    Test-That 'the KYopuz updater offers the newer KYopuz' ($c.kyopuz.next.id -eq $newOurs -and -not $c.kyopuz.next.together) $c.kyopuz.next.id
    Invoke-KY 'update', '--id', $newKopuz | Out-Null
    Test-That 'Kopuz alone is updated' ($code -eq 0 -and (Get-Current) -eq $newKopuz) "$(Get-Current) $err"
    if ($Start) { Test-That 'the newer one opens' (Open-App); Test-Service; Stop-All }
    Invoke-KY 'back' | Out-Null
    Test-That 'going back brings the one before' ($code -eq 0 -and (Get-Current) -eq $a) "$(Get-Current) $err"
    Invoke-KY 'update', '--id', $newOurs | Out-Null
    Test-That 'KYopuz alone is updated' ($code -eq 0 -and (Get-Current) -eq $newOurs) "$(Get-Current) $err"

    $damaged = Add-Release '9.1.0' $real.kopuz; Set-Content "$files\3\SHA256SUMS.txt" "$('0' * 64)  $(Split-Path (Get-Item "$files\3\*.zip") -Leaf)"
    Invoke-KY 'update', '--id', $damaged | Out-Null
    Test-That 'a damaged download is refused' ($code -ne 0 -and (Get-Current) -eq $newOurs) "exit $code, $(Get-Current)"
    if ($Start) {
        Test-That 'the newer KYopuz opens' (Open-App); Test-Service; Stop-All
        $dead = Add-Release '9.2.0' $real.kopuz -Broken
        Invoke-KY 'update', '--id', $dead | Out-Null
        Test-That 'a version that cannot open is there' ((Get-Current) -eq $dead) (Get-Current)
        foreach ($i in 1..3) { if ((Get-Current) -eq $dead) { Start-KY; Start-Sleep 3 } }
        foreach ($i in 1..120) { if (-not (Test-Path "$box\home\app\starting")) { break }; Start-Sleep -Milliseconds 500 }
        Test-That 'it is taken back by itself, and the one before opens' ((Get-Current) -eq $newOurs -and -not (Test-Path "$box\home\app\starting")) (Get-Current)
        Stop-All
    }
    Invoke-KY 'uninstall', '--quiet' | Out-Null
    foreach ($i in 1..40) { if (-not (Test-Path $root)) { break }; Start-Sleep -Milliseconds 250 }
    Test-That 'it goes without a trace' ($code -eq 0 -and -not (Test-Path $root) -and -not (Test-Path "$box\icons\*\*.lnk") -and -not (Test-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\KYopuz'))
    if ($Start) { Test-That 'and leaves the settings' (Test-Path "$box\home") }
} catch { $bad++; "WRONG the test itself broke off: $_ $($_.ScriptStackTrace)" } finally {
    if ($Start) { Stop-All }
    foreach ($k in $before.Keys) { [Environment]::SetEnvironmentVariable($k, $before[$k]) }
    if ($server) { Stop-Process -Id $server.Id -Force -ErrorAction Ignore }
    Start-Sleep 1; Remove-Item $box -Recurse -Force -ErrorAction Ignore
}
exit [int]($bad -gt 0)
