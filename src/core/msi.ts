// The MSI installer's side of setup. Windows Installer owns the program files; for everything
// else it runs "vpn-tui.exe msi <step>" as SYSTEM and shows the lines this prints (see
// installer/Actions/Actions.cs):
//
//   step|text   a new line in the log
//   same|text   replaces the previous line (download progress)
//   warn|text   a problem that doesn't stop the install
//   fail|text   why the install has to stop (with exit code 1)
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { cleanOldCopies, ensureCommandLink, installOpenConnectFlow, removeLegacyFiles, removeRegistrations, saveOpenConnectPath, startService, stopService, type UninstallResult } from "./admin";
import { ensureDataDir, isValidSid, readConfig, saveConfig, writePublicSettings } from "./config";
import { isAdmin } from "./elevate";
import { UserError, type FlowUi } from "./flow";
import { installPaths, normalizeInstallDir } from "./install";
import { log } from "./log";
import { findOpenConnect } from "./openconnect";
import {
  CONFIG_FILE,
  DATA_DIR,
  DEFAULT_INSTALL_DIR,
  LEGACY_CONFIG_FILE,
  LEGACY_DATA_DIR,
  LEGACY_INSTALL_DIR,
  LEGACY_TASK_NAME,
  OC_INSTALLER_SHA256,
  OC_VERSION,
  isCompiled,
  samePath,
  sys32,
} from "./paths";
import { run } from "./proc";
import { registerTask, unregisterTask, updateMachinePath } from "./system";
import { setTrayAutostart } from "./tray";

export type StepKind = "step" | "same" | "warn" | "fail";

/** One line for the installer: never more than one line, whatever the text holds. */
export function stepLine(kind: StepKind, text: string): string {
  return `${kind}|${text.replace(/\s*[\r\n]+\s*/g, " ").trim()}`;
}

/** A FlowUi that prints progress lines. Repeated progress of one step replaces its line. */
export function installerUi(print: (line: string) => void): FlowUi {
  let last = "";
  return {
    progress(text) {
      const what = text.split("…")[0]!;
      print(stepLine(what === last ? "same" : "step", text));
      last = what;
    },
    // Nobody is there to answer: a step that needs an answer must not be used here.
    confirm: async () => false,
  };
}

/** Who may use the VPN after an install: an update never changes it. */
export function ownerAfterInstall(current: string, installing: string): string {
  return current || installing;
}

// ---------------------------------------------------------------------------------------------
// Is this PC's VPN-TUI an MSI install?
// ---------------------------------------------------------------------------------------------

export interface MsiInstall {
  productCode: string;
  dir: string;
}

/** Reads what Package.wxs stores under HKLM\SOFTWARE\VPN-TUI (output of reg.exe query). */
export function parseMsiInstall(output: string): MsiInstall | null {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_SZ\\s+(.*?)\\s*$`, "im").exec(output)?.[1] ?? "";
  const productCode = value("ProductCode");
  const dir = value("InstallDir");
  return /^\{[0-9A-F-]{36}\}$/i.test(productCode) && dir ? { productCode, dir: normalizeInstallDir(dir) } : null;
}

export async function msiInstall(): Promise<MsiInstall | null> {
  const r = await run([sys32("reg.exe"), "query", "HKLM\\SOFTWARE\\VPN-TUI"], { timeoutMs: 15_000 });
  return r.code === 0 ? parseMsiInstall(r.stdout) : null;
}

/** Why Setup can't do this on an MSI install, or null. It only repairs there: the MSI updates and moves it. */
export function msiSetupProblem(msi: MsiInstall | null, targetDir: string, sameProgram: boolean): string | null {
  if (!msi) return null;
  if (!samePath(msi.dir, targetDir)) return `VPN-TUI was installed with VPN-TUI.msi in ${msi.dir}. To move it, uninstall it (keep the settings), then run the MSI again.`;
  if (!sameProgram) return "VPN-TUI was installed with VPN-TUI.msi. To update it, run the new VPN-TUI.msi.";
  return null;
}

/** Hands the uninstall to Windows Installer, which asks for admin rights itself. */
export function startMsiUninstall(msi: MsiInstall, keepSettings: boolean): UninstallResult {
  const child = spawn(sys32("msiexec.exe"), ["/x", msi.productCode, "/qb", ...(keepSettings ? [] : ["DELETESETTINGS=1"])], { detached: true, stdio: "ignore" });
  child.on("error", () => {}); // it can also be removed from Windows' Installed apps
  child.unref();
  return {
    lines: ["Windows is uninstalling VPN-TUI: approve its request for administrator rights", keepSettings ? `Settings stay in ${DATA_DIR}` : "Settings and logs are deleted too"],
    deferred: true,
  };
}

// ---------------------------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------------------------

/** After the files are copied: settings, access, the vpn command, tray icon, startup task, PATH. */
async function configure(dir: string, ownerSid: string, ui: FlowUi): Promise<void> {
  const paths = installPaths(normalizeInstallDir(dir));
  if (!isCompiled() || !samePath(process.execPath, paths.exe)) throw new UserError(`This isn't the program in ${dir}.`);
  if (ownerSid && !isValidSid(ownerSid)) throw new UserError(`Not a valid account SID: ${ownerSid}`);

  ui.progress("Preparing the settings and their access");
  await ensureDataDir();
  if (!existsSync(CONFIG_FILE) && existsSync(LEGACY_CONFIG_FILE)) {
    copyFileSync(LEGACY_CONFIG_FILE, CONFIG_FILE);
    log(`Copied the settings from ${LEGACY_CONFIG_FILE}.`);
    ui.progress("Moved the settings from FortiVpn");
  }
  const cfg = readConfig();
  cfg.OwnerSid = ownerAfterInstall(cfg.OwnerSid, ownerSid);
  cfg.InstallDir = samePath(paths.dir, DEFAULT_INSTALL_DIR) ? "" : paths.dir;
  saveConfig(cfg);
  await ensureDataDir(cfg.OwnerSid);
  writePublicSettings(cfg);

  ui.progress("Adding the vpn command and the tray icon");
  cleanOldCopies(paths);
  ensureCommandLink(paths);
  await setTrayAutostart(paths.tray);
  await updateMachinePath(paths.dir, false);

  ui.progress("Registering the VPN service");
  await registerTask(paths.exe);
  log(`Installed by VPN-TUI.msi in ${paths.dir}.`);
}

/** Downloads and installs OpenConnect if it's missing. */
async function openConnect(ui: FlowUi): Promise<void> {
  const found = findOpenConnect(readConfig());
  if (found) {
    await saveOpenConnectPath(found);
    ui.progress(`OpenConnect is already installed (${found.exe})`);
    return;
  }
  const oc = await installOpenConnectFlow(ui, { sha256: OC_INSTALLER_SHA256 });
  ui.progress(`Installed OpenConnect ${OC_VERSION}${oc ? ` (${oc.exe})` : ""}`);
}

/** Once nothing can fail any more: FortiVpn goes, the service starts. */
async function finish(ui: FlowUi, warn: (text: string) => void): Promise<void> {
  const oldTask = await unregisterTask(LEGACY_TASK_NAME);
  const oldFiles = existsSync(LEGACY_DATA_DIR) || existsSync(LEGACY_INSTALL_DIR);
  if (oldTask || oldFiles) {
    ui.progress("Removing the older FortiVpn version");
    if (existsSync(LEGACY_DATA_DIR)) rmSync(LEGACY_DATA_DIR, { recursive: true, force: true });
    removeLegacyFiles();
  }
  await updateMachinePath(LEGACY_INSTALL_DIR, true);
  ui.progress("Starting the VPN service");
  if (!(await startService())) warn("The VPN service hasn't answered yet. It also starts with Windows.");
}

/** Uninstall: everything but the program files and the settings, which Windows Installer handles. */
async function remove(ui: FlowUi): Promise<void> {
  await stopService();
  await removeRegistrations(ui);
}

/** `vpn-tui.exe msi <step>`. Returns the exit code. */
export async function runMsiStep(args: string[]): Promise<number> {
  const print = (line: string) => console.log(line);
  const option = (name: string) => {
    const i = args.indexOf(name);
    return i < 0 ? "" : (args[i + 1] ?? "");
  };
  const ui = installerUi(print);
  try {
    if (!(await isAdmin())) throw new UserError("Only VPN-TUI.msi runs this.");
    switch (args[0]) {
      case "configure":
        await configure(option("--dir"), option("--owner"), ui);
        break;
      case "openconnect":
        await openConnect(ui);
        break;
      case "finish":
        await finish(ui, (text) => print(stepLine("warn", text)));
        break;
      case "remove":
        await remove(ui);
        break;
      default:
        throw new UserError(`Unknown installer step: ${args[0] ?? ""}`);
    }
    return 0;
  } catch (e) {
    print(stepLine("fail", (e as Error).message));
    return 1;
  }
}
