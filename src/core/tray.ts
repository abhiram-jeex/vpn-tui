// The tray icon, vpn-tray.exe (source in tray/, built by scripts/build-tray.ps1). vpn-tui.exe
// carries it inside; setup puts it in the install folder and starts it at every sign-in.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InstallPaths } from "./install";
import { log } from "./log";
import { SYSTEM_ROOT } from "./paths";
import { powershell, psq, sleep } from "./proc";

/** The vpn-tray.exe inside this program; null in a dev run where it hasn't been built. */
export async function embeddedTray(): Promise<Buffer | null> {
  try {
    const m = await import("../../dist/vpn-tray.exe", { with: { type: "file" } });
    return readFileSync(m.default);
  } catch {
    return null;
  }
}

/**
 * Closes every vpn-tray.exe running from `dir`, for all signed-in users: they leave by themselves
 * when vpn-tray.stop appears next to them; whatever is left after `waitSeconds` is ended.
 */
export async function stopTray(dir: string, waitSeconds = 8): Promise<void> {
  if (!existsSync(join(dir, "vpn-tray.exe"))) return;
  await powershell(`
$exe = ${psq(join(dir, "vpn-tray.exe"))}
$stop = ${psq(join(dir, "vpn-tray.stop"))}
function Get-Tray { @(Get-Process -Name 'vpn-tray' -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe }) }
if ((Get-Tray).Count) {
  try {
    Set-Content -LiteralPath $stop -Value ''
    $deadline = (Get-Date).AddSeconds(${waitSeconds})
    while ((Get-Tray).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
    Get-Tray | Stop-Process -Force -ErrorAction SilentlyContinue
  } finally { Remove-Item -LiteralPath $stop -Force -ErrorAction SilentlyContinue }
}
`);
}

/** Renames `from` over `to`, retrying: Windows keeps a program's file locked for a moment after it has ended. */
export async function replaceFile(from: string, to: string, tries = 40): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (i >= tries) throw e;
      await sleep(250);
    }
  }
}

/** Installs or updates vpn-tray.exe. Returns true if it changed. */
export async function installTray(paths: InstallPaths): Promise<boolean> {
  const wanted = await embeddedTray();
  if (!wanted) return false;
  if (existsSync(paths.tray) && readFileSync(paths.tray).equals(wanted)) return false;
  await stopTray(paths.dir);
  const tmp = `${paths.tray}.new`;
  writeFileSync(tmp, wanted);
  await replaceFile(tmp, paths.tray);
  log(`Installed ${paths.tray}.`);
  return true;
}

/**
 * Starts the tray icon at sign-in for every user (it closes itself for accounts that may not use
 * the VPN), or no longer with null. Returns true if that changed. Needs admin rights.
 */
export async function setTrayAutostart(exe: string | null): Promise<boolean> {
  const out = await powershell(`
$name = 'VPN-TUI Tray'
$key = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run')
try {
  $old = [string]$key.GetValue($name, '')
  $new = ${exe ? psq(`"${exe}"`) : "''"}
  if ($old -ceq $new) { 'same' }
  elseif ($new) { $key.SetValue($name, $new); 'changed' }
  else { $key.DeleteValue($name, $false); 'changed' }
} finally { $key.Close() }
`);
  return out.trim() === "changed";
}

/**
 * Shows the tray icon now (a second copy closes itself). Through Explorer, so it runs as the
 * signed-in user without admin rights even if this process has them.
 */
export function startTray(exe: string): void {
  if (!existsSync(exe)) return;
  const child = spawn(join(SYSTEM_ROOT, "explorer.exe"), [exe], { detached: true, stdio: "ignore" });
  child.on("error", () => {}); // it starts at the next sign-in anyway
  child.unref();
}
