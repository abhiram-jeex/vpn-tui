#Requires -Version 5.1
<#
.SYNOPSIS
    Builds dist\vpn-tui.exe: bun install, bun test, the tray icon (dist\vpn-tray.exe,
    which goes inside vpn-tui.exe), bun build --compile, and dist\VPN-TUI.msi. Optionally signs them.
.PARAMETER SkipTests
    Build without running the tests.
.PARAMETER SkipMsi
    Build only vpn-tui.exe, not VPN-TUI.msi (which needs a .NET SDK).
.PARAMETER CertificateThumbprint
    Sign dist\vpn-tui.exe with this code-signing certificate from your certificate store
    (Cert:\CurrentUser\My or Cert:\LocalMachine\My). A signed exe shows your publisher name and,
    once the certificate has built reputation, no "Windows protected your PC" warning.
.PARAMETER PfxPath
    Sign with a .pfx file instead (you're asked for its password).
.PARAMETER TimestampServer
    RFC 3161 timestamp server, so the signature stays valid after the certificate expires.
#>
param(
    [switch]$SkipTests,
    [switch]$SkipMsi,
    [string]$CertificateThumbprint,
    [string]$PfxPath,
    [string]$TimestampServer = 'http://timestamp.digicert.com'
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$bun = Get-Command bun -ErrorAction SilentlyContinue
if (-not $bun) {
    throw 'Bun is not installed. Install it from https://bun.sh  (powershell -c "irm bun.sh/install.ps1 | iex"), open a new terminal and run this again.'
}
$version = (& bun --version).Trim()
if ([version]($version -replace '[^0-9.].*$', '') -lt [version]'1.3.14') {
    throw "Bun $version is too old; 1.3.14 or later is needed (run: bun upgrade)."
}
Write-Host "Using Bun $version"

# Find the signing certificate before the slow steps, so a typo fails fast.
$cert = $null
if ($CertificateThumbprint) {
    $tp = ($CertificateThumbprint -replace '\s', '').ToUpperInvariant()
    $cert = Get-ChildItem Cert:\CurrentUser\My, Cert:\LocalMachine\My -CodeSigningCert -ErrorAction SilentlyContinue |
        Where-Object { $_.Thumbprint -eq $tp } | Select-Object -First 1
    if (-not $cert) { throw "No code-signing certificate with thumbprint $tp in CurrentUser\My or LocalMachine\My." }
} elseif ($PfxPath) {
    $pw = Read-Host "Password for $PfxPath" -AsSecureString
    $cert = Get-PfxCertificate -FilePath $PfxPath -Password $pw
}
function Add-Signature([string]$File) {
    Write-Host "Signing $File with: $($cert.Subject)"
    $sig = Set-AuthenticodeSignature -FilePath $File -Certificate $cert -HashAlgorithm SHA256 -TimestampServer $TimestampServer
    if ($sig.Status -ne 'Valid') { throw "Signing failed: $($sig.Status) $($sig.StatusMessage)" }
}

& bun install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'bun install failed.' }

if (-not $SkipTests) {
    & bun test
    if ($LASTEXITCODE -ne 0) { throw 'Tests failed; not building.' }
}

# The tray icon first: it's signed on its own, then embedded in vpn-tui.exe.
& (Join-Path $PSScriptRoot 'scripts\build-tray.ps1')
if ($cert) { Add-Signature (Join-Path $PSScriptRoot 'dist\vpn-tray.exe') }

$package = Get-Content -Raw (Join-Path $PSScriptRoot 'package.json') | ConvertFrom-Json
$appVersion = $package.version
& bun build --compile --target=bun-windows-x64 `
    --windows-icon=assets/icon.ico `
    --windows-title=VPN-TUI `
    "--windows-publisher=$($package.author)" `
    "--windows-copyright=Copyright (c) 2026 $($package.author)" `
    "--windows-description=Fortinet SSL VPN through OpenConnect" `
    "--windows-version=$appVersion.0" `
    src/main.tsx --outfile dist/vpn-tui.exe
if ($LASTEXITCODE -ne 0) { throw 'bun build failed.' }

$exe = Join-Path $PSScriptRoot 'dist\vpn-tui.exe'

if ($cert) {
    Add-Signature $exe
    # Make sure the signed exe still runs.
    & $exe help | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The signed vpn-tui.exe does not run.' }
    Write-Host "Signed: $((Get-AuthenticodeSignature $exe).Status)"
}

if (-not $SkipMsi) {
    $sign = $null
    if ($cert) { $sign = { param($File) Add-Signature $File } }
    & (Join-Path $PSScriptRoot 'scripts\build-msi.ps1') -Sign $sign
}

Write-Host ''
Write-Host "Built $exe" -ForegroundColor Green
if (-not $cert) { Write-Host 'Not signed: Windows shows "Windows protected your PC" when it was downloaded (see README, Distributing).' -ForegroundColor Yellow }
Write-Host 'Next: run it, press 2 then a (approve the UAC prompt once), then 3 for your VPN settings.'
