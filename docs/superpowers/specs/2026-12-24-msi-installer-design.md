# MSI installer: design

Status: approved and built. The real-PC checks near the end are still open.

## Why

One `VPN-TUI.msi` to hand out: double-click it, or install it silently, instead of running the
exe and going through Setup. Each tagged release publishes it.

## Goals

- Installs the app, the tray icon, the `vpn` command, the VPN service and OpenConnect.
- Shows a scrolling log of the download and install, and the logo on every screen.
- Handles PCs that already have VPN-TUI or FortiVpn, keeping settings and the saved password.
- GitHub builds and tests the MSI; tags publish it next to `vpn-tui.exe`.

Not goals: shared PCs with several VPN users, automatic updates, signing (until there is a
certificate), changing how the VPN itself works.

## Approaches

1. **MSI with our own window inside it (chosen).** One file, a scrolling log, normal silent
   installs. More work, and one more unsigned component that antivirus could question.
2. **MSI with the standard dialogs.** Less work, but only one changing status line. This is the
   fallback if the window causes antivirus trouble.
3. **A setup.exe around the MSI.** Easy to give a log, but it isn't the single MSI asked for.

OpenConnect is downloaded rather than bundled, as asked. That also avoids redistributing
`wintun.dll`, whose terms couldn't be confirmed.

## What the person sees

- **Welcome:** what was found and what will happen, and the install folder. The folder can be
  changed only for a new install.
- **Progress:** a bar, the scrolling log, "Copy log" and "Cancel".
- **Finish:** the result, anything that needs attention, and an "Open VPN-TUI" tick box.
- **Same version already installed:** Repair or Uninstall. Uninstall keeps the settings unless
  the box to delete them is ticked. Uninstalling from Installed apps shows Windows' own short
  prompt instead and keeps the settings.

`msiexec /i VPN-TUI.msi /qn /l*v install.log` shows no window; the same steps go to the log.

## Existing installs

| Found | Result |
|---|---|
| Installed by Setup | Updated in its current folder, including a custom one; listed in Installed apps |
| Older MSI version | Replaced; one entry in Installed apps |
| Same MSI version | Repair or Uninstall |
| Newer MSI version | Stops and says so |
| FortiVpn | Settings moved; its program, task and PATH entry removed |
| OpenConnect | Kept, whatever its version; no download |

- Settings, the saved password and `OwnerSid` are kept. An update never changes the owner.
- The VPN drops during the update and reconnects if it was connected. Welcome says so.
- The tray icon and open VPN-TUI windows are closed; the tray icon is started again.
- If the update fails, the previous files, startup task, PATH and settings are restored and the
  service restarted. FortiVpn files are removed only after everything else has succeeded.
- Setup installs don't record an MSI version, so they are always treated as older.

## Who can use the VPN (new installs only)

Assumes one person per PC.

- Double-click: the person who started the installer, even if someone else's admin account
  approved the UAC prompt.
- Silent: the signed-in person; if nobody is signed in, the first person to sign in.
- `OWNER=DOMAIN\name` on the command line overrides both.

## OpenConnect

1. Skip if found.
2. Download v9.21 from the existing GitLab link to the admin-only downloads folder.
3. Compare with a SHA-256 stored in the source. This replaces today's approval question in the MSI.
4. Install silently, then save its path.

If the download fails or the SHA-256 differs, OpenConnect isn't installed, the rest finishes, and
Finish (or the log) says to retry with Setup, `o`. Uninstalling VPN-TUI leaves OpenConnect.

## How it is built

- WiX 5.0.2, pinned. It has no fee, but its security fixes ended on 2026-02-05. WiX 7 is the
  supported version and charges a maintenance fee for revenue-generating use above a threshold.
- The MSI owns the program files and the Installed apps entry. The existing TypeScript code does
  the rest through hidden `vpn-tui.exe` commands run with admin rights, so there is one copy of
  that logic. Those commands print one line per step, which the installer passes to its window.
- The window and the piece passing on log lines are C#, like the tray icon.
- In an MSI install, Setup's `a` only repairs, and uninstalling from the app starts the MSI's
  uninstall, so the two can't disagree.
- `build.ps1` builds the MSI after the exe and signs both if given a certificate.
- `package.json` is the only place for the version: 1.3.0 for the first MSI release.

## GitHub workflow (`.github/workflows/build.yml`)

Build job, added to today's steps:

1. On a tag, fail early if it isn't `v` + the `package.json` version. (v1.2.0 shipped an exe that
   reports 1.1.0.)
2. Install the pinned WiX version.
3. Build `dist/VPN-TUI.msi` with the exe from the same run.
4. Test it on the runner, silently: new install, repair, update over a Setup install in a custom
   folder, uninstall keeping settings. Check files, startup task, PATH, settings and owner.
5. Write `VPN-TUI.msi.sha256`, and upload the MSI and checksum with the exe. Upload the install
   logs when a test fails.

Step 4 is its own job on a clean runner, using the MSI from the build job. The release job waits
for both, so an MSI that fails its tests isn't published, and it adds the MSI and its checksum to
the release.

Also run on pushes to `development`; today only main, master, tags and pull requests build.

## Checks that need a real PC

The window and logo at normal and high scaling, UAC with a separate admin account, Bitdefender's
reaction, the tray icon after install and at sign-in, reconnecting after an update, and putting
the old version back after a forced failure.

## Left to the builder

File layout, the names of the hidden commands, and the exact wording and size of the window.
