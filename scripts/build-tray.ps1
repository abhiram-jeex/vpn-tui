#Requires -Version 5.1
<#
.SYNOPSIS
    Builds dist\vpn-tray.exe (the tray icon) from tray\*.cs with the C# compiler that is part of
    Windows' .NET Framework 4, so nothing needs installing. vpn-tui.exe carries the result inside.
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw "The .NET Framework 4 C# compiler isn't at $csc." }
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null

$package = Get-Content -Raw (Join-Path $root 'package.json') | ConvertFrom-Json
$version = $package.version
$info = Join-Path $dist 'TrayInfo.cs'
@"
using System.Reflection;
[assembly: AssemblyTitle("VPN-TUI")]
[assembly: AssemblyProduct("VPN-TUI")]
[assembly: AssemblyCompany("$($package.author)")]
[assembly: AssemblyCopyright("Copyright (c) 2026 $($package.author)")]
[assembly: AssemblyDescription("VPN-TUI tray icon")]
[assembly: AssemblyVersion("$version.0")]
[assembly: AssemblyFileVersion("$version.0")]
"@ | Set-Content -LiteralPath $info -Encoding utf8

$icon = Join-Path $root 'assets\icon.ico'
& $csc /nologo /target:winexe /optimize+ /warnaserror+ /platform:anycpu `
    "/out:$(Join-Path $dist 'vpn-tray.exe')" "/win32icon:$icon" "/resource:$icon,icon.ico" `
    /reference:System.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll `
    (Join-Path $root 'tray\TrayLogic.cs') (Join-Path $root 'tray\VpnTray.cs') $info
$code = $LASTEXITCODE
Remove-Item -LiteralPath $info
if ($code -ne 0) { throw 'Building vpn-tray.exe failed.' }
Write-Host "Built $(Join-Path $dist 'vpn-tray.exe')"
