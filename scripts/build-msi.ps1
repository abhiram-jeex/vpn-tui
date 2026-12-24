#Requires -Version 5.1
<#
.SYNOPSIS
    Builds dist\VPN-TUI.msi from dist\vpn-tui.exe and dist\vpn-tray.exe (build.ps1 makes them and
    then runs this). Needs a .NET SDK, 8 or later; WiX 5.0.2 comes from NuGet, nothing is installed.
.PARAMETER Sign
    Called with the path of each file to sign, before it goes into the MSI.
#>
param([scriptblock]$Sign)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) { throw 'The .NET SDK is not installed. Get it from https://dotnet.microsoft.com/download' }
foreach ($f in 'vpn-tui.exe', 'vpn-tray.exe') {
    if (-not (Test-Path -LiteralPath (Join-Path $root "dist\$f"))) { throw "dist\$f is missing; run build.ps1." }
}
$package = Get-Content -Raw (Join-Path $root 'package.json') | ConvertFrom-Json
$version = $package.version
$exeVersion = (Get-Item (Join-Path $root 'dist\vpn-tui.exe')).VersionInfo.FileVersion
if ($exeVersion -ne "$version.0") { throw "dist\vpn-tui.exe is version $exeVersion, package.json says $version; run build.ps1." }

foreach ($name in 'Actions', 'Window') {
    & dotnet build (Join-Path $root "installer\$name\VpnTui.$name.csproj") -c Release -v quiet -nologo "-p:Version=$version" "-p:Company=$($package.author)" "-p:Copyright=Copyright (c) 2026 $($package.author)"
    if ($LASTEXITCODE -ne 0) { throw "Building installer\$name failed." }
    if ($Sign) { & $Sign (Join-Path $root "installer\$name\bin\x64\Release\net472\VpnTui.$name.CA.dll") }
}
$out = Join-Path $root 'installer\Product\bin'
& dotnet build (Join-Path $root 'installer\Product\VpnTui.wixproj') -c Release -v quiet -nologo "-p:AppVersion=$version" "-p:Company=$($package.author)" "-p:OutputPath=$out\"
if ($LASTEXITCODE -ne 0) { throw 'Building VPN-TUI.msi failed.' }
$msi = Join-Path $root 'dist\VPN-TUI.msi'
Copy-Item -LiteralPath (Join-Path $out 'VPN-TUI.msi') -Destination $msi -Force
if ($Sign) { & $Sign $msi }
Write-Host "Built $msi" -ForegroundColor Green
