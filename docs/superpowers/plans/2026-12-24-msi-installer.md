# MSI installer implementation plan

> Executed natively in one session (superpowers:executing-plans). Steps use checkboxes.

**Goal:** `dist/VPN-TUI.msi` installs, updates, repairs and removes VPN-TUI, and GitHub builds, tests and publishes it.

**Architecture:** WiX 5 owns the program files and the Installed apps entry. A C# assembly (`installer/Setup`) is both the MSI's window and its custom actions. The machine setup itself stays in TypeScript, run as `vpn-tui.exe msi <step>`; its output lines are relayed to the window and the MSI log.

**Tech stack:** WixToolset.Sdk 5.0.2, WixToolset.Dtf 5.0.2, .NET Framework 4.7.2 (WinForms), Bun/TypeScript.

**Spec:** `docs/superpowers/specs/2026-12-24-msi-installer-design.md`

## Global constraints

- Version comes only from `package.json`: 1.3.0. MSI is x64, per machine.
- OpenConnect v9.21, SHA-256 `6ee9e8eb9bc59ef70bb0717df7f99703f8a2ccd11d8e45d58a61f9a2e6ef7d00`.
- An update never changes settings, password or `OwnerSid`, nor the install folder.
- OpenConnect problems never fail the install. FortiVpn is removed only after success.
- The program folder is checked and locked before anything in it runs as SYSTEM.

## Review focus

- Install folder a normal user could change: refused before files are copied.
- App window, tray or `vpn` open during an update: closed; no reboot request.
- `OWNER` that doesn't exist: the install stops with a message naming it.
- Setup `a` from a downloaded exe on an MSI install: refused, pointing to the MSI.
- Nobody signed in at a silent install: the first person to sign in gets access, never `defaultuser0`.

## Tasks

### 1. `vpn-tui.exe msi` commands
Files: create `src/core/msi.ts`, `test/msi.test.ts`; change `admin.ts`, `paths.ts` (`OC_INSTALLER_SHA256`), `main.tsx`.
- Output: `step|text`, `same|text` (replaces the previous line), `warn|text`; exit 0/1.
- `msi configure --dir D [--owner SID]`, `msi openconnect`, `msi finish`, `msi remove`.
- [ ] Tests: line format (newlines and `|`), fingerprint mismatch rejects and doesn't run, owner kept on update.
- [ ] Implement; `installOpenConnectFlow` takes an approval callback so both callers share it.

### 2. Owner chosen at first sign-in
Files: create `src/core/owner.ts`, `test/owner.test.ts`; change `runner.ts`.
- `pickOwner(sessions: {sid,user,started}[]): string | null`: earliest valid, not `defaultuser*`.
- [ ] Tests, then implement: while `OwnerSid` is empty the service looks every 15 s.

### 3. Setup and uninstall respect an MSI install
Files: `src/core/msi.ts` (`msiInstall()`), `admin.ts`, `api.ts`, `cli.ts`, `setup.tsx`, tests.
- [ ] Setup from another exe or to another folder: `UserError`. Uninstall starts `msiexec /x`.

### 4. Installer assembly
Files: `installer/Setup/{Logic,Machine,Actions,SetupUi,SetupWindow}.cs`, `VpnTui.Setup.csproj`, `installer/Setup/LogicTests.cs`, `test/installer.test.ts`.
- [ ] Prove the plumbing first with a throwaway per-user MSI: window, relayed lines, cancel, uninstall.
- [ ] Prepare (check folder, snapshot, stop), Configure, OpenConnect, Finish, Remove, Rollback.

### 5. MSI package and build
Files: `installer/Product/{Package.wxs,VpnTui.wixproj}`, `scripts/build-msi.ps1`, `build.ps1`, `package.json`.
- [ ] Build passes WiX's own validation (ICE).

### 6. Installed-machine test and workflow
Files: `scripts/test-msi.ps1`, `.github/workflows/build.yml`.
- [ ] Test: new install, repair, forced failure restoring the old state, update over a Setup install in a custom folder, uninstall keeping settings. Refuses to run outside CI unless told.
- [ ] Workflow as in the spec.

### 7. README, PLAN.md, full test run
