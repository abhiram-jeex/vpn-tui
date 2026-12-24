// Steps that need administrator rights: setup (install, update, repair), installing OpenConnect,
// and uninstall. Everything else goes through the service (see client.ts) and needs no admin.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ensureDataDir, isConfigured, isValidSid, readConfig, readConfigSafe, saveConfig, writePublicSettings } from "./config";
import { UserError, type FlowUi } from "./flow";
import type { AdminJob } from "./elevated";
import { log } from "./log";
import { inProgramFiles, installDirProblem, installDirSafetyProblem, installPaths, lockInstallDir, normalizeInstallDir, type InstallPaths } from "./install";
import { describeInstall, findOpenConnect, type OcInstall } from "./openconnect";
import {
  DATA_DIR,
  DOWNLOAD_DIR,
  EXE_NAME,
  DEFAULT_INSTALL_DIR,
  CONFIG_FILE,
  LEGACY_CONFIG_FILE,
  LEGACY_DATA_DIR,
  LEGACY_FILES,
  LEGACY_INSTALL_DIR,
  LEGACY_TASK_NAME,
  OC_DIR,
  OC_DOWNLOAD_PAGE,
  OC_EXE,
  OC_INSTALLER_NAME,
  OC_INSTALLER_URL,
  OC_VERSION,
  OWN_IMAGE_NAMES,
  PID_FILE,
  TASK_NAME,
  isCompiled,
  samePath,
} from "./paths";
import { killTree, powershell, powershellJson, processName, psCommand, psq, sleep } from "./proc";
import { sendRequest } from "./queue";
import { msiInstall, msiSetupProblem } from "./msi";
import { heartbeatAge, readState } from "./state";
import {
  getSnapshot,
  killOpenConnect,
  ourOcPaths,
  ourOcProcesses,
  pathHasDir,
  registerTask,
  startTask,
  stopTask,
  taskExists,
  taskIsCurrent,
  unregisterTask,
  updateMachinePath,
} from "./system";
import { installTray, setTrayAutostart, stopTray } from "./tray";

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

export async function hashFile(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const reader = Bun.file(file).stream().getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    hasher.update(value);
  }
  return hasher.digest("hex");
}

/** Whether two files have the same content (size first, then SHA-256). */
export async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    if (statSync(a).size !== statSync(b).size) return false;
    return (await hashFile(a)) === (await hashFile(b));
  } catch {
    return false;
  }
}

export function existingLegacyFiles(): string[] {
  return LEGACY_FILES.filter((f) => {
    try {
      return existsSync(f);
    } catch {
      return false;
    }
  });
}

/** Removes files from earlier versions, and the old install folder once it's empty. */
export function removeLegacyFiles(): string[] {
  const removed: string[] = [];
  for (const f of existingLegacyFiles()) {
    try {
      unlinkSync(f);
      removed.push(f);
      log(`Removed old file ${f}.`);
    } catch (e) {
      log(`Could not remove ${f}: ${(e as Error).message}`);
    }
  }
  try {
    if (existsSync(LEGACY_INSTALL_DIR) && readdirSync(LEGACY_INSTALL_DIR).length === 0) {
      rmdirSync(LEGACY_INSTALL_DIR);
      log(`Removed ${LEGACY_INSTALL_DIR}.`);
    }
  } catch {
    // not empty or in use
  }
  return removed;
}

/** Copies this vpn-tui.exe into the install folder, retrying while the old copy is locked. */
export async function installSelf(paths: InstallPaths): Promise<void> {
  const INSTALLED_EXE = paths.exe;
  mkdirSync(paths.dir, { recursive: true });
  const tmp = `${INSTALLED_EXE}.new`;
  copyFileSync(process.execPath, tmp);
  for (let i = 0; i < 10; i++) {
    try {
      renameSync(tmp, INSTALLED_EXE);
      log(`Installed ${INSTALLED_EXE}.`);
      return;
    } catch {
      await sleep(1000);
    }
  }
  // Still locked (another window has it open): a running exe can be renamed, so move it aside.
  const old = `${INSTALLED_EXE}.old`;
  try {
    if (existsSync(old)) unlinkSync(old);
  } catch {
    // an older .old may still be running too
  }
  renameSync(INSTALLED_EXE, existsSync(old) ? `${INSTALLED_EXE}.${Date.now()}.old` : old);
  renameSync(tmp, INSTALLED_EXE);
  log(`Installed ${INSTALLED_EXE} (the previous copy was in use and was moved aside).`);
}

/**
 * Makes `vpn.exe` a hard link to vpn-tui.exe, so the `vpn` command runs it. Returns true if it
 * had to be (re)created. A link to an older copy (after an update) is replaced; one that's in use
 * is moved aside first.
 */
export function ensureCommandLink(paths: InstallPaths): boolean {
  const INSTALLED_EXE = paths.exe;
  const COMMAND_EXE = paths.link;
  if (!existsSync(INSTALLED_EXE)) return false;
  if (existsSync(COMMAND_EXE)) {
    try {
      const a = statSync(COMMAND_EXE, { bigint: true });
      const b = statSync(INSTALLED_EXE, { bigint: true });
      if (a.ino === b.ino && a.dev === b.dev) return false; // already the same file
    } catch {
      // fall through and recreate it
    }
    try {
      unlinkSync(COMMAND_EXE);
    } catch {
      renameSync(COMMAND_EXE, `${COMMAND_EXE}.${Date.now()}.old`); // a running exe can be renamed
    }
  }
  linkSync(INSTALLED_EXE, COMMAND_EXE);
  log(`${COMMAND_EXE} links to ${INSTALLED_EXE} (the vpn command).`);
  return true;
}

/** Deletes leftovers of earlier in-use updates. */
export function cleanOldCopies(paths: InstallPaths): void {
  let stale: string[] = [];
  try {
    stale = readdirSync(paths.dir).filter((n) => /\.(old|new)$/i.test(n)).map((n) => join(paths.dir, n));
  } catch {
    // no folder yet
  }
  for (const f of stale) {
    try {
      if (existsSync(f)) unlinkSync(f);
    } catch {
      // still in use
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The service (Scheduled Task)
// ---------------------------------------------------------------------------------------------

/**
 * Stops the service and the openconnect.exe it started (stopping the task leaves openconnect
 * running), including a service started by hand (vpn-tui run in a console).
 */
export async function stopService(): Promise<void> {
  const cfg = readConfigSafe();
  await stopTask();
  await stopTask(LEGACY_TASK_NAME);
  const pids = new Set<number>();
  const state = readState();
  if (state?.runnerPid) pids.add(state.runnerPid);
  for (const pidFile of [PID_FILE, join(LEGACY_DATA_DIR, "runner.pid")]) {
    try {
      if (existsSync(pidFile)) {
        const p = Number(readFileSync(pidFile, "utf8").trim());
        if (p) pids.add(p);
      }
    } catch {
      // ignore
    }
  }
  for (const pid of pids) {
    if (pid === process.pid) continue;
    const name = (await processName(pid))?.toLowerCase();
    if (name && (OWN_IMAGE_NAMES.includes(name) || name === "bun.exe")) await killTree(pid);
  }
  const killed = await killOpenConnect(ourOcPaths(cfg.OpenConnectExe));
  for (const pid of killed) log(`Stopped openconnect (PID ${pid}).`);
  log("VPN service stopped.");
}

/**
 * If the service is idle because something was missing (e.g. OpenConnect) and the VPN is
 * configured, asks it to connect now. Best effort.
 */
export async function nudgeService(): Promise<void> {
  try {
    if (heartbeatAge(readState()) < 20 && isConfigured(readConfig())) await sendRequest("connect");
  } catch {
    // the service will pick it up at the next reconnect or boot anyway
  }
}

/** Starts the service and waits (up to `timeoutMs`) for its first heartbeat. */
export async function startService(timeoutMs = 20_000): Promise<boolean> {
  const startedAt = Date.now();
  await startTask();
  while (Date.now() - startedAt < timeoutMs) {
    await sleep(1000);
    const s = readState();
    if (s && Date.parse(s.heartbeatAt) >= startedAt - 1000 && heartbeatAge(s) < 10) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// OpenConnect
// ---------------------------------------------------------------------------------------------

/** Saves the OpenConnect location (and its vpnc-script) to config.json. */
export async function saveOpenConnectPath(oc: OcInstall): Promise<void> {
  const cfg = readConfig();
  if (samePath(cfg.OpenConnectExe, oc.exe) && cfg.VpncScript === oc.vpncScript) return;
  cfg.OpenConnectExe = oc.exe;
  cfg.VpncScript = oc.vpncScript;
  saveConfig(cfg);
  log(`OpenConnect: ${oc.exe}${oc.vpncScript ? ` (vpnc-script: ${oc.vpncScript})` : ""}`);
}

export async function downloadFile(url: string, dest: string, onProgress: (got: number, total: number) => void): Promise<number> {
  // Give up when nothing arrives for a while, so a dead connection can't hang the installer.
  const stalled = new AbortController();
  const watchdog = setTimeout(() => stalled.abort(new Error("the connection stopped responding")), DOWNLOAD_STALL_MS);
  try {
    return await download(url, dest, stalled.signal, (got, total) => {
      watchdog.refresh();
      onProgress(got, total);
    });
  } finally {
    clearTimeout(watchdog);
  }
}

const DOWNLOAD_STALL_MS = 60_000;

async function download(url: string, dest: string, signal: AbortSignal, onProgress: (got: number, total: number) => void): Promise<number> {
  const res = await fetch(url, { redirect: "follow", signal });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
  const total = Number(res.headers.get("content-length") ?? 0);
  const sink = Bun.file(dest).writer();
  let got = 0;
  let lastReport = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      sink.write(value);
      got += value.byteLength;
      if (got - lastReport >= 256 * 1024) {
        lastReport = got;
        onProgress(got, total);
      }
    }
  } finally {
    await sink.end();
  }
  onProgress(got, total);
  if (total && got !== total) throw new Error(`Download incomplete (${got} of ${total} bytes)`);
  return got;
}

export interface Signature {
  status: string;
  signer: string;
}

export async function authenticode(file: string): Promise<Signature> {
  const r = await powershellJson<Signature>(
    `$s = Get-AuthenticodeSignature -LiteralPath ${psq(file)}\n` +
      "ConvertTo-Json -Compress -InputObject ([ordered]@{ status = [string]$s.Status; signer = $(if ($s.SignerCertificate) { [string]$s.SignerCertificate.Subject } else { '' }) })",
  );
  return { status: String(r.status ?? ""), signer: String(r.signer ?? "") };
}

/** Why a download with this SHA-256 must not be run, or null. */
export function fingerprintProblem(actual: string, expected: string): string | null {
  if (actual.toLowerCase() === expected.toLowerCase()) return null;
  return `The downloaded file isn't the expected OpenConnect ${OC_VERSION} installer (SHA-256 ${actual}), so it wasn't run.`;
}

function mb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

/**
 * Downloads the OpenConnect project's Windows installer (command-line openconnect.exe), shows its
 * hash and signature for approval, installs it silently and saves the path. Returns null if the
 * user declined. With `sha256` (the MSI) it isn't asked: the file must have that fingerprint.
 */
export async function installOpenConnectFlow(ui: FlowUi, opts: { sha256?: string } = {}): Promise<OcInstall | null> {
  await ensureDataDir(readConfigSafe().OwnerSid);
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const file = join(DOWNLOAD_DIR, OC_INSTALLER_NAME);
  try {
    ui.progress("Downloading OpenConnect…");
    log(`Downloading OpenConnect (official Windows installer): ${OC_INSTALLER_URL}`);
    let size: number;
    try {
      size = await downloadFile(OC_INSTALLER_URL, file, (got, total) =>
        ui.progress(`Downloading OpenConnect… ${mb(got)}${total ? ` / ${mb(total)}` : ""} MB`),
      );
    } catch (e) {
      throw new UserError(
        `Download failed: ${(e as Error).message}. Get the Windows installer from ${OC_DOWNLOAD_PAGE} (or: choco install openconnect), then press p to enter the path to openconnect.exe.`,
      );
    }
    ui.progress("Checking the installer…");
    const sha = await hashFile(file);
    const sig = await authenticode(file);
    log(`Installer SHA-256: ${sha} (Authenticode: ${sig.status}${sig.signer ? `, ${sig.signer}` : ""})`);
    if (opts.sha256) {
      const problem = fingerprintProblem(sha, opts.sha256);
      if (problem) throw new UserError(problem);
      ui.progress("The download's fingerprint (SHA-256) is right");
    }
    const approved = opts.sha256 ? true : await ui.confirm({
      title: "Install OpenConnect?",
      tone: sig.status === "Valid" ? "info" : "warn",
      lines: [
        `File:      ${OC_INSTALLER_NAME}`,
        `From:      ${OC_INSTALLER_URL}`,
        `Size:      ${mb(size)} MB`,
        `SHA-256:   ${sha}`,
        `Signature: ${sig.status}${sig.signer ? ` (${sig.signer})` : ""}`,
        "",
        `This is the OpenConnect project's own build of the command-line client (${OC_VERSION}).`,
        "The project doesn't sign it or publish checksums, so approve only if the source above is right.",
        `It installs silently to ${OC_DIR}.`,
      ],
      yes: "Install",
      no: "Cancel",
      defaultYes: sig.status === "Valid",
    });
    if (!approved) {
      log("OpenConnect installation cancelled.");
      return null;
    }
    ui.progress("Installing OpenConnect (silent)…");
    log(`Installing OpenConnect to ${OC_DIR} (silent).`);
    // NSIS: /S = silent; /D= must be last and unquoted, so the arguments go as one string.
    // The installer also adds a desktop shortcut for the current user; remove it.
    const out = await powershell(
      `$p = Start-Process -FilePath ${psq(file)} -ArgumentList ${psq(`/S /D=${OC_DIR}`)} -Wait -PassThru\n` +
        "$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'openconnect.exe.lnk'\n" +
        "Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue\n" +
        "$p.ExitCode",
      { timeoutMs: 600_000 },
    );
    const codeText = out.trim().split(/\r?\n/).pop() ?? "";
    if (Number(codeText) !== 0) throw new Error(`The OpenConnect installer exited with code ${codeText || "unknown"}.`);
  } finally {
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {
      // ignore
    }
  }
  const oc = existsSync(OC_EXE) ? describeInstall(OC_EXE) : findOpenConnect();
  if (!oc) throw new Error(`The installer finished but openconnect.exe was not found in ${OC_DIR}. Press p to enter its path.`);
  await saveOpenConnectPath(oc);
  return oc;
}

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------

export interface SetupResult {
  done: string[];
  configured: boolean;
  cancelled: boolean;
  /** The service answered after setup. */
  serviceUp: boolean;
}

/**
 * Installs, updates or repairs everything, doing only what's needed:
 * data folder and access → vpn-tui.exe and the tray icon in the install folder → OpenConnect → old versions removed →
 * startup task → PATH → service started. `ownerSid` is the account that may then use the VPN
 * without admin rights.
 */
export async function runSetup(ui: FlowUi, ownerSid: string, requestedDir?: string): Promise<SetupResult> {
  if (!isValidSid(ownerSid)) throw new UserError(`Not a valid account SID: ${ownerSid}`);
  const done: string[] = [];

  // The install folder: the one asked for, else the one used before, else the default.
  const previousDir = readConfigSafe().InstallDir || DEFAULT_INSTALL_DIR;
  const targetDir = normalizeInstallDir(requestedDir || previousDir);
  const shapeProblem = installDirProblem(targetDir);
  if (shapeProblem) throw new UserError(shapeProblem);
  ui.progress(`Checking ${targetDir}…`);
  const safetyProblem = await installDirSafetyProblem(targetDir);
  if (safetyProblem) throw new UserError(safetyProblem);
  const paths = installPaths(targetDir);
  const sameProgram = !isCompiled() || samePath(process.execPath, paths.exe) || (await sameFile(process.execPath, paths.exe));
  const msiProblem = msiSetupProblem(await msiInstall(), targetDir, sameProgram);
  if (msiProblem) throw new UserError(msiProblem);
  const moving = !samePath(previousDir, targetDir);

  ui.progress("Checking…");
  const snap = await getSnapshot(0);
  const firstCfg = readConfigSafe();
  let stopped = false;
  const stopOnce = async () => {
    if (stopped) return;
    const running = snap.task?.state === "Running" || ourOcProcesses(snap.oc, firstCfg.OpenConnectExe).length > 0 || heartbeatAge(readState()) < 20;
    stopped = true;
    if (!running) return;
    ui.progress("Stopping the VPN…");
    await stopService();
  };

  // 0. Earlier versions: their task and data folder (C:\ProgramData\FortiVpn).
  const legacyTask = await taskExists(LEGACY_TASK_NAME);
  const legacyData = existsSync(LEGACY_DATA_DIR);
  if (legacyTask || legacyData) {
    stopped = true;
    ui.progress("Stopping the earlier version…");
    await stopService();
  }

  // 1. Data folder, its access, and who owns the VPN. Settings from an earlier version move here
  //    (the encrypted password stays valid: it's tied to this PC, not to the folder).
  ui.progress("Preparing the data folder…");
  await ensureDataDir(ownerSid);
  if (!existsSync(CONFIG_FILE) && existsSync(LEGACY_CONFIG_FILE)) {
    copyFileSync(LEGACY_CONFIG_FILE, CONFIG_FILE);
    log(`Moved the settings from ${LEGACY_CONFIG_FILE}.`);
    done.push(`Moved the settings from ${LEGACY_DATA_DIR}`);
  }
  if (legacyTask && (await unregisterTask(LEGACY_TASK_NAME))) {
    log(`Removed the old Scheduled Task '${LEGACY_TASK_NAME}'.`);
    done.push(`Removed the old startup task '${LEGACY_TASK_NAME}'`);
  }
  if (legacyData) {
    try {
      rmSync(LEGACY_DATA_DIR, { recursive: true, force: true });
      done.push(`Removed ${LEGACY_DATA_DIR}`);
    } catch (e) {
      log(`Could not remove ${LEGACY_DATA_DIR}: ${(e as Error).message}`);
    }
  }
  const cfg = readConfig();
  if (cfg.OwnerSid !== ownerSid) {
    cfg.OwnerSid = ownerSid;
    saveConfig(cfg);
    done.push("Set who can use the VPN without admin rights");
  }
  writePublicSettings(cfg);

  // 2. vpn-tui.exe in the install folder (locked to administrators if outside Program Files)
  if (isCompiled()) {
    mkdirSync(paths.dir, { recursive: true });
    if (!inProgramFiles(paths.dir)) {
      ui.progress(`Restricting ${paths.dir} to administrators…`);
      await lockInstallDir(paths.dir);
    }
  }
  const runningInstalled = isCompiled() && samePath(process.execPath, paths.exe);
  if (isCompiled() && !runningInstalled && !(existsSync(paths.exe) && (await sameFile(process.execPath, paths.exe)))) {
    await stopOnce();
    ui.progress(`Copying vpn-tui.exe to ${paths.dir}…`);
    await installSelf(paths);
    done.push(`Installed ${paths.exe}`);
  }
  cleanOldCopies(paths);
  if (ensureCommandLink(paths)) done.push("Linked the vpn command (vpn.exe → vpn-tui.exe)");
  if (isCompiled() && (cfg.InstallDir || DEFAULT_INSTALL_DIR) !== paths.dir) {
    cfg.InstallDir = samePath(paths.dir, DEFAULT_INSTALL_DIR) ? "" : paths.dir;
    saveConfig(cfg);
  }

  // 2b. The tray icon, started at sign-in (the window that ran setup starts it now; see startTray)
  if (isCompiled()) {
    ui.progress("Installing the tray icon…");
    const updated = await installTray(paths);
    const autostart = await setTrayAutostart(paths.tray);
    if (updated || autostart) done.push("Installed the tray icon (starts when you sign in)");
  }

  // 3. OpenConnect, and its path in config.json
  let oc = findOpenConnect(readConfig());
  let ocInstalled = false;
  if (!oc) {
    ocInstalled = true;
    oc = await installOpenConnectFlow(ui);
    if (!oc) return { done, configured: isConfigured(readConfigSafe()), cancelled: true, serviceUp: false };
    done.push("Installed OpenConnect");
  }
  await saveOpenConnectPath(oc);

  // 4. Earlier versions: C:\Program Files\FortiVpn (vpn.exe, FortiVpn.ps1, vpn.cmd) and its PATH entry.
  const legacyOnPath = pathHasDir(snap.path, LEGACY_INSTALL_DIR);
  if (existingLegacyFiles().length || legacyOnPath || existsSync(LEGACY_INSTALL_DIR)) {
    await stopOnce();
    ui.progress("Removing the earlier version…");
    const removed = removeLegacyFiles();
    if (legacyOnPath && (await updateMachinePath(LEGACY_INSTALL_DIR, true))) log(`Removed ${LEGACY_INSTALL_DIR} from the system PATH.`);
    if (removed.length || legacyOnPath) done.push(`Removed the earlier version (${LEGACY_INSTALL_DIR})`);
  }

  // 5. Startup task
  const exeReady = existsSync(paths.exe);
  if (exeReady && !taskIsCurrent(snap.task, paths.exe)) {
    await stopOnce();
    ui.progress("Registering the startup task…");
    await registerTask(paths.exe);
    log(`Registered Scheduled Task '${TASK_NAME}' (runs vpn-tui.exe run as SYSTEM at startup).`);
    done.push("Registered the startup task");
  } else if (!exeReady) {
    done.push("Skipped the startup task: dev run and vpn-tui.exe isn't installed");
  }

  // 6. PATH
  if (exeReady && !pathHasDir(snap.path, paths.dir)) {
    ui.progress("Adding vpn to the system PATH…");
    if (await updateMachinePath(paths.dir, false)) log(`Added ${paths.dir} to the system PATH.`);
    done.push("Added vpn to the system PATH (open a new terminal to use it)");
  }

  // 6b. Moved to another folder: the old one comes off PATH and is removed.
  if (exeReady && moving && existsSync(installPaths(previousDir).exe)) {
    await stopOnce();
    ui.progress(`Removing the copy in ${previousDir}…`);
    await stopTray(previousDir);
    if (await updateMachinePath(previousDir, true)) log(`Removed ${previousDir} from the system PATH.`);
    removeInstallDir(previousDir);
    done.push(`Moved from ${previousDir} to ${paths.dir}`);
  }

  // 7. Start the service if it isn't running (it also reconnects if it was connected before).
  let serviceUp = heartbeatAge(readState()) < 20 && !stopped;
  if (exeReady && !serviceUp) {
    ui.progress("Starting the VPN service…");
    serviceUp = await startService();
    done.push(serviceUp ? "Started the VPN service" : "Started the VPN service (it hasn't answered yet; check the log)");
  } else if (ocInstalled) {
    await nudgeService(); // it was idle, waiting for OpenConnect
  }
  log("Setup finished.");
  return { done, configured: isConfigured(readConfigSafe()), cancelled: false, serviceUp };
}

// ---------------------------------------------------------------------------------------------
// Uninstall
// ---------------------------------------------------------------------------------------------

/** Deletes an install folder now, or once the programs running from it exit. Returns true if deferred. */
function removeInstallDir(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const running = [join(dir, EXE_NAME), join(dir, "vpn.exe")].find((f) => samePath(process.execPath, f));
  if (running) {
    deleteAfterExit(dir, running);
    return true;
  }
  try {
    rmSync(dir, { recursive: true, force: true });
    return false;
  } catch {
    deleteAfterExit(dir, join(dir, EXE_NAME));
    return true;
  }
}

/** Deletes a folder after every process running from it has exited (used when we run from it). */
function deleteAfterExit(dir: string, exe: string): void {
  const script =
    `$exe = ${psq(exe)}\n` +
    "$deadline = (Get-Date).AddMinutes(30)\n" +
    "while ((Get-Date) -lt $deadline -and (Get-Process | Where-Object { $_.Path -and ($_.Path -ieq $exe) })) { Start-Sleep -Seconds 1 }\n" +
    "Start-Sleep -Seconds 2\n" +
    `Remove-Item -LiteralPath ${psq(dir)} -Recurse -Force -ErrorAction SilentlyContinue`;
  const [psExe, ...psArgs] = psCommand(script);
  const child = spawn(psExe!, psArgs, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

export interface UninstallResult {
  lines: string[];
  /** The app folder is removed after this program exits. */
  deferred: boolean;
}

/** Removes the startup task, tray icon, PATH entry and FortiVpn's files (not our own files or the settings). */
export async function removeRegistrations(ui: FlowUi): Promise<{ lines: string[]; installDirs: string[] }> {
  const lines: string[] = [];
  ui.progress("Removing the startup task…");
  if (await unregisterTask()) lines.push("Removed the startup task");
  if (await unregisterTask(LEGACY_TASK_NAME)) lines.push(`Removed the old startup task '${LEGACY_TASK_NAME}'`);

  const installDir = readConfigSafe().InstallDir || DEFAULT_INSTALL_DIR;
  const installDirs = [installDir, ...(samePath(installDir, DEFAULT_INSTALL_DIR) ? [] : [DEFAULT_INSTALL_DIR])];
  ui.progress("Removing the tray icon…");
  if (await setTrayAutostart(null)) lines.push("Removed the tray icon");
  for (const d of installDirs) await stopTray(d);
  ui.progress("Removing vpn from the system PATH…");
  let pathChanged = false;
  for (const d of installDirs) if (await updateMachinePath(d, true)) pathChanged = true;
  if (pathChanged) lines.push("Removed vpn from the system PATH");
  await updateMachinePath(LEGACY_INSTALL_DIR, true);

  const legacy = removeLegacyFiles();
  if (legacy.length) lines.push(`Removed ${legacy.length} file(s) from earlier versions`);
  return { lines, installDirs };
}

export async function uninstall(keepSettings: boolean, ui: FlowUi): Promise<UninstallResult> {
  ui.progress("Stopping the VPN…");
  await stopService();
  const { lines, installDirs } = await removeRegistrations(ui);
  if (!keepSettings && (existsSync(DATA_DIR) || existsSync(LEGACY_DATA_DIR))) {
    ui.progress("Deleting settings and logs…");
    for (const d of [DATA_DIR, LEGACY_DATA_DIR]) {
      if (!existsSync(d)) continue;
      rmSync(d, { recursive: true, force: true });
      lines.push(`Deleted settings and logs (${d})`);
    }
  } else if (keepSettings) {
    log("Uninstalled; settings kept.");
    lines.push(`Kept settings in ${DATA_DIR}`);
  }

  let deferred = false;
  for (const dir of [...installDirs, LEGACY_INSTALL_DIR]) {
    if (!existsSync(dir)) continue;
    // Only remove folders that are really ours (a chosen folder might hold other things).
    if (dir !== LEGACY_INSTALL_DIR && !existsSync(join(dir, EXE_NAME)) && !existsSync(join(dir, "vpn.exe"))) continue;
    ui.progress(`Removing ${dir}…`);
    if (removeInstallDir(dir)) {
      deferred = true;
      lines.push(`${dir} will be deleted once the program exits`);
    } else {
      lines.push(`Removed ${dir}`);
    }
  }
  lines.push(`OpenConnect is still installed; to remove it, run "Uninstall OpenConnect.exe" in ${OC_DIR}.`);
  return { lines, deferred };
}

// ---------------------------------------------------------------------------------------------
// One entry point for the admin jobs (here, or in the elevated helper)
// ---------------------------------------------------------------------------------------------

export type AdminJobResult = SetupResult | UninstallResult | OcInstall | null;

/** Runs an admin job in this (elevated) process. */
export async function runAdminJob(job: AdminJob, ui: FlowUi, ownerSid: string): Promise<AdminJobResult> {
  switch (job.task) {
    case "setup":
      return runSetup(ui, ownerSid, job.installDir);
    case "install-openconnect": {
      const oc = await installOpenConnectFlow(ui);
      if (oc) await nudgeService();
      return oc;
    }
    case "uninstall":
      return uninstall(job.keepSettings, ui);
  }
}
