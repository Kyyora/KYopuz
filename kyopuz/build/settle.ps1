# Settle a clash that is only one of place. Dot-source it; merge.ps1 does. There are three:
#   both put something new in the same spot; both changed the same lines, but not the same words in them; or we only put
#   lines of our own in, and Kopuz changed what is around them while a line right beside ours is still there.
# Every change of both sides is kept, always. Where that can't be done it says no, and nothing is touched. Whether the
# result is right is not decided here: the build and the app's self-test do that before anything is published.

function Split-Words([string]$Text, [string]$To) {
    # One word, one sign or one line break with its indentation per line, so that git merges words as it merges lines.
    $words = foreach ($m in [regex]::Matches($Text, '\r?\n[ \t]*|\w+|[^\S\r\n]+|[^\w\s]|\s')) { $m.Value.Replace('\', '\\').Replace("`r", '\r').Replace("`n", '\n') }
    [IO.File]::WriteAllText($To, $(if ($words) { ($words -join "`n") + "`n" } else { '' }))
}

function Join-Words([string]$From) {
    $text = [IO.File]::ReadAllText($From) -replace "`n"
    [regex]::Replace($text, '\\(.)', { param($m) switch ($m.Groups[1].Value) { 'n' { "`n" } 'r' { "`r" } default { $_ } } })
}

# Our added lines put back into what Kopuz made of the rest; $null when we did more than add, or their place is gone.
function Add-Ours([string]$Ours, [string]$Base, [string]$Theirs) {
    $cut = { param($t) , @([regex]::Matches($t, '[^\n]*\n|[^\n]+$') | ForEach-Object Value) }
    $a, $o, $b = (& $cut $Ours), (& $cut $Base), (& $cut $Theirs)
    $runs = [Collections.Generic.List[object]]::new(); $j = 0; $run = $null
    foreach ($line in $a) {
        if ($j -lt $o.Count -and $line -ceq $o[$j]) { $j++; $run = $null; continue }
        if (-not $run) { $run = @{ At = $j; Text = '' }; $runs.Add($run) }
        $run.Text += $line
    }
    if ($j -ne $o.Count) { return $null }
    # The one place where a line of the old Kopuz still is; a bare brace says nothing.
    $where = { param($line) if ($line -match '\w') { $all = @(0..($b.Count - 1) | Where-Object { $b.Count -and $b[$_] -ceq $line }); if ($all.Count -eq 1) { return $all[0] } }; -1 }
    $puts = foreach ($run in $runs) {
        # Whole statements only.
        if (([regex]::Matches($run.Text, '[({]').Count) -ne ([regex]::Matches($run.Text, '[)}]').Count) -or $run.Text.TrimEnd() -notmatch '[;}>]$') { return $null }
        # What stands before and after the clash itself is the same on both sides.
        $at = if ($run.At -eq 0) { 0 } else { 1 + (& $where $o[$run.At - 1]) }
        if ($run.At -ne 0 -and $at -eq 0) { $at = if ($run.At -eq $o.Count) { $b.Count } else { & $where $o[$run.At] } }
        if ($at -lt 0) { return $null }
        @{ At = $at; Text = $run.Text }
    }
    $text = [Text.StringBuilder]::new()
    foreach ($n in 0..$b.Count) {
        foreach ($put in $puts | Where-Object { $_.At -eq $n }) { [void]$text.Append($put.Text) }
        if ($n -lt $b.Count) { [void]$text.Append($b[$n]) }
    }
    $text.ToString()
}

# Three files: ours, the Kopuz both come from, and the new Kopuz. $true and the result in $Ours, or $false.
function Merge-Small([string]$Ours, [string]$Base, [string]$Theirs) {
    $work = Join-Path ([IO.Path]::GetTempPath()) "kyopuz-settle-$([guid]::NewGuid().ToString('n'))"
    New-Item -ItemType Directory $work | Out-Null
    try {
        $all = Join-Path $work 'all'; Copy-Item $Ours $all
        git merge-file -q --diff3 -L ours -L base -L theirs $all $Base $Theirs
        if ($LASTEXITCODE -lt 0 -or $LASTEXITCODE -gt 127) { return $false }
        $utf8 = [Text.UTF8Encoding]::new($false)
        $text = $utf8.GetString([IO.File]::ReadAllBytes($all))   # a mark at its beginning stays
        $clash = [regex]'(?ms)^<{7} ours\r?\n(.*?)^\|{7} base\r?\n(.*?)^={7}\r?\n(.*?)^>{7} theirs\r?(?:\n|\z)'
        $done = [Text.StringBuilder]::new(); $at = 0
        foreach ($m in $clash.Matches($text)) {
            $a, $o, $b = $m.Groups[1].Value, $m.Groups[2].Value, $m.Groups[3].Value
            [void]$done.Append($text, $at, $m.Index - $at); $at = $m.Index + $m.Length
            # Both only put something in: Kopuz's first, then our call.
            if (-not $o.Trim()) { [void]$done.Append($b + $a); continue }
            $put = Add-Ours $a $o $b
            if ($null -ne $put -and $put -ne '') { [void]$done.Append($put); continue }
            $w = 'a', 'o', 'b' | ForEach-Object { Join-Path $work $_ }
            Split-Words $a $w[0]; Split-Words $o $w[1]; Split-Words $b $w[2]
            git merge-file -q $w[0] $w[1] $w[2]
            if ($LASTEXITCODE) { return $false }
            [void]$done.Append((Join-Words $w[0]))
        }
        [void]$done.Append($text, $at, $text.Length - $at)
        $text = $done.ToString()
        if ($text -match '(?m)^(<{7}|>{7}) ') { return $false }
        [IO.File]::WriteAllBytes($Ours, $utf8.GetBytes($text))
        return $true
    } finally { Remove-Item $work -Recurse -Force -ErrorAction Ignore }
}
