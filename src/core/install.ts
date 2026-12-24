// Where vpn-tui.exe is installed. The default is C:\Program Files\VPN-TUI; setup can use another
// folder. Because the SYSTEM startup task runs the program from there, the folder must be one
// only administrators can change, and so must every folder above it (otherwise a normal user
// could rename a parent folder and put their own program in its place).
import { readdirSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { readConfigSafe, readPublicSettings } from "./config";
import { DEFAULT_INSTALL_DIR, EXE_NAME, PROGRAM_DATA, PROGRAM_FILES, PROGRAM_FILES_X86, SYSTEM_ROOT, samePath, sys32 } from "./paths";
import { powershell, psq, run } from "./proc";

export interface InstallPaths {
  dir: string;
  /** The program the startup task runs. */
  exe: string;
  /** vpn.exe: a hard link to it, for the `vpn` command. */
  link: string;
  /** The tray icon. */
  tray: string;
}

export function installPaths(dir = DEFAULT_INSTALL_DIR): InstallPaths {
  return { dir, exe: join(dir, EXE_NAME), link: join(dir, "vpn.exe"), tray: join(dir, "vpn-tray.exe") };
}

/** The install folder setup chose, as far as this process can tell (else the default). */
export function currentInstallDir(): string {
  return readPublicSettings()?.InstallDir || readConfigSafe().InstallDir || DEFAULT_INSTALL_DIR;
}

/** Tidies what the user typed: quotes removed, `\..` resolved, no trailing backslash. */
export function normalizeInstallDir(input: string): string {
  const p = normalize(input.trim().replace(/^"(.*)"$/, "$1"));
  return p.length > 3 ? p.replace(/[\\/]+$/, "") : p;
}

function under(path: string, root: string): boolean {
  const r = root.replace(/[\\/]+$/, "").toLowerCase() + "\\";
  return path.toLowerCase().startsWith(r) || samePath(path, root);
}

/** Inside Program Files: already admin-only, nothing to lock. */
export function inProgramFiles(dir: string): boolean {
  return [PROGRAM_FILES, PROGRAM_FILES_X86].some((r) => under(dir, r) && !samePath(dir, r));
}

/**
 * The rules that need no disk access. Returns why the folder can't be used, or null.
 * (The ownership and permission checks run during setup, with admin rights.)
 */
export function installDirProblem(dir: string, env: { systemDrive?: string } = {}): string | null {
  if (!dir) return "Enter a folder.";
  if (!isAbsolute(dir) || !/^[A-Za-z]:\\/.test(dir)) return "Enter a full path on a drive, e.g. D:\\Apps\\VPN-TUI.";
  if (/^[A-Za-z]:\\?$/.test(dir)) return "Choose a folder, not a whole drive.";
  if (/[<>"|?*]/.test(dir.slice(2))) return "The folder name contains characters Windows doesn't allow.";
  const sysDrive = (env.systemDrive ?? process.env.SystemDrive ?? "C:").replace(/\\$/, "");
  const forbidden: [string, string][] = [
    [join(sysDrive + "\\", "Users"), "inside user profiles (any user there could change the program)"],
    [SYSTEM_ROOT, "inside the Windows folder"],
    [PROGRAM_DATA, "inside ProgramData"],
  ];
  for (const [root, why] of forbidden) if (under(dir, root)) return `The folder can't be ${why}.`;
  if (samePath(dir, PROGRAM_FILES) || samePath(dir, PROGRAM_FILES_X86)) return "Choose a folder inside Program Files, not Program Files itself.";
  return null;
}

/**
 * Checks the drive and every existing folder above `dir`: a local fixed drive, and no folder
 * that a non-administrator owns or may delete, rename or re-permission. Needs admin rights.
 * Returns why the folder can't be used, or null.
 */
export async function installDirSafetyProblem(dir: string): Promise<string | null> {
  const script = `
$dir = ${psq(dir)}
$root = [IO.Path]::GetPathRoot($dir)
$drive = New-Object IO.DriveInfo $root
if ($drive.DriveType -ne 'Fixed') { "drive|$root is a $($drive.DriveType) drive"; exit }
# Who may control a folder: SYSTEM, Administrators, TrustedInstaller.
$trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
# Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, GENERIC_ALL.
$danger = 0x10000 -bor 0x40 -bor 0x40000 -bor 0x80000 -bor 0x10000000
$p = Split-Path -Parent $dir
while ($p -and $p -ne $root.TrimEnd('\\') -and $p -ne $root) {
  if (Test-Path -LiteralPath $p) {
    $acl = Get-Acl -LiteralPath $p
    $owner = (New-Object Security.Principal.NTAccount $acl.Owner).Translate([Security.Principal.SecurityIdentifier]).Value
    if ($trusted -notcontains $owner) { "owner|$p|$($acl.Owner)"; exit }
    foreach ($r in $acl.Access) {
      if ($r.AccessControlType -ne 'Allow') { continue }
      if (($r.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
      try { $sid = $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $sid = [string]$r.IdentityReference }
      if ($trusted -contains $sid -or $sid -eq 'S-1-3-0') { continue }
      if (([int64]$r.FileSystemRights -band $danger) -ne 0) { "access|$p|$($r.IdentityReference)"; exit }
    }
  }
  $p = Split-Path -Parent $p
}
'ok'
`;
  const out = (await powershell(script, { timeoutMs: 60_000 })).trim().split(/\r?\n/).pop() ?? "";
  if (out === "ok") return null;
  const [kind, path, who] = out.split("|");
  if (kind === "drive") return `Install on a local fixed drive: ${path}.`;
  if (kind === "owner") return `${path} is owned by ${who}, a non-administrator, who could rename it and swap the program. Choose a folder an administrator created, e.g. under Program Files.`;
  if (kind === "access") return `${who} may delete or re-permission ${path}, and could swap the program. Choose a folder only administrators control, e.g. under Program Files.`;
  return `Couldn't check ${dir}: ${out}`;
}

/**
 * Outside Program Files: Administrators own the folder; SYSTEM and Administrators may change it,
 * Users may read and run it; nothing inherited from above. Needs admin rights.
 */
export async function lockInstallDir(dir: string): Promise<void> {
  const icacls = async (args: string[]) => {
    const r = await run([sys32("icacls.exe"), ...args], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new Error(`icacls ${args[0]}: ${(r.stdout + r.stderr).trim()}`);
  };
  await icacls([dir, "/setowner", "*S-1-5-32-544", "/T", "/C", "/Q"]);
  await icacls([dir, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-32-545:(OI)(CI)RX"]);
  // Everything already inside: drop its own permissions and inherit the folder's.
  if (readdirSync(dir).length) await icacls([join(dir, "*"), "/reset", "/T", "/C", "/Q"]);
}
