#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Installs, repairs, updates and removes dist\VPN-TUI.msi on this PC and checks the result.
    For GitHub's throwaway PCs: it replaces and deletes any VPN-TUI here, with its settings.
.PARAMETER Logs
    Where the install logs go.
#>
param([string]$Logs = (Join-Path $env:TEMP 'vpn-tui-msi-logs'), [switch]$ReplaceMyInstall)

$ErrorActionPreference = 'Stop'
trap { Write-Host "::error::$_"; break } # names the failed check on GitHub's run page
if (-not $env:CI -and -not $ReplaceMyInstall) { throw 'This deletes the VPN-TUI on this PC with its settings. It is meant for GitHub Actions.' }

$root = Split-Path -Parent $PSScriptRoot
$msi = Join-Path $root 'dist\VPN-TUI.msi'
$exe = Join-Path $root 'dist\vpn-tui.exe'
$data = Join-Path $env:ProgramData 'VPN-TUI'
$config = Join-Path $data 'config.json'
$legacyData = Join-Path $env:ProgramData 'FortiVpn'
$standard = Join-Path $env:ProgramFiles 'VPN-TUI'
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$other = "$env:COMPUTERNAME\" + @(Get-LocalUser | Where-Object { $_.SID.Value -ne $me.User.Value })[0].Name # someone else, whoever this PC has
New-Item -ItemType Directory -Force -Path $Logs | Out-Null

# Because: text that must be in the log of an install that has to fail, so that it fails for that reason.
function Invoke-Msi([string]$Name, [string]$Arguments, [int]$Expect = 0, [string]$Because) {
    $log = Join-Path $Logs "$Name.log"
    $time = [Diagnostics.Stopwatch]::StartNew()
    $p = Start-Process msiexec.exe -ArgumentList "$Arguments /qn /l*v `"$log`"" -Wait -PassThru
    Write-Host ("{0}: exit {1}, {2:0} s" -f $Name, $p.ExitCode, $time.Elapsed.TotalSeconds)
    Select-String -LiteralPath $log -Pattern 'VPN-TUI\|' | ForEach-Object { Write-Host "    $($_.Line.Trim())" }
    $why = @(Select-String -LiteralPath $log -Pattern 'VPN-TUI\|[^|]*\|(fail|warn)\||Return value 3|\(Error \d+|-- Error \d+' | Select-Object -First 6 | ForEach-Object { $_.Line.Trim() }) -join ' / '
    if ($p.ExitCode -ne $Expect) { throw "$Name ended with $($p.ExitCode), expected $Expect. $why" }
    if ($Because -and -not (Select-String -LiteralPath $log -SimpleMatch $Because -Quiet)) { throw "$Name failed for another reason than '$Because'. $why" }
}
function Assert([bool]$Ok, [string]$What) {
    if (-not $Ok) { throw "FAILED: $What" }
    Write-Host "  ok: $What"
}
function Get-Task { Get-ScheduledTask -TaskName 'VPN-TUI' -TaskPath '\' -ErrorAction SilentlyContinue }
function Get-MachinePath { @([Environment]::GetEnvironmentVariable('Path', 'Machine') -split ';' | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') }) }
function Get-TrayStart { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run').'VPN-TUI Tray' }
function Get-Entries { @(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' | Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -eq 'VPN-TUI' }) }
function Get-Config { Get-Content -Raw -LiteralPath $config | ConvertFrom-Json }
function Assert-Installed([string]$Dir) {
    foreach ($f in 'vpn-tui.exe', 'vpn.exe', 'vpn-tray.exe') { Assert (Test-Path "$Dir\$f") "$f is in $Dir" }
    Assert ((Get-FileHash "$Dir\vpn-tui.exe").Hash -eq (Get-FileHash $exe).Hash) 'it is this build'
    Assert ((Get-FileHash "$Dir\vpn.exe").Hash -eq (Get-FileHash $exe).Hash) 'the vpn command is this build'
    Assert ((Get-Task).Actions[0].Execute.Trim('"') -eq "$Dir\vpn-tui.exe") 'the startup task runs it'
    Assert ((Get-Task).State -eq 'Running') 'the service is running'
    Assert (@(Get-MachinePath | Where-Object { $_ -eq $Dir }).Count -eq 1) 'it is on PATH once'
    Assert ((Get-TrayStart) -eq "`"$Dir\vpn-tray.exe`"") 'the tray icon starts at sign-in'
    Assert (Test-Path "$env:ProgramData\Microsoft\Windows\Start Menu\Programs\VPN-TUI.lnk") 'it is in the Start menu'
    Assert (@(Get-Entries).Count -eq 1) 'it is in Installed apps once'
    Assert (@(Get-Entries)[0].Publisher -eq 'Sarvada Technology Pvt Ltd') 'its publisher is the company'
    Assert (-not (Test-Path "$env:ProgramData\VPN-TUI-install-*")) 'no temporary folder is left'
}
function Assert-Gone([string]$Dir) {
    Assert (-not (Test-Path $Dir)) "$Dir is gone$(if (Test-Path $Dir) { " (left in it: $((Get-ChildItem $Dir -Force).Name -join ', '))" })"
    Assert (-not (Get-Task)) 'the startup task is gone'
    Assert ((Get-MachinePath) -notcontains $Dir) 'it is off PATH'
    Assert (-not (Get-TrayStart)) 'the tray icon no longer starts'
    Assert (@(Get-Entries).Count -eq 0) 'it is not in Installed apps'
    Assert (-not (Test-Path 'HKLM:\SOFTWARE\VPN-TUI')) 'its registry key is gone'
    Assert (-not (Get-Process vpn-tui, vpn-tray -ErrorAction SilentlyContinue)) 'nothing is still running'
    Assert (-not (Test-Path "$env:ProgramData\VPN-TUI-install-*")) 'no temporary folder is left'
}

Write-Host "`n== Refused: a folder any user could change, and an unknown owner"
New-Item -ItemType Directory -Force 'C:\VpnOpen' | Out-Null # inherits "Authenticated Users may modify"
Invoke-Msi 'refused-folder' "/i `"$msi`" INSTALLFOLDER=C:\VpnOpen\VPN" 1603 'could swap the program'
Assert-Gone 'C:\VpnOpen\VPN'
Assert (-not (Test-Path $data)) 'no settings folder is left'
Invoke-Msi 'refused-owner' "/i `"$msi`" OWNER=nobody-by-this-name" 1603 "doesn't know this account"
Assert-Gone $standard

Write-Host "`n== New install over FortiVpn, downloading OpenConnect"
New-Item -ItemType Directory -Force $legacyData | Out-Null
'{ "Host": "vpn.invalid", "Username": "old-user", "TrustedNetworks": ["Office"] }' | Set-Content -Encoding ascii "$legacyData\config.json"
Invoke-Msi 'install' "/i `"$msi`" OWNER=`"$($me.Name)`""
Assert-Installed $standard
$c = Get-Config
Assert ($c.Host -eq 'vpn.invalid' -and $c.Username -eq 'old-user' -and $c.TrustedNetworks[0] -eq 'Office') "FortiVpn's settings were moved"
Assert ($c.OwnerSid -eq $me.User.Value) 'OWNER may use the VPN'
Assert (-not (Test-Path $legacyData)) "FortiVpn's folder is gone"
# A download that fails is a warning, not a failed install, so say which one it was.
if (Test-Path "$env:ProgramFiles\OpenConnect\openconnect.exe") { Assert ([bool]$c.OpenConnectExe) 'OpenConnect is installed' }
else { Write-Host '::warning::OpenConnect was not installed (see the install log); the rest of the test needs it.'; throw 'OpenConnect was not installed.' }

Write-Host "`n== Repair"
$tray = @(Get-Process vpn-tray -ErrorAction SilentlyContinue)
if ($tray) { $tray | Stop-Process -Force; $tray | Wait-Process -Timeout 20 }
for ($i = 1; Test-Path "$standard\vpn-tray.exe"; $i++) { # Windows keeps the file locked for a moment after the program has ended
    try { Remove-Item "$standard\vpn-tray.exe" -Force -ErrorAction Stop }
    catch { if ($i -ge 40) { throw "$_ Running: $(@(Get-Process vpn-tray -ErrorAction SilentlyContinue).Count)" }; Start-Sleep -Milliseconds 250 }
}
Unregister-ScheduledTask -TaskName 'VPN-TUI' -Confirm:$false
Invoke-Msi 'repair' "/i `"$msi`" REINSTALL=ALL"
Assert-Installed $standard
Assert ((Get-Config).Username -eq 'old-user') 'the settings are kept'

Write-Host "`n== Uninstall, keeping the settings"
Invoke-Msi 'uninstall-keep' "/x `"$msi`""
Assert-Gone $standard
Assert ((Get-Config).Username -eq 'old-user') 'the settings are kept'

Write-Host "`n== Update over a Setup install in a custom folder"
$custom = 'C:\VpnApps\My VPN'
New-Item -ItemType Directory -Force 'C:\VpnApps' | Out-Null
& icacls.exe 'C:\VpnApps' /setowner '*S-1-5-32-544' /Q | Out-Null
& icacls.exe 'C:\VpnApps' /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' /Q | Out-Null
& $exe setup --dir $custom
if ($LASTEXITCODE -ne 0) { throw "Setup failed ($LASTEXITCODE)" }
# Stand in for an older build: different content, still a working program.
Get-ScheduledTask -TaskName 'VPN-TUI' | Stop-ScheduledTask
Get-Process vpn-tui, vpn, vpn-tray -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 2
Remove-Item "$custom\vpn.exe" -Force
[IO.File]::AppendAllText("$custom\vpn-tui.exe", 'older')
New-Item -ItemType HardLink -Path "$custom\vpn.exe" -Target "$custom\vpn-tui.exe" | Out-Null
Start-ScheduledTask -TaskName 'VPN-TUI'
Start-Sleep 5
$before = [ordered]@{ exe = (Get-FileHash "$custom\vpn-tui.exe").Hash; config = (Get-FileHash $config).Hash; path = (Get-MachinePath) -join ';'; tray = Get-TrayStart; task = (Get-Task).Actions[0].Execute; link = (Get-FileHash "$custom\vpn.exe").Hash }

Write-Host "`n== It fails on purpose: the old setup must come back"
Invoke-Msi 'rollback' "/i `"$msi`" FAILTEST=1 OWNER=`"$other`"" 1603 'Stopped on purpose'
$after = [ordered]@{ exe = (Get-FileHash "$custom\vpn-tui.exe").Hash; config = (Get-FileHash $config).Hash; path = (Get-MachinePath) -join ';'; tray = Get-TrayStart; task = (Get-Task).Actions[0].Execute; link = (Get-FileHash "$custom\vpn.exe").Hash }
foreach ($k in $before.Keys) { Assert ($before[$k] -eq $after[$k]) "$k is as before" }
Assert ((Get-Task).State -eq 'Running') 'the service is running again'
Assert (@(Get-Entries).Count -eq 0) 'it is not in Installed apps'
Assert (-not (Test-Path "$env:ProgramData\VPN-TUI-install-*")) 'no temporary folder is left'

Write-Host "`n== The update itself"
Invoke-Msi 'update' "/i `"$msi`" OWNER=`"$other`""
Assert-Installed $custom
Assert ((Get-Config).OwnerSid -eq $me.User.Value) 'an update does not change who may use the VPN'
Assert ((Get-Config).InstallDir -eq $custom) 'it stayed in its folder'
& "$custom\vpn-tui.exe" setup --dir "$env:ProgramFiles\Elsewhere"
Assert ($LASTEXITCODE -ne 0) 'Setup refuses to move an MSI install'

Write-Host "`n== Uninstall, deleting the settings"
Invoke-Msi 'uninstall-delete' "/x `"$msi`" DELETESETTINGS=1"
Assert-Gone $custom
Assert (-not (Test-Path $data)) 'the settings are gone'
Write-Host "`nAll MSI checks passed." -ForegroundColor Green
if ($env:CI) { Write-Host '::notice::All MSI checks passed.' }
exit 0 # not the exit code of the Setup that had to refuse
