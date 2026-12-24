// Every path, URL and name the app uses, in one place.
import { basename, join } from "node:path";

const env = process.env;

export const PROGRAM_FILES = env.ProgramW6432 || env.ProgramFiles || "C:\\Program Files";
export const PROGRAM_FILES_X86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
export const PROGRAM_DATA = env.ProgramData || "C:\\ProgramData";
export const SYSTEM_ROOT = env.SystemRoot || "C:\\Windows";

/** Who makes this app. The build takes the same name from "author" in package.json. */
export const COMPANY = "Sarvada Technology Pvt Ltd";

/** Scheduled Task name. */
export const TASK_NAME = "VPN-TUI";
/** The task name of earlier versions (and the PowerShell version); setup replaces it. */
export const LEGACY_TASK_NAME = "FortiVpn";

/** The program's file name; the command is `vpn-tui`. */
export const EXE_NAME = "vpn-tui.exe";

/**
 * The default install folder (setup can use another one; see install.ts). It goes on the system
 * PATH, with vpn-tui.exe and vpn.exe (a hard link to it, for the `vpn` command).
 */
export const DEFAULT_INSTALL_DIR = join(PROGRAM_FILES, "VPN-TUI");
/** Image names this program can run under. */
export const OWN_IMAGE_NAMES = ["vpn-tui.exe", "vpn.exe"];
/** Where earlier versions were installed (vpn.exe, and FortiVpn.ps1 + vpn.cmd before that). */
export const LEGACY_INSTALL_DIR = join(PROGRAM_FILES, "FortiVpn");

/**
 * Where the OpenConnect project's Windows installer puts openconnect.exe (the command-line
 * client), its DLLs, wintun.dll and vpnc-script-win.js. On 64-bit Windows the installer always
 * uses $ProgramFiles64\OpenConnect.
 */
export const OC_DIR = join(PROGRAM_FILES, "OpenConnect");
export const OC_EXE = join(OC_DIR, "openconnect.exe");
/**
 * OpenConnect-GUI. Version 1.6.2 ships only the graphical openconnect-gui.exe and
 * libopenconnect-5.dll, not the command-line openconnect.exe this app runs.
 */
export const OC_GUI_DIR = join(PROGRAM_FILES, "OpenConnect-GUI");
export const OC_GUI_EXE = join(OC_GUI_DIR, "openconnect-gui.exe");

/**
 * Settings, state and logs. (Earlier versions used C:\ProgramData\FortiVpn; setup moves its
 * config.json here.) The folder is SYSTEM + Administrators only; three subfolders also let the
 * installing user in, so everyday use needs no admin rights:
 *   status\   read: state.json and settings.json (the settings without the password)
 *   logs\     read
 *   requests\ modify: requests to the service and its answers
 * config.json (with the DPAPI-encrypted password) stays SYSTEM + Administrators only.
 */
export const DATA_DIR = join(PROGRAM_DATA, "VPN-TUI");
/** The data folder of earlier versions and the PowerShell version. */
export const LEGACY_DATA_DIR = join(PROGRAM_DATA, "FortiVpn");
export const LEGACY_CONFIG_FILE = join(LEGACY_DATA_DIR, "config.json");
export const CONFIG_FILE = join(DATA_DIR, "config.json");
export const PID_FILE = join(DATA_DIR, "runner.pid");
export const STATUS_DIR = join(DATA_DIR, "status");
export const STATE_FILE = join(STATUS_DIR, "state.json");
export const PUBLIC_SETTINGS_FILE = join(STATUS_DIR, "settings.json");
export const REQUEST_DIR = join(DATA_DIR, "requests");
export const LOG_DIR = join(DATA_DIR, "logs");
export const LOG_FILE = join(LOG_DIR, "vpn-tui.log");
/** Installer downloads go here (admin-only), not to the user's temp folder. */
export const DOWNLOAD_DIR = join(DATA_DIR, "downloads");

/** Files left by earlier versions, removed during setup and uninstall. */
export const LEGACY_FILES = [
  join(LEGACY_INSTALL_DIR, "FortiVpn.ps1"),
  join(LEGACY_INSTALL_DIR, "vpn.cmd"),
  join(LEGACY_INSTALL_DIR, "vpn.exe"),
  join(LEGACY_INSTALL_DIR, "vpn.exe.old"),
  join(LEGACY_INSTALL_DIR, "vpn.exe.new"),
];

/**
 * The OpenConnect project's own Windows installer (command-line client, MinGW64 + GnuTLS), as
 * published by its GitLab CI for a release tag. Branch builds (master) expire after a week, so use
 * the job that keeps a tagged release's installers forever. Look-alike download sites exist: only
 * use these links. The installer isn't Authenticode-signed and no checksum is published.
 */
export const OC_VERSION = "v9.21";
export const OC_INSTALLER_NAME = "openconnect-installer-MinGW64-GnuTLS.exe";
export const OC_INSTALLER_URL = `https://gitlab.com/openconnect/openconnect/-/jobs/artifacts/${OC_VERSION}/raw/${OC_INSTALLER_NAME}?job=persist-windows-builds-for-tagged-releases`;
/** SHA-256 of that file, downloaded from the link above on 2026-12-24. Change it together with OC_VERSION. */
export const OC_INSTALLER_SHA256 = "6ee9e8eb9bc59ef70bb0717df7f99703f8a2ccd11d8e45d58a61f9a2e6ef7d00";
export const OC_DOWNLOAD_PAGE = "https://gitlab.com/openconnect/openconnect";

/** DPAPI entropy, UTF-8 encoded. Must stay the same so saved passwords keep working (even the PowerShell version's). */
export const DPAPI_ENTROPY = "FortiVpn/openconnect/v1";

export const POWERSHELL_EXE = join(SYSTEM_ROOT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** Full path of a Windows tool in System32, so PATH (e.g. Git's GNU whoami) can't substitute another. */
export function sys32(exe: string): string {
  return join(SYSTEM_ROOT, "System32", exe);
}

/** True when running from a `bun build --compile` executable rather than `bun run`. */
export function isCompiled(): boolean {
  return !/^bun(\.exe)?$/i.test(basename(process.execPath));
}

/** The command line that starts this program again: [exe] when compiled, [bun, script] in dev. */
export function selfCommand(): string[] {
  return isCompiled() ? [process.execPath] : [process.execPath, Bun.main];
}

/** Case-insensitive Windows path comparison, ignoring a trailing backslash. */
export function samePath(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  return norm(a) === norm(b);
}
