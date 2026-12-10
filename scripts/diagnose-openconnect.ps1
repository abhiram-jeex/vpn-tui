#Requires -Version 5.1
<#
.SYNOPSIS
    Collects evidence when openconnect.exe stops unexpectedly (e.g. "exited with code 255" and
    no error message): is it crashing, or is security software stopping it?

    Run it in PowerShell on the affected PC. Admin rights give more detail (Defender history)
    but aren't required. It changes nothing on the PC.

.PARAMETER Test
    Also run one login test with openconnect in this window (no tunnel). You type the password
    yourself; it isn't stored. Its output is shown in full. Don't share the line starting with
    COOKIE=, which is a live session token.
#>
param([switch]$Test)

$ErrorActionPreference = 'Continue'
$exe = Join-Path $env:ProgramFiles 'OpenConnect\openconnect.exe'
$since = (Get-Date).AddDays(-2)

function Section([string]$title) { Write-Host ''; Write-Host "== $title ==" -ForegroundColor Cyan }

Section 'openconnect.exe'
if (Test-Path $exe) {
    $item = Get-Item $exe
    "Path:      $exe"
    "Modified:  $($item.LastWriteTime)"
    "SHA-256:   $((Get-FileHash $exe).Hash)"
    "Signature: $((Get-AuthenticodeSignature $exe).Status)"
    (& $exe --version 2>&1 | Select-Object -First 1)
} else {
    "Not found at $exe"
}

Section 'Crashes of openconnect.exe (Application log, last 2 days)'
$crashes = Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1001, 1002; StartTime = $since } -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -match 'openconnect' }
if ($crashes) { $crashes | Select-Object -First 5 | ForEach-Object { "$($_.TimeCreated)  id $($_.Id)"; ($_.Message -split "`n" | Select-Object -First 8) -join "`n"; '' } }
else { 'None found.' }

Section 'Microsoft Defender detections and blocks mentioning openconnect (last 2 days)'
$defender = Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-Windows Defender/Operational'; StartTime = $since } -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -match 'openconnect' }
if ($defender) { $defender | Select-Object -First 5 | ForEach-Object { "$($_.TimeCreated)  id $($_.Id)"; ($_.Message -split "`n" | Select-Object -First 8) -join "`n"; '' } }
else { 'None found (or not readable without admin rights).' }
try {
    $threats = Get-MpThreatDetection -ErrorAction Stop | Where-Object { $_.Resources -match 'openconnect' }
    if ($threats) { $threats | Select-Object InitialDetectionTime, ThreatID, ActionSuccess, Resources | Format-List | Out-String }
} catch { }

Section 'Other security software (antivirus registered with Windows)'
Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction SilentlyContinue |
    ForEach-Object { $_.displayName }

Section 'Running VPN, security and management programs'
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { '(Run as administrator to see the paths of programs running as SYSTEM.)' }
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match 'vpn|openconnect|forti|powershell|pwsh|defend|sense|crowd|falcon|sentinel|cylance|carbon|sophos|eset|kaspersky|symantec|mcafee|trend|bitdefender|zscaler|netskope|cisco|globalprotect|pangp|wintun' } |
    ForEach-Object { '{0,-6} {1,-28} {2}' -f $_.ProcessId, $_.Name, $(if ($_.ExecutablePath) { $_.ExecutablePath } else { '' }) }

Section 'Scheduled tasks that start a VPN program'
Get-ScheduledTask -ErrorAction SilentlyContinue | ForEach-Object {
    $t = $_
    foreach ($a in @($t.Actions)) {
        $line = "$($a.Execute) $($a.Arguments)"
        if ($line -match 'vpn|openconnect|forti') { '{0}{1}  [{2}]  {3}' -f $t.TaskPath, $t.TaskName, $t.State, $line.Trim() }
    }
}

Section 'Copies of VPN-TUI (and earlier versions)'
foreach ($p in @("$env:ProgramFiles\VPN-TUI\vpn-tui.exe", "$env:ProgramFiles\VPN-TUI\vpn.exe", "$env:ProgramFiles\FortiVpn\vpn.exe", "$env:ProgramFiles\FortiVpn\FortiVpn.ps1", "$env:ProgramData\FortiVpn")) {
    if (Test-Path $p) { '{0}  ({1})' -f $p, (Get-Item $p).LastWriteTime }
}
(Get-Command vpn -All -ErrorAction SilentlyContinue | ForEach-Object { "on PATH: $($_.Source)" })

Section 'VPN-TUI log: last 80 lines (unfiltered)'
$log = Join-Path $env:ProgramData 'VPN-TUI\logs\vpn-tui.log'
if (-not (Test-Path $log)) { $log = Join-Path $env:ProgramData 'FortiVpn\logs\fortivpn.log' }  # earlier versions
if (Test-Path $log) { Get-Content $log -Tail 80 }
else { "Can't read $log." }

if ($Test) {
    Section 'Login test (no tunnel)'
    $settingsFile = Join-Path $env:ProgramData 'VPN-TUI\status\settings.json'
    $s = if (Test-Path $settingsFile) { Get-Content -Raw $settingsFile | ConvertFrom-Json } else { $null }
    $hostField = if ($s) { $s.Host } else { Read-Host 'VPN host (e.g. 103.98.12.50:40443)' }
    $url = if ($hostField -match '^https://') { $hostField } else { "https://$hostField" }
    $user = if ($s) { $s.Username } else { Read-Host 'Username' }
    $ocArgs = @('--protocol=fortinet', '--authenticate', "--user=$user")
    if ($s -and $s.ServerCert) { $ocArgs += "--servercert=$($s.ServerCert)" }
    $ocArgs += $url
    "Running: openconnect $($ocArgs -join ' ')"
    'Type the VPN password when asked. Do not share the COOKIE= line.'
    & $exe @ocArgs
    $code = $LASTEXITCODE
    ''
    'openconnect exit code: {0} (0x{1:X8})' -f $code, $code
    'openconnect itself only exits with 0, 1 or 2; anything else means it was stopped from outside or crashed.'
}
