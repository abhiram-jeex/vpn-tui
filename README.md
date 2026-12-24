# VPN-TUI

`vpn-tui.exe` (command: `vpn`) connects a Windows PC to a Fortinet SSL VPN through OpenConnect and keeps it connected from boot. It has a full-screen terminal UI for setup, settings, status and logs, plus quick commands. Day-to-day use needs no admin rights; only setup and uninstall ask for them. It replaces `FortiVpn.ps1` and keeps its settings and saved password.

Made by Sarvada Technology Pvt Ltd. © 2026 Sarvada Technology Pvt Ltd.

Design and details: [PLAN.md](PLAN.md).

## Build

You need [Bun](https://bun.sh) 1.3.14 or later, on the build machine only:

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"   # once, then open a new terminal
.\build.ps1                                    # bun install, bun test, then dist\vpn-tui.exe and dist\VPN-TUI.msi
```

`.\build.ps1 -SkipTests` builds without running the tests; `-SkipMsi` leaves out the MSI, which needs a .NET SDK (8 or later). The logo in `assets\logo.png` becomes the exe's icon (`assets\icon.ico`) and the block-character logo on the Dashboard (`src\ui\logo-art.ts`); after changing it, run `bun run icon` to rebuild both.

## Install with VPN-TUI.msi

Double-click `VPN-TUI.msi`, choose the folder and approve the UAC prompt. The window shows a log of every step. It installs the app, the tray icon, the `vpn` command, the Start menu entry and the VPN service. If OpenConnect is missing, it downloads it, checks its SHA-256 against the one stored in the app, and installs it. If that download fails, the rest is still installed; Setup → **o** tries again. Then enter your VPN settings (step 2 below).

- **Already installed?** The MSI updates VPN-TUI in the folder it's in, whether Setup or an older MSI put it there, and replaces FortiVpn. Settings, saved password and who may use the VPN stay as they are. The VPN disconnects meanwhile. If the update fails, the old version is put back.
- **Repair or uninstall:** run the same MSI again, or use Installed apps in Windows (which keeps the settings). Setup → **a** repairs an MSI install; a newer `vpn-tui.exe` can't update it, only a newer MSI can.
- **Silent:** `msiexec /i VPN-TUI.msi /qn /l*v install.log`. Options: `INSTALLFOLDER="D:\Apps\VPN-TUI"` and `OWNER="DOMAIN\name"` (who may use the VPN without admin rights; otherwise the first person signed in), both for new installs only. Uninstall: `msiexec /x VPN-TUI.msi /qn`, with `DELETESETTINGS=1` to delete the settings too.

## Install with vpn-tui.exe

Run `.\dist\vpn-tui.exe` from any terminal; no admin terminal is needed.

1. Press **2** (Setup), then **a**. It asks for the install folder (Enter keeps `C:\Program Files\VPN-TUI`; from the command line: `vpn setup --dir D:\Apps\VPN-TUI`), then approve the UAC prompt. Setup carries on in the same window (a hidden elevated helper does the work; its progress and questions show up here) and does only what's missing:
   - prepares `C:\ProgramData\VPN-TUI` so your Windows account can use the VPN without admin rights (settings from an earlier `C:\ProgramData\FortiVpn` move here, password included);
   - copies `vpn-tui.exe` to `C:\Program Files\VPN-TUI`, adds `vpn.exe` there as a hard link to it (the `vpn` command), and adds that folder to the system PATH;
   - installs the tray icon (`vpn-tray.exe`), which starts when you sign in;
   - downloads and installs the OpenConnect project's command-line client (after you approve its hash; the installer isn't signed);
   - removes earlier versions (`C:\Program Files\FortiVpn`, the old `FortiVpn` startup task);
   - registers the startup task and starts the VPN service.
2. Press **3** (Settings), enter the host, port (empty means 443), username and password, then **Test & save** (`Ctrl+S`). It reads the gateway certificate, asks whether to pin it, tests the login without making a tunnel, saves, and offers to connect.

Open a new terminal afterwards and `vpn` works from anywhere. The account that ran setup is the one that can use it without admin rights; run setup from another account to hand it over.

**Upgrading:** run the new `vpn-tui.exe`, then Setup → **a**. It replaces the installed copy, moves an install in `C:\Program Files\FortiVpn` (including the PowerShell version) to `C:\Program Files\VPN-TUI`, keeps `config.json` (so the saved password still works) and restarts the service.

**Uninstall:** Setup → **u** (or `vpn uninstall`). You choose whether to keep the settings. OpenConnect stays installed; to remove it, run `Uninstall OpenConnect.exe` in `C:\Program Files\OpenConnect`.

## Commands

| Command | Does | Admin? |
|---|---|---|
| `vpn` | Opens the TUI | no |
| `vpn status` | Status, gateway, user, tunnel IP, uptime, service state | no |
| `vpn on` (`start`, `connect`, `restart`) | Connects (or reconnects), waits up to 30 s and reports the result | no |
| `vpn off` (`stop`, `disconnect`) | Disconnects | no |
| `vpn logs [-f]` | Last 40 log lines, or follow live | no |
| `vpn setup [--dir <folder>]` | Installs, updates or repairs, in this window (one UAC prompt); `--dir` installs to (or moves to) that folder | yes |
| `vpn setup --openconnect` | Only (re)installs OpenConnect | yes |
| `vpn uninstall` | Removes it, in this window (one UAC prompt) | yes |
| `vpn run` | The VPN service (the startup task runs this as SYSTEM) | SYSTEM |
| `vpn help` | Usage | no |

## How it works without admin rights

The startup task (`VPN-TUI`) runs `vpn-tui.exe run` as SYSTEM at boot. That service owns the tunnel and does the privileged work. The app, running as you, reads what the service publishes and sends it requests:

| Folder in `C:\ProgramData\VPN-TUI` | You can | Holds |
|---|---|---|
| (the folder itself) | nothing | `config.json` with the DPAPI-encrypted password |
| `status\` | read | `state.json` (what the service is doing), `settings.json` (settings without the password) |
| `logs\` | read | `vpn-tui.log` |
| `requests\` | read and write | requests to the service (connect, disconnect, save settings, test login) and its answers |

A new password is encrypted with DPAPI before it's written as a request; the service checks every request. It only runs an `openconnect.exe` from `C:\Program Files`, which only administrators can change.

## TUI keys

| Where | Keys |
|---|---|
| Everywhere | `1`–`4` screens, `q` quit; drag with the mouse to select text and `Ctrl+C` copies it (with nothing selected, `Ctrl+C` twice quits) |
| Dashboard | `c` connect, `d` disconnect, `r` reconnect, `e` Settings |
| Setup | `a` run setup, `o` install OpenConnect, `u` uninstall (these three show a UAC prompt, then carry on here), `p` path to an existing `openconnect.exe` under Program Files, `r` refresh |
| Settings | `↑`/`↓`/`Tab` move, `Enter` edit or press, `Esc` stop editing, `Ctrl+V` or `Shift+Insert` paste from the clipboard, `Ctrl+U` clear field, `Ctrl+S` Test & save; `Space` toggles DTLS and **Other VPNs** (pause or not); **Reset certificate** reviews and re-pins the gateway's certificate |
| Logs | `↑`/`↓`, `PgUp`/`PgDn`, `Home`/`g` top, `End`/`G` bottom and follow, `f` toggle follow |
| Dialogs | `y`/`n`, `←`/`→`, `Enter`, `Esc` |

Use Windows Terminal for the best rendering. Its own paste (`Ctrl+V`, right-click) also works in every text field.

## Tray icon

The logo next to the clock has a dot for the VPN's status: green connected, yellow connecting or retrying, red needs attention, grey disconnected or paused. Hover for the status and tunnel IP, double-click to open the app, right-click to connect, disconnect or reconnect. A notification appears when the VPN drops for more than 10 seconds, needs attention, or is back afterwards.

**Exit tray icon** only closes the icon; the VPN keeps running, and the icon is back at the next sign-in. Windows 11 may put it behind the `^` arrow at first: drag it out to keep it visible.

## Behaviour worth knowing

- **Another VPN connected** (WireGuard, OpenVPN, FortiClient, Cisco, GlobalProtect, a Windows VPN connection, …): this VPN pauses ("Paused (other VPN)") and reconnects by itself when the other one disconnects. Mesh networks such as Tailscale and ZeroTier don't count. To stay connected alongside other VPNs, turn off **Other VPNs** in Settings (it applies straight away); if both VPNs route the same addresses, one of them may stop reaching them.
- **"DTLS handshake failed"** in the log: DTLS is an optional faster UDP channel; when it can't be set up, the VPN keeps working over TLS and retries DTLS about every minute. Turn DTLS off in Settings to stop that.
- **"Server certificate verify failed: signer not found"** is normal with a self-signed FortiGate certificate: the pinned certificate is accepted right after it.
- **Network**: the Dashboard shows the network you're on (the Wi-Fi name, or the name Windows gives an Ethernet network) and whether it's trusted. In Settings, **Network** trusts or untrusts the current one and **Trusted** edits the list.
- **Certificate changed**: if the gateway presents a different certificate than the pinned one, then on a **trusted network** the new certificate is pinned automatically (once, logged) and the VPN reconnects. Anywhere else the VPN stops and the Dashboard says so; Settings → **Reset certificate** shows the new certificate, so you can check its SHA-256 with IT before pinning it. Only trust networks you control: anyone can give a Wi-Fi network the same name.
- **"openconnect was stopped unexpectedly"**: something outside the app ended openconnect (usually security software that blocks the unsigned `openconnect.exe`) or it crashed. `scripts\diagnose-openconnect.ps1 -Test` collects the details.

## Install folder

The startup task runs `vpn-tui.exe` as SYSTEM, so its folder must be one only administrators can change. Setup checks that and refuses folders inside user profiles, Windows or ProgramData, on removable or network drives, or below a folder a normal user owns or may delete (they could rename it and swap the program). Outside Program Files, setup makes Administrators the folder's owner and lets other users only read and run it. Choosing a different folder later moves the installation there.

## Distributing to other PCs

Windows shows **"Windows protected your PC"** (SmartScreen) for an unsigned exe or MSI that arrived by browser, email or chat download. Options:

- **Sign it** (the real fix): with a code-signing certificate, build with `.\build.ps1 -CertificateThumbprint <thumbprint>` (or `-PfxPath cert.pfx`). Windows then shows your publisher name; the warning goes away once the certificate has reputation with SmartScreen. Microsoft's Trusted Signing (Azure) is the cheapest route; a company that has its own code-signing certificate can use that.
- **Until then**: copy `vpn-tui.exe` by USB stick or a network share, or remove the download mark before running it: `Unblock-File .\vpn-tui.exe`. SmartScreen only checks files marked as downloaded.

**OpenConnect-GUI won't work.** Version 1.6.2 ships only the graphical `openconnect-gui.exe`, not the command-line `openconnect.exe` this app runs; Setup says so and installs the command-line client instead.

## Files

| Path | What |
|---|---|
| `C:\Program Files\VPN-TUI\vpn-tui.exe` | Installed copy; `vpn.exe` next to it is the same file (hard link) for the `vpn` command; the folder is on the system PATH |
| `C:\Program Files\VPN-TUI\vpn-tray.exe` | The tray icon, started at sign-in through `HKLM\Software\Microsoft\Windows\CurrentVersion\Run` |
| `C:\Program Files\OpenConnect\` | `openconnect.exe` (command-line client), `wintun.dll`, `vpnc-script-win.js` |
| `C:\ProgramData\VPN-TUI\config.json` | Settings and trusted networks; the password is DPAPI-encrypted (SYSTEM + Administrators only) |
| `C:\ProgramData\VPN-TUI\status\` | `state.json` (incl. the current network), `settings.json` (readable by the VPN's user) |
| `C:\ProgramData\VPN-TUI\logs\vpn-tui.log` | Log, rotated at 5 MB, 3 old files kept |

## Development

```powershell
bun install
bun test             # unit tests, UI tests (headless renderer), Windows checks
bun run typecheck
bun run dev          # run from source
```

Layout: `src/core` holds the logic (`runner.ts` the service, `client.ts` what the app does as the user, `admin.ts` setup and uninstall, `queue.ts` the requests between them, plus config, DPAPI, OpenConnect and the Scheduled Task), `src/ui` the OpenTUI/React screens, `src/cli.ts` the quick commands, `src/main.tsx` the entry point. `tray/` is the tray icon (C#, built with the compiler that comes with Windows: `bun run build:tray`). `installer/` is the MSI (`bun run build:msi`): `Product` the WiX package, `Window` its window, `Actions` its elevated steps, which run `src/core/msi.ts`.

**Releases:** change `version` in `package.json`, commit, then push a tag with the same number (`v1.3.0`). GitHub builds the exe and the MSI, installs, updates and removes the MSI on a clean PC (`scripts\test-msi.ps1`), and publishes both if that passes. For a new OpenConnect version, change `OC_VERSION` and `OC_INSTALLER_SHA256` in `src/core/paths.ts` together.
