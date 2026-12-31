# Start a finished build of our WinUI app on a library of its own and let it go through all its pages
# (KySelfTest.cs in the app). Prints the app's report; exit 0 only when nothing was wrong.
#   pwsh kyopuz/build/selftest.ps1 -App <folder with Kopuz.exe and kopuzd.exe> [-Look <one of looks.txt>] [-Out folder]
# -Lyrics: with our helper and Lyrics+ from the same folder, so that Lyrics+ has to come up as well.
# -Music: a folder of songs to use instead of the ones made here.
# -Measure: gives what it took as an object (start, pages, processor time, memory) and never fails.
param([Parameter(Mandatory)][string]$App, [string]$Look = 'kopuz', [string]$Out = '', [int]$Seconds = 240, [switch]$Measure, [switch]$Lyrics, [string]$Trace = '', [string]$Music = '')
$ErrorActionPreference = 'Stop'
$App = (Resolve-Path $App).Path
$box = Join-Path ([IO.Path]::GetTempPath()) "kyopuz-selftest-$PID"
$report = Join-Path $box 'report.json'
foreach ($d in 'AppData\Roaming', 'AppData\Local\Temp', 'AppData\Local\kopuz-nightly\WinUI', 'Music', 'Empty') { New-Item -ItemType Directory -Force (Join-Path $box $d) | Out-Null }
Set-Content (Join-Path $box 'AppData\Local\kopuz-nightly\WinUI\look') $Look -NoNewline
# Else the service begins with reading the PC's own Music folder.
$settings = Join-Path $box 'settings.toml'; Set-Content $settings "music_directory = ['$box\Empty']"

# A moment of silence with the tags and the cover a song has: enough for rows, an album page and an artist page.
$cover = [Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAdUlEQVR42u3PMRHAMAwEsAILEoPobBCdA6JzQBRWMbxn3YmArq9WpkM7dDKXgICAgICAgICAgMA48NbKdGiHTkZAQEBAQEBAQEBAYB54amU6tEMnIyAgICAgICAgICAwD9y1Mh3aoZMREBAQEBAQEBAQEBgHfq/54Tz8eDQTAAAAAElFTkSuQmCC')
function Write-Song([string]$Path, [string]$Title, [string]$Artist, [string]$Album, [double]$Long = 4, [byte[]]$Picture = $cover) {
    $rate = 8000; $data = [byte[]]::new([int]($rate * $Long) * 2); $ascii = [Text.Encoding]::ASCII
    $size = { param([int]$n, [int]$bits) foreach ($i in 3..0) { [byte](($n -shr ($i * $bits)) -band ((1 -shl $bits) - 1)) } }   # ID3 writes its numbers the other way round
    $id3 = [Collections.Generic.List[byte]]::new()
    foreach ($part in @('TIT2', (@([byte]0) + $ascii.GetBytes($Title))), @('TPE1', (@([byte]0) + $ascii.GetBytes($Artist))), @('TALB', (@([byte]0) + $ascii.GetBytes($Album))), @('APIC', (@([byte]0) + $ascii.GetBytes("image/png`0") + @([byte]3, [byte]0) + $Picture))) {
        $id3.AddRange($ascii.GetBytes($part[0])); $id3.AddRange([byte[]](& $size $part[1].Count 8)); $id3.AddRange([byte[]](0, 0)); $id3.AddRange([byte[]]$part[1])
    }
    [byte[]]$id3 = ($ascii.GetBytes('ID3') + [byte[]](3, 0, 0) + [byte[]](& $size $id3.Count 7) + $id3.ToArray()); if ($id3.Length % 2) { $id3 += [byte]0 }
    $list = [IO.MemoryStream]::new(); $w = [IO.BinaryWriter]::new($list)
    $w.Write($ascii.GetBytes('INFO'))
    foreach ($tag in @('INAM', $Title), @('IART', $Artist), @('IPRD', $Album)) {
        $text = [Collections.Generic.List[byte]]::new($ascii.GetBytes($tag[1])); $text.Add(0); if ($text.Count % 2) { $text.Add(0) }
        $w.Write($ascii.GetBytes($tag[0])); $w.Write([int]$text.Count); $w.Write($text.ToArray())
    }
    $w.Flush(); $tags = $list.ToArray()
    $file = [IO.BinaryWriter]::new([IO.File]::Create($Path))
    try {
        $file.Write($ascii.GetBytes('RIFF')); $file.Write([int](4 + 24 + 8 + $tags.Length + 8 + $data.Length + 8 + $id3.Length)); $file.Write($ascii.GetBytes('WAVEfmt '))
        $file.Write([int]16); $file.Write([int16]1); $file.Write([int16]1); $file.Write([int]$rate); $file.Write([int]($rate * 2)); $file.Write([int16]2); $file.Write([int16]16)
        $file.Write($ascii.GetBytes('LIST')); $file.Write([int]$tags.Length); $file.Write($tags)
        $file.Write($ascii.GetBytes('data')); $file.Write([int]$data.Length); $file.Write($data)
        $file.Write($ascii.GetBytes('id3 ')); $file.Write([int]$id3.Length); $file.Write($id3)
    } finally { $file.Dispose() }
}
# Covers no words can be read on as they are: white, half white and half black, loud colours; and a dark one.
Add-Type -AssemblyName System.Drawing
$covers = foreach ($two in @('White', 'White'), @('White', 'Black'), @('Yellow', 'Cyan'), @('#101014', '#303040')) {
    $sheet = [Drawing.Bitmap]::new(400, 400); $pen = [Drawing.Graphics]::FromImage($sheet); $png = [IO.MemoryStream]::new()
    $pen.Clear([Drawing.ColorTranslator]::FromHtml($two[0])); $pen.FillRectangle([Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml($two[1])), 200, 0, 200, 400)
    $sheet.Save($png, [Drawing.Imaging.ImageFormat]::Png); $pen.Dispose(); $sheet.Dispose(); , $png.ToArray()
}
if (-not $Music) {
1..3 | ForEach-Object { Write-Song (Join-Path $box "Music\song$_.wav") "Song $_" 'Test Artist' 'Test Album' }
# More than one page of each: the lists bring the rest as they are scrolled.
1..150 | ForEach-Object { $record = [int][math]::Ceiling($_ / 2); Write-Song (Join-Path $box "Music\more$_.wav") "Track $_" "Artist $record" "Record $record" 0.2 $covers[$record % 4] }
# Songs come in on different days: the lists have to put them in that order.
$day = 0; Get-ChildItem (Join-Path $box 'Music') | ForEach-Object { $_.CreationTime = [DateTime]::new(2025, 1, 1, 12, 0, 0).AddDays($day++) }
}

$pipe = "\\.\pipe\kyopuz-selftest-$PID"
$set = @{
    USERPROFILE = $box; APPDATA = "$box\AppData\Roaming"; LOCALAPPDATA = "$box\AppData\Local"; TEMP = "$box\AppData\Local\Temp"; TMP = "$box\AppData\Local\Temp"
    KOPUZ_SOCKET = $pipe; KOPUZD = "$App\kopuzd.exe"; KOPUZ_WINDOW_LOG = '1'
    KOPUZ_CONFIG_PATH = $settings
    KYOPUZ_SELFTEST = $report; KYOPUZ_SELFTEST_MUSIC = $(if ($Music) { (Resolve-Path $Music).Path } else { "$box\Music" }); KYOPUZ_PROGRAM = $null; KYOPUZ_HOME = $null; KYOPUZ_DATA = $null
}
if ($Lyrics) {
    $own = Join-Path $box 'kyopuz'; New-Item -ItemType Directory -Force "$own\app" | Out-Null
    $set.KYOPUZ_PROGRAM = "$App\KYopuz.exe"; $set.KYOPUZ_HOME = $own; $set.KYOPUZ_DATA = "$own\app"
}
if ($Trace) {   # where the time goes while the app starts and opens its pages: .NET's own sampling
    $set.DOTNET_EnableEventPipe = '1'; $set.DOTNET_EventPipeOutputPath = $Trace; $set.DOTNET_EventPipeCircularMB = '512'
    $set.DOTNET_EventPipeConfig = 'Microsoft-DotNETCore-SampleProfiler:0:5,Microsoft-Windows-DotNETRuntime:0x4C14FCCBD:5'
}
# The app asks for a picture of the screen by writing its name into a file (KySelfTest.Hands.cs); on GitHub only.
function Save-Screen([string]$Ask) {
    try {
        Add-Type -AssemblyName System.Drawing, System.Windows.Forms
        $name = (Get-Content $Ask -Raw) -replace '[^\w ,+-]'; $all = [Windows.Forms.SystemInformation]::VirtualScreen
        $picture = [Drawing.Bitmap]::new($all.Width, $all.Height); $pen = [Drawing.Graphics]::FromImage($picture)
        $pen.CopyFromScreen($all.Location, [Drawing.Point]::Empty, $all.Size)
        New-Item -ItemType Directory -Force $Out | Out-Null
        $picture.Save((Join-Path $Out "$Look-$name.png")); $pen.Dispose(); $picture.Dispose()
    } catch { Write-Host "no picture: $_" }
    Remove-Item $Ask -ErrorAction Ignore
}
$before = @{}
foreach ($k in $set.Keys) { $before[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $set[$k]) }
$service = $null; $process = $null; $ended = $false
try {
    $service = Start-Process "$App\kopuzd.exe" -ArgumentList '--socket', $pipe, '--exit-with-app' -WorkingDirectory $box -WindowStyle Hidden -PassThru
    Start-Sleep -Milliseconds 800
    $process = Start-Process "$App\Kopuz.exe" -WorkingDirectory $box -PassThru
    $null = $process.Handle
    if ($Measure) {   # what it costs: processor time and memory while it goes through its pages
        $til = (Get-Date).AddSeconds($Seconds); $used = 0; $peak = 0; $last = 0; $set = 0
        while (-not $process.HasExited -and (Get-Date) -lt $til) {
            try { $process.Refresh(); $used = $process.TotalProcessorTime.TotalMilliseconds; $last = $process.PrivateMemorySize64; $set = $process.WorkingSet64; if ($last -gt $peak) { $peak = $last } } catch { }
            if ($Out -and (Test-Path "$box\picture")) { Save-Screen "$box\picture" }
            Start-Sleep -Milliseconds 150
        }
    }
    $ended = $process.WaitForExit($(if ($Measure) { 2000 } else { $Seconds * 1000 }))
    # It may close by itself between the wait and here.
    if (-not $ended) { Stop-Process -Id $process.Id -Force -ErrorAction Ignore }
} finally {
    foreach ($k in $before.Keys) { [Environment]::SetEnvironmentVariable($k, $before[$k]) }
    Start-Sleep -Milliseconds 1000
    if ($service -and -not $service.HasExited) { Stop-Process -Id $service.Id -Force -ErrorAction Ignore }
}
$logs = Join-Path $box 'AppData\Local\kopuz-nightly'
if ($Out) {
    New-Item -ItemType Directory -Force $Out | Out-Null
    foreach ($f in @($report) + @(Get-ChildItem $logs, "$box\kyopuz" -Recurse -Include *.log -ErrorAction Ignore | ForEach-Object FullName)) {
        if (Test-Path $f) { Copy-Item $f (Join-Path $Out "$Look-$(Split-Path $f -Leaf)") -Force }
    }
}
if ($Measure) {
    $log = "$logs\logs\winui.log"; if (-not (Test-Path $log)) { $log = Get-ChildItem $box -Recurse -Filter winui.log -ErrorAction Ignore | Select-Object -First 1 -ExpandProperty FullName }
    $at = { param($what) $line = Get-Content $log | Where-Object { $_ -like "*$what*" } | Select-Object -First 1; if ($line) { [int]([DateTime]::Parse($line.Split(' ')[0], $null, 'RoundtripKind') - $process.StartTime.ToUniversalTime()).TotalMilliseconds } }
    $said = if (Test-Path $report) { Get-Content $report -Raw | ConvertFrom-Json } else { $null }
    [pscustomobject]@{ ok = $said.ok; launch = & $at ' launch '; window = & $at 'window ready'; service = & $at 'daemon connected=True'; cpu = [int]$used; peak = [int]($peak / 1MB); end = [int]($last / 1MB); set = [int]($set / 1MB); pages = [int]($said.ms.PSObject.Properties | Where-Object Name -NotLike 'Lyrics+*' | Measure-Object Value -Sum).Sum; ms = $said.ms; compiled = $said.compiled; heap = $said.heap; shown = $said.shown; lag = $said.lag; missed = $said.missed; wrong = $said.wrong }
    Remove-Item $box -Recurse -Force -ErrorAction Ignore
    exit 0
}
$said = if (Test-Path $report) { Get-Content $report -Raw } else { '' }
$code = if ($ended) { $process.ExitCode } else { 'still running' }
Start-Sleep -Milliseconds 500
Remove-Item $box -Recurse -Force -ErrorAction Ignore
if ($said) { $said } else { "the app gave no report (exit $code)" }
if ($said -and ($said | ConvertFrom-Json).ok) { exit 0 }
exit 1
