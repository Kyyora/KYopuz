# Get Kopuz's WinUI app ready to be compiled to machine code (native AOT), in a copy of its source:
#   pwsh kyopuz/build/native.ps1 -Src <folder of the source>      # changes the files there
#   dotnet publish ... with the arguments it prints
# The app was written for .NET compiling it as it runs. A native build needs to know beforehand which classes Windows
# may be handed, which is what "partial" is for (CsWinRT adds the rest); KyNative.cs answers for what that misses.
param([Parameter(Mandatory)][string]$Src)
$ErrorActionPreference = 'Stop'
$app = "$Src\apps\winui"
$project = "$app\Kopuz.WinUI.csproj"
$text = Get-Content $project -Raw
$text = $text -replace 'net\d+\.0-windows', 'net10.0-windows'
# A style or a template taken from the resources arrives as "an object" and is told what it is by name, and a class
# known by nothing but that cast would have been left out: these libraries stay whole.
$whole = 'Microsoft.WinUI', 'Microsoft.InteractiveExperiences.Projection', 'Microsoft.Web.WebView2.Core.Projection', 'Microsoft.Windows.AppLifecycle.Projection', 'Microsoft.Windows.AppNotifications.Projection'
# The C# side of WebView2 that this Windows App SDK brings along is older than native builds; the first one made for them.
$web = if ($text -notmatch 'Include="Microsoft\.Web\.WebView2"') { '    <PackageReference Include="Microsoft.Web.WebView2" Version="1.0.2903.40" />' + "`n" }
# .NET reads a saved record of up to four parts with code made for exactly those parts, and makes it as it runs. Here
# it is made for all that such a part may be: any class, or one of the plain values.
$o, $kinds = '[System.Object, System.Private.CoreLib]', @('Object', 'Double', 'Boolean', 'Int32' | ForEach-Object { "[System.$_, System.Private.CoreLib]" })
$types = foreach ($a in $kinds) { foreach ($b in $kinds) { foreach ($c in $kinds) { foreach ($d in $kinds) { '      <Type Name="System.Text.Json.Serialization.Converters.SmallObjectWithParameterizedConstructorConverter`5[' + "$o,$a,$b,$c,$d" + ']" Dynamic="Required All" />' } } } }
Set-Content "$app\kept.rd.xml" (@('<Directives xmlns="http://schemas.microsoft.com/netfx/2013/01/metadata">', '  <Application>', '    <Assembly Name="System.Text.Json">') + $types + @('    </Assembly>', '  </Application>', '</Directives>'))
$items = $web + '    <RdXmlFile Include="kept.rd.xml" />' + "`n" + (($whole | ForEach-Object { '    <TrimmerRootAssembly Include="' + $_ + '" />' }) -join "`n")
$text = $text -replace '</Project>\s*$', "  <ItemGroup>`n$items`n  </ItemGroup>`n</Project>`n"
Set-Content $project $text -NoNewline
Copy-Item "$PSScriptRoot\native\*.cs" "$app\KY"
$class = '(?m)^(\s*(?:(?:public|internal|private|protected|sealed|abstract|static|file|unsafe|readonly|new)\s+)*)((?:class|record|struct)\s+[A-Z]\w*)'
Get-ChildItem $app -Recurse -Filter *.cs | Where-Object FullName -notmatch '\\(obj|bin)\\' | ForEach-Object {
    $was = Get-Content $_.FullName -Raw
    $now = [regex]::Replace($was, $class, '$1partial $2')
    if ($now -cne $was) { Set-Content $_.FullName $now -NoNewline -Encoding utf8BOM }
}
'-p:PublishAot=true', '-p:TrimMode=partial', '-p:AllowUnsafeBlocks=true', '-p:JsonSerializerIsReflectionEnabledByDefault=true', '-p:SuppressTrimAnalysisWarnings=true',
'-p:ConcurrentGarbageCollection=false'
