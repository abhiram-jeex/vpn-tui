# FortiVPN TUI: plan

This replaces `FortiVpn.ps1` with **`vpn.exe`**, a single Windows program with a full-screen terminal UI built on [OpenTUI](https://opentui.com). It connects to a Fortinet SSL VPN through OpenConnect and handles everything: installing OpenConnect, setup, settings, connecting, status and logs.

---

## 1. Goals

| Goal | How it's met |
|---|---|
| One program for everything | `vpn` opens the TUI; `vpn on/off/status/logs` are quick commands |
| No admin rights day to day | Only setup and uninstall need them (one UAC prompt); the SYSTEM service does the privileged work for the installing user |
| Always-on VPN from boot | A Scheduled Task runs `vpn.exe run` (the service) as SYSTEM at startup |
| Setup handled in the app | Setup screen installs OpenConnect, registers the task and adds `vpn` to PATH |
| Settings handled in the app | Settings screen: host, port, username, masked password, certificate pin, test login |
| No re-entry when upgrading | Same config file, field names and password encryption as the PowerShell version |
| Safe with passwords | DPAPI encryption, admin-only folder, password sent to OpenConnect on stdin |
| Doesn't lock the account | Stops retrying after 3 logins the gateway rejected (an unreachable gateway doesn't count) |

**Out of scope:** MFA/FortiToken/SAML logins (unattended runs can't answer a prompt), IPsec mode, non-Windows platforms.

---

## 2. Technology

| Part | Choice | Why |
|---|---|---|
| Language | TypeScript | OpenTUI is a TypeScript library |
| Runtime | **Bun** (1.3.14 or later) | OpenTUI's main runtime; `bun build --compile` produces one `.exe` with OpenTUI's native library embedded |
| UI | `@opentui/react` + `@opentui/core` (0.9.x), React 19.2 or later | Component model, hooks for keyboard and terminal size |
| VPN client | `openconnect.exe` from the **OpenConnect project's Windows installer** (`openconnect-installer-MinGW64-GnuTLS.exe`, GitLab CI build of the v9.21 release) | The command-line client; includes Wintun and `vpnc-script-win.js`. OpenConnect-GUI 1.6.2 ships only the graphical `openconnect-gui.exe`, which can't run unattended |
| Windows APIs | PowerShell (`-Command`, script as plain text; data and secrets on stdin) called from the app | DPAPI, Scheduled Tasks, adapters, registry, without native bindings |

Bun is needed only to **build** `vpn.exe`. The machine running it needs nothing extra.

---

## 3. How it fits together

```
                ┌──────────────────────── vpn.exe ─────────────────────────┐
 you ──►  vpn   │  TUI (OpenTUI/React)    CLI (on/off/status/logs)         │
                │          │                       │                       │
                │          └────────► core/actions ◄┘                      │
                │                       │                                  │
                │   config · secret · openconnect · cert · system · state  │
                └───────────────────────┬───────────────────────────────────┘
                                        │ PowerShell / icacls / taskkill
 Windows boot ─► Scheduled Task "FortiVpn" (SYSTEM) ─► vpn.exe run ─► openconnect.exe ─► FortiGate
                                        │
                     C:\ProgramData\FortiVpn\  config.json · state.json · logs\
```

- **The TUI and CLI run as the user, without admin rights, and never hold the tunnel.** They read `status\state.json`, `status\settings.json` and the log, and send requests (connect, disconnect, save settings, test login, set the OpenConnect path) through `requests\`.
- **The service (`vpn.exe run`) owns the tunnel.** It runs as SYSTEM, starts `openconnect.exe`, reconnects, writes its progress (with a heartbeat every 5 s) and answers requests. It keeps running while idle (not configured, disconnected, logins rejected) so requests always have someone to answer them.
- **Setup and uninstall** need admin rights. Without them the app shows one UAC prompt and starts a hidden elevated helper (`vpn setup --session <dir> --parent <pid> --owner <SID>`). The helper's progress and questions come back through `<temp>\vpn-tui-<uuid>\events.jsonl` and the answers through `answers\<n>.json`, so everything stays in the window you're in. The user's SID makes that user the owner.

---

## 4. Files on disk

| Path | What it is |
|---|---|
| `C:\Program Files\VPN-TUI\vpn.exe` | Installed copy; the task runs this. Folder is added to the system PATH. (Earlier versions used `C:\Program Files\FortiVpn`; setup removes it.) |
| `C:\Program Files\OpenConnect\` | `openconnect.exe`, `wintun.dll`, `vpnc-script-win.js` |
| `C:\ProgramData\FortiVpn\config.json` | Settings (SYSTEM + Administrators only); `OwnerSid` names the account allowed to use the VPN without admin rights |
| `C:\ProgramData\FortiVpn\status\state.json` | What the service is doing right now (owner may read) |
| `C:\ProgramData\FortiVpn\status\settings.json` | The settings without the password (owner may read) |
| `C:\ProgramData\FortiVpn\requests\` | Requests to the service and its answers (owner may read and write) |
| `C:\ProgramData\FortiVpn\runner.pid` | Stops two runners from running at once |
| `C:\ProgramData\FortiVpn\logs\fortivpn.log` | Log, rotated at 5 MB, 3 old files kept (owner may read) |

### config.json (unchanged from the PowerShell version)

```json
{
  "Host": "https://vpn.company.com:10443/realm",
  "Username": "alice",
  "Password": "<DPAPI machine-scope, base64>",
  "ServerCert": "pin-sha256:…  (or empty)",
  "OpenConnectExe": "C:\\Program Files\\OpenConnect\\openconnect.exe",
  "VpncScript": "C:\\Program Files\\OpenConnect\\vpnc-script-win.js",
  "OwnerSid": "S-1-12-1-…  (the account that may use the VPN without admin rights; new)"
}
```

The reader strips the UTF-8 BOM that PowerShell 5.1 writes.

### state.json (new)

`phase` is one of `starting`, `waiting-network`, `connecting`, `connected`, `reconnecting`, `auth-failed`, `not-configured`, `error`, `stopped`. It also holds `message`, `since`, `gateway`, `user`, `ip`, `ocPid`, `nextRetryAt` and `authFailures`.

---

## 5. Project layout

```
fortivpn-tui/
├─ package.json          scripts: dev, build, test
├─ tsconfig.json         jsx: react-jsx, jsxImportSource: @opentui/react
├─ build.ps1             bun install + bun build --compile → dist\vpn.exe
├─ README.md
├─ PLAN.md               this file
├─ src/
│  ├─ main.tsx           entry: argument parsing, admin check, CLI or TUI
│  ├─ cli.ts             vpn status / on / off / logs / help
│  ├─ core/
│  │  ├─ paths.ts        all paths, URLs, task name, DPAPI entropy
│  │  ├─ proc.ts         spawn helpers, PowerShell runner, line reader, pid checks
│  │  ├─ log.ts          log file with rotation, tail
│  │  ├─ config.ts       read/write config, folder ACL, host/URL parsing
│  │  ├─ secret.ts       DPAPI encrypt/decrypt through PowerShell
│  │  ├─ openconnect.ts  find/install OpenConnect, build arguments, run, test login, cert pin
│  │  ├─ cert.ts         read the gateway certificate over TLS
│  │  ├─ system.ts       Scheduled Task, PATH, one-call system snapshot
│  │  ├─ state.ts        runner state file
│  │  ├─ runner.ts       the connection loop (vpn run)
│  │  ├─ actions.ts      status, connect, disconnect, setup steps, uninstall
│  │  └─ elevate.ts      admin check, relaunch with UAC
│  └─ ui/
│     ├─ app.tsx         renderer, layout, key routing, dialogs, polling
│     ├─ theme.ts        colours
│     ├─ textedit.ts     pure text-field editing logic (unit-tested)
│     ├─ components.tsx  TextField, Dialog, Header, Footer, StatusBadge
│     └─ screens/
│        ├─ dashboard.tsx
│        ├─ setup.tsx
│        ├─ settings.tsx
│        └─ logs.tsx
└─ test/                 bun test: parsing, arguments, editing, log rotation, state
```

---

## 6. Commands

| Command | Does |
|---|---|
| `vpn` | Opens the TUI |
| `vpn status` | Prints status, gateway, user, tunnel IP, uptime, service state |
| `vpn on` (`start`, `connect`, `restart`) | Asks the service to (re)connect, waits up to ~30 s and reports the result |
| `vpn off` (`stop`, `disconnect`) | Asks the service to disconnect |
| `vpn logs [-f]` | Last 40 log lines, or follow live |
| `vpn setup [--openconnect]` | Install, update or repair (or only install OpenConnect); admin |
| `vpn uninstall` | Remove it; admin |
| `vpn run` | The service (used by the task, runs as SYSTEM) |
| `vpn help` | Usage |

**Admin rights:** only `setup` and `uninstall` need them. Without them they show one UAC prompt and carry on in the same window, with a hidden elevated helper doing the work (see section 3).

---

## 7. The TUI

### Layout

```
╭ FortiVPN ─ 1 Dashboard  2 Setup  3 Settings  4 Logs ───────── ● Connected ╮
│                                                                           │
│   (active screen, or a dialog)                                            │
│                                                                           │
╰───────────────────────────────────────────────────────────────────────────╯
 c connect  d disconnect  r reconnect   1-4 screens  q quit   ⠋ Testing login…
```

- **Header:** screen tabs and a coloured status badge (green connected, yellow connecting/reconnecting/waiting, red error or login rejected, grey disconnected, cyan not set up).
- **Footer:** key hints for the current screen, a spinner and progress text while a task runs, and the last notification.
- **Dialogs** replace the screen body. They have Yes/No buttons, `y`/`n`/`Enter`/`Esc`, and a tone (info, warn, danger).

### Key routing

1. An open dialog gets the key first.
2. While a task is running, keys are ignored (except `Ctrl+C`).
3. The active screen's handler gets the key next and returns `true` if it used it.
4. Global keys: `1`–`4` switch screens, `q`/`Ctrl+C` quit (destroys the renderer, restores the terminal).

Typing in a text field is consumed by the screen, so `q` and the digits don't trigger global actions while you're editing.

### Screen 1: Dashboard

- **Connection card:** status and detail, gateway, username, tunnel IP, connected-for time, OpenConnect PID, task state, retry countdown, login-failure count.
- **Recent activity:** the last log lines that fit, colour-coded.
- **Keys:** `c` connect, `d` disconnect, `r` reconnect, `e` go to Settings.
- Banners point to Setup or Settings when either is missing.
- Refreshes every 3 seconds (one PowerShell call per refresh).

### Screen 2: Setup

A checklist, each item ✔ / ✖ / ! with detail:

1. Data folder exists and is locked down
2. `vpn.exe` installed in Program Files (and whether this copy is the installed one)
3. OpenConnect found: path, version, Wintun present, vpnc-script present
4. Startup task registered and pointing at the installed `vpn.exe run` (flags an old PowerShell-based task)
5. `vpn` on the system PATH
6. Old PowerShell files present (removed during setup)
7. Settings entered

**Keys:**
- `a`: **run setup**, doing only the missing steps in order: data folder → copy `vpn.exe` → OpenConnect (download flow if missing) → save OpenConnect path → register task → add to PATH. Opens Settings afterwards if nothing is configured yet.
- `o`: download and install OpenConnect (or reinstall).
- `p`: type the path to an existing `openconnect.exe`.
- `u`: uninstall (two confirmations: uninstall, then keep or delete settings).
- `r`: refresh.

**OpenConnect download flow:**
1. Download from `https://gitlab.com/openconnect/openconnect/-/jobs/artifacts/v9.21/raw/openconnect-installer-MinGW64-GnuTLS.exe?job=persist-windows-builds-for-tagged-releases`, showing MB progress. Master builds expire after a week; this job keeps release builds forever.
2. Compute SHA-256 and read the Authenticode signature.
3. Dialog shows file, size, SHA-256 and signature status/signer. The project publishes no checksums, so you approve the install.
4. Silent install: `/S /D=C:\Program Files\OpenConnect`, through `Start-Process` because NSIS needs `/D=` last and unquoted. The desktop shortcut it adds is removed.
5. Delete the download and save the path to config.

If the download fails, the error points to the official download page and the `p` option.

### Screen 3: Settings

Rows: **Host**, **Port** (digits only; empty means 443; stored inside `Host`, so config.json keeps its format), **Username**, **Password** (shown as `•`; empty means keep the saved one), then **[ Test & save ]** and **[ Revert ]**. Below them it shows the current certificate pin and OpenConnect path.

- **Browsing:** `↑`/`↓`/`Tab` move, `Enter` edits a field or presses a button, `Ctrl+S` saves.
- **Editing:** type, `←`/`→`, `Home`/`End`, `Backspace`/`Delete`, `Ctrl+U` clears. Paste: the terminal's own paste (bracketed), or `Ctrl+V`/`Shift+Insert`, which read the Windows clipboard when the terminal passes the key through. `Enter`/`Tab` moves to the next field, `Esc` stops editing.
- OpenTUI's `<input>` has no password masking, so all fields use a custom text field driven by `textedit.ts`.

**Test & save flow:**
1. Validate the host (https only, no spaces or quotes), the username (no `"`), and that a password exists (new or saved). Check OpenConnect is installed.
2. Read the gateway certificate over TLS: subject, issuer, validity, SHA-256, trusted or not.
3. If **trusted**, ask whether to pin it (defaulting to yes if it was pinned before). Pinning means you must save again after certificate renewal. If **untrusted**, ask "Trust and pin?" and cancel on no.
4. If pinning, get the pin in OpenConnect's own format: run it with a dummy pin and read the real one from the mismatch error. Fall back to `sha256:<cert hash>`.
5. Test the login with `openconnect --authenticate` (no tunnel, 60 s timeout). If it fails on the certificate and the cert isn't pinned, offer to pin and retry.
6. On failure, show the last openconnect lines and ask "Save anyway?".
7. Encrypt the password, lock the folder, write config, clear the password field.
8. If the task exists, ask "Connect now?", then restart the task and go to the Dashboard.

### Screen 4: Logs

- Shows the end of the log, re-read every second, with lines cut to the screen width and colour-coded.
- **Follow mode** stays at the bottom. Scrolling up pauses it, `End`/`G` resumes, `f` toggles it.
- **Keys:** `↑`/`↓`, `PgUp`/`PgDn`, `Home`/`g`, `End`/`G`.

---

## 8. The runner (`vpn run`)

1. Exit quietly if the data folder doesn't exist. Take the `runner.pid` lock, exiting if another live runner holds it.
2. Kill leftover `openconnect.exe` processes from our install.
3. Loop:
   1. Re-read config, so new settings apply on the next reconnect. If it isn't configured or OpenConnect is missing, write the state and idle until a request (connect, save settings) wakes it.
   2. Wait for DNS to resolve the gateway (`waiting-network`).
   3. Decrypt the password and start openconnect with `--protocol=fortinet --non-inter --reconnect-timeout=120 --passwd-on-stdin --user=… [--servercert=…] [--script=…] <url>`. Write the password to stdin and close it.
   4. Watch the output. `Configured as <ip>` or `Connected as <ip>` sets `connected`. Login-failure messages are counted. `COOKIE=`-style lines are never logged.
   5. When openconnect exits:
      - Rejected login (the gateway was reached and refused it): count it. At **3**, write `auth-failed` and idle until a connect request. An unreachable gateway or a certificate problem doesn't count.
      - Ran 2 minutes or more: retry after **5 s**.
      - Otherwise: back off 5 → 10 → 20 … up to **300 s**. A rejected login waits 300 s.
   6. Write `reconnecting` with `nextRetryAt` and sleep.
4. On SIGINT/SIGTERM, kill openconnect, write `stopped`, release the lock.
5. Alongside the loop, every 300 ms it takes requests from `requests\`: `connect`, `disconnect`, `save-settings` (the password arrives DPAPI-encrypted and is checked by decrypting it), `test-login` (with the saved password), `set-openconnect` (only an `openconnect.exe` under Program Files, since the service runs it as SYSTEM), `ping`. It never echoes request contents and creates answers with an exclusive create.

Short drops are handled inside openconnect: it resumes the same session for up to 120 s. Gateway timeouts, kicks and network changes end the process, and the loop logs in again.

### Scheduled Task

| Setting | Value |
|---|---|
| Name | `FortiVpn` (replaces the PowerShell task) |
| Action | `C:\Program Files\FortiVpn\vpn.exe run` |
| Trigger | At startup, 30 s delay |
| Account | SYSTEM, highest privileges |
| Settings | No time limit, restart every 1 min up to 999 times, ignore new instances, run on battery |

**Disconnect** stops the task, then kills our `openconnect.exe`, because stopping the task leaves the child running. **Connect** does a disconnect, then starts the task.

---

## 9. Security

- **Password:** DPAPI, machine scope, entropy `FortiVpn/openconnect/v1`. The SYSTEM task can decrypt it, and so can any admin on the PC. That's unavoidable for an unattended login.
- **Folder ACL:** `icacls … /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F`. SIDs make it work on any Windows language.
- **The password never goes on a command line.** It goes to openconnect on stdin, and to PowerShell for DPAPI as base64 on stdin.
- **Session cookies** from `--authenticate` are filtered from logs and output.
- **Certificate:** checked with the user and optionally pinned.
- **Installer:** official URL only (look-alike download sites exist), shows hash and signature, needs approval.
- **PowerShell scripts** are sent as plain text after `-Command` (no shell, no `-EncodedCommand`, which antivirus flags), with user values quoted with `psq()`. Secrets go on stdin.

---

## 10. Build and install

```powershell
# once, on a machine with Bun
cd fortivpn-tui
.\build.ps1            # bun install; bun test; bun build --compile src/main.tsx --outfile dist\vpn.exe

# then, from any terminal
.\dist\vpn.exe         # opens the TUI → Setup (2) → a (one UAC prompt) → Settings (3) → Test & save
```

After setup, open a new terminal and `vpn` works from anywhere.

**Upgrading from the PowerShell version or an earlier `vpn.exe`:** run Setup in the new app. It re-registers the `FortiVpn` task to point at `C:\Program Files\VPN-TUI\vpn.exe`, removes `C:\Program Files\FortiVpn` (`FortiVpn.ps1`, `vpn.cmd`, `vpn.exe`) and its PATH entry, and keeps `config.json`, so your password still works.

**Updating `vpn.exe` later:** run the new build, then Setup → `a`. It stops the VPN, replaces the installed copy (retrying while the file is locked) and reconnects.

**Uninstall:** Setup → `u`. Removes the task, the PATH entry and the app folder (deleted a few seconds after exit if running from it). Settings are kept or deleted as you choose. OpenConnect stays installed; its folder has `Uninstall OpenConnect.exe`.

---

## 11. Testing

**Automated (`bun test`, runs anywhere):**
- `parseEndpoint`: plain host, host:port, URL with realm, IPv6, bad input
- `parseConfig`: BOM, missing and non-string fields
- `buildArgs`: normal, authenticate, probe (no password), pin override, script present or absent
- Output parsing: secret-line filter, login-failure detection, connected IP, pin extraction (ignores the dummy pin)
- `nextDelay` backoff rules
- `textedit`: insert, backspace, delete, cursor moves, Ctrl+U, paste, non-printable keys ignored
- Log rotation and `tailLog` on a temp folder
- `writeState`: `since` handling and field clean-up

**Manual on Windows (not possible in the build workspace):**
1. Fresh machine: Setup → download → install → task → PATH; check everything shows ✔.
2. Settings with a self-signed gateway: untrusted dialog → pin → test login OK → connect.
3. Wrong password: the test shows "Login rejected". Save anyway → the runner stops after 3 tries with `auth-failed` on the Dashboard.
4. Pull the network cable or sleep the laptop: Dashboard shows reconnecting, then connected.
5. Reboot: connects before login. `vpn status`, `vpn on` and `vpn off` from a normal terminal work without a UAC prompt.
6. Upgrade from the PowerShell version keeps the settings.
7. Uninstall with and without keeping settings.

---

## 12. Risks and open questions

| Risk | Mitigation |
|---|---|
| OpenTUI's React props aren't fully documented (input, select, scrollbox) | UI uses only documented basics (`box`, `text`, `span`, `useKeyboard`, `useTerminalDimensions`) and builds its own text fields, buttons and scrolling |
| Key names for arrows, backspace and paging aren't all documented | Handle common aliases; check on Windows Terminal first |
| `usePaste` may not exist in the installed version | Called only if exported; pasted text also arrives as key input |
| The OpenConnect installer is pinned to a release (update `OC_VERSION` in `paths.ts`), isn't signed and has no published checksum | Setup shows the SHA-256 and asks for approval; `p` accepts any openconnect.exe (e.g. `choco install openconnect`) |
| Bun's TLS trust store isn't Windows' store | Only affects the "trusted?" hint; untrusted certs are pinned, and the login test is the real check |
| Download via a corporate proxy | Bun honours `HTTPS_PROXY`; otherwise use the `p` option with a manual install |
| Old `conhost` console rendering | Recommend Windows Terminal |
| Can't build or run OpenTUI in the authoring workspace | Core logic unit-tested here; UI needs a first run on Windows |

---

## 13. Status

| Part | State |
|---|---|
| `core/*` (paths, proc, log, config, secret, openconnect, cert, system, state, runner (the service), queue, client, admin, api, flow, elevate, format) | Written |
| `cli.ts`, `main.tsx` | Written |
| `ui/*` (app, context, theme, textedit, components, 4 screens) | Written |
| `package.json`, `tsconfig.json`, `build.ps1`, `README.md`, `assets\icon.ico` (from `assets\logo.png` by `scripts\make-icon.ps1`) | Written |
| Tests | Unit tests, request-queue tests, headless UI tests (OpenTUI test renderer, fake api), Windows checks (DPAPI compatibility with `FortiVpn.ps1`, PowerShell quoting, UAC argument quoting, the real folder permissions as a non-admin owner) |
| Compiled `vpn.exe` | Builds with the icon and version info; renders the UI with the embedded native library; `status`, `on`, `logs` run without admin rights |
| Manual checks on Windows (section 11) | To do: they need admin rights, a gateway and reboots |

Notes from building it:
- Built against OpenTUI 0.9.17, React 19.3, Bun 1.4.5.
- The header tabs and badge sit on the first line inside the frame, not in the border line.
- Screens stay mounted while hidden, so typed settings survive switching screens and dialogs. Key handlers read state that updates synchronously, so fast typing and unbracketed paste aren't lost between renders.
- PowerShell 5.1 writes errors as CLIXML when its output is redirected; `proc.ts` decodes it so error messages (including a cancelled UAC prompt) come through.
- The old files removed by Setup are `FortiVpn.ps1`, `vpn.cmd` and `vpn.exe` in `C:\Program Files\FortiVpn`, where the PowerShell version and the first `vpn.exe` put them.
- Windows tools (icacls, whoami, taskkill, …) are run by full System32 path, so another program on PATH (e.g. Git's GNU `whoami`) can't stand in for them.
- Folder permissions are applied subfolders first, then the locked root; the final permissions are checked by a test running as a non-admin owner.
- The logo appears in the TUI as Unicode quadrant blocks (2x2 pixels per cell, drawn twice as wide to allow for tall cells), generated from `assets\logo.png` by `scripts\make-logo-art.ps1`; the frame title is "VPN-TUI".
- The helper only writes to an events file it creates itself (exclusive create) and only reads small yes/no answer files; if the window that started it goes away, its questions are answered "no".
- Failures are classified from openconnect's output: certificate (only if the HTTPS connection never came up: "signer not found" is logged on every connection with a pinned self-signed certificate), network, rejected login, other. Exit codes other than 0, 1, 2 mean openconnect was terminated from outside or crashed (Bun reports the low 8 bits: 255 for -1).
- A changed certificate (pin mismatch) stops the service in `cert-changed`; Settings → Reset certificate shows it and re-pins it after confirmation (`set-cert` request). Never automatic.
- Another VPN connected (an "Up" adapter of a known VPN client, or `rasdial` reporting a Windows VPN connection) pauses the service (`paused`) until it disconnects. The check runs when the set of network interfaces changes, or every 2 minutes. Our own tunnel is recognised by its interface index (from openconnect's "Using Wintun device …, index N") and its name (the gateway host). `OtherVpn: "ignore"` in config.json (Settings → Other VPNs, `set-other-vpn` request) turns the pausing off.
- DTLS can be turned off in Settings (`Dtls: "off"` in config.json → `--no-dtls`).
- Ctrl+C copies the mouse selection (Windows clipboard via PowerShell, OSC 52 as a fallback); with nothing selected, a second Ctrl+C within 2 s quits.
- Renamed: the program is `vpn-tui.exe` (the `vpn` command is a hard link `vpn.exe` to it in the same folder), data lives in `C:\ProgramData\VPN-TUI` (log `vpn-tui.log`), the task is `VPN-TUI`. Setup moves `config.json` from `C:\ProgramData\FortiVpn`, removes that folder and the old `FortiVpn` task. The DPAPI entropy is unchanged, so saved passwords keep working.
- The service also publishes the current network (Windows network profiles, minus VPN and virtual adapters) in `state.json`; the Dashboard and `vpn status` show it. Trusted networks (`TrustedNetworks` in config.json, set through the `set-trusted-networks` request) allow pinning a changed certificate automatically, once per change; elsewhere the service waits in `cert-changed`.
- `build.ps1 -CertificateThumbprint` / `-PfxPath` signs vpn-tui.exe with Set-AuthenticodeSignature (SHA-256, RFC 3161 timestamp); a signed Bun-compiled exe was checked to still run.
- Tray icon: `vpn-tray.exe` is a separate small C# program (`tray/`), so the 130 MB app doesn't have to run all day and no console window is involved; not PowerShell, which can take over a minute on some PCs. It is embedded in vpn-tui.exe, reads `status\state.json` and writes `requests\` like the app does, and has no setup logic, so an MSI can later install it as a plain file with the same HKLM `Run` entry. It closes when its main window gets WM_CLOSE or the Restart Manager's WM_ENDSESSION (a plain `taskkill` may reach another of its hidden windows and do nothing), or when setup puts `vpn-tray.stop` next to it (works for every signed-in user). Setup's own window starts it through Explorer, so it never runs elevated.
- MSI (`installer/`, WiX 5.0.2 from NuGet; its security fixes ended in February 2026, WiX 7 has a maintenance fee): Windows Installer owns the program files; the rest is `vpn-tui.exe msi configure | openconnect | finish | remove`, run as SYSTEM, whose lines go through the MSI log to the window. The folder is checked and locked before any file is copied, because those steps run from it. FortiVpn is removed in the commit phase, after nothing can fail. The previous settings, task, PATH and Run entry are kept in an admin-only `C:\ProgramData\VPN-TUI-install-<id>` until then and put back by a rollback action. The older MSI version is removed last (`afterInstallExecute`), so component GUIDs must never change. A silent install without `OWNER` leaves `OwnerSid` empty and the service gives the VPN to the first person signed in (`owner.ts`).
