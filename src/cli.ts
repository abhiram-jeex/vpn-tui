// Commands: vpn status / on / off / logs / setup / uninstall / help.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { runAdminJob, type AdminJobResult, type SetupResult, type UninstallResult } from "./core/admin";
import { connect, disconnect, getStatus, waitForResult, type Status } from "./core/client";
import { currentUserSid, isAdmin } from "./core/elevate";
import { runElevated, type AdminJob } from "./core/elevated";
import { UserError, type ConfirmSpec, type FlowUi } from "./core/flow";
import type { OcInstall } from "./core/openconnect";
import { phaseLabel, phaseTone, since, until, type PhaseTone } from "./core/format";
import { tailLog } from "./core/log";
import { currentInstallDir, installPaths } from "./core/install";
import { msiInstall, startMsiUninstall } from "./core/msi";
import { COMPANY, DATA_DIR, LOG_FILE } from "./core/paths";
import { sleep } from "./core/proc";
import { startTray } from "./core/tray";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = {
  green: paint("32"),
  yellow: paint("33"),
  red: paint("31"),
  cyan: paint("36"),
  grey: paint("90"),
  bold: paint("1"),
};

function toneColor(t: PhaseTone): (s: string) => string {
  return t === "good" ? c.green : t === "busy" ? c.yellow : t === "bad" ? c.red : t === "setup" ? c.cyan : c.grey;
}

export const USAGE = `VPN-TUI: Fortinet SSL VPN through OpenConnect
By ${COMPANY}

Usage:
  vpn                 open the full-screen app
  vpn status          show status, network, gateway, user, tunnel IP, uptime
  vpn on              connect (or reconnect); also: start, connect, restart
  vpn off             disconnect; also: stop, disconnect
  vpn logs [-f]       last 40 log lines, or follow live (Ctrl+C to stop)
  vpn setup [--dir F] install, update or repair (one UAC prompt); --dir installs to folder F
  vpn setup --openconnect   only (re)install OpenConnect
  vpn uninstall       remove it (one UAC prompt)
  vpn run             the VPN service (the startup task runs this as SYSTEM)
  vpn help            this text

(vpn is vpn-tui.exe under a shorter name; both work.)

Only setup and uninstall need administrator rights. They ask once (UAC) and carry on
in this window.`;

function row(label: string, value: string): string {
  return `  ${label.padEnd(16)}${value}`;
}

export function formatStatus(s: Status): string {
  const lines = [c.bold(c.cyan("VPN-TUI status"))];
  const color = toneColor(phaseTone(s.phase));
  lines.push(row("Status", color(phaseLabel(s.phase)) + (s.message ? `  ${c.grey(s.message)}` : "")));
  if (s.networks.length) lines.push(row("Network", s.networks.join(", ") + (s.networkTrusted ? c.green("  (trusted)") : "")));
  lines.push(row("Gateway", s.gateway || c.grey("not set")));
  lines.push(row("Username", s.user || c.grey("not set")));
  if (s.ip) lines.push(row("Tunnel IP", s.ip));
  if (s.phase === "connected" && s.since) lines.push(row("Connected for", since(s.since)));
  if (s.ocPid) lines.push(row("OpenConnect PID", String(s.ocPid)));
  lines.push(row("Service", s.serviceRunning ? "running" : "not running"));
  if (s.nextRetryAt) lines.push(row("Next retry", until(s.nextRetryAt)));
  if (s.authFailures) lines.push(row("Login failures", `${s.authFailures} of 3`));
  if (s.setupNeeded) lines.push("", c.cyan("  Setup is incomplete: run  vpn setup  (or vpn, then Setup, 2)."));
  else if (!s.configured) lines.push("", c.cyan("  Not configured: run vpn and open Settings (3)."));
  return lines.join("\n");
}

async function cmdStatus(): Promise<number> {
  console.log(formatStatus(await getStatus()));
  return 0;
}

async function cmdOn(): Promise<number> {
  const startedAt = Date.now();
  console.log("Connecting…");
  await connect();
  let lastPhase = "";
  const result = await waitForResult(startedAt, 30_000, (s) => {
    if (s && s.phase !== lastPhase) {
      lastPhase = s.phase;
      console.log(c.grey(`  ${phaseLabel(s.phase)}${s.message ? `: ${s.message}` : ""}`));
    }
  });
  if (result?.phase === "connected") {
    console.log(c.green(`Connected${result.ip ? ` as ${result.ip}` : ""}.`));
    return 0;
  }
  if (result?.phase === "paused") {
    console.log(c.yellow(`${result.message}. It connects by itself when that VPN disconnects.`));
    return 0;
  }
  if (result && (result.phase === "auth-failed" || result.phase === "error" || result.phase === "not-configured")) {
    console.log(c.red(`${phaseLabel(result.phase)}: ${result.message}`));
    return 1;
  }
  console.log(c.yellow(`Not connected yet (${result ? phaseLabel(result.phase) : "no report from the runner"}). It keeps trying in the background; check with: vpn status  or  vpn logs -f`));
  return 0;
}

async function cmdOff(): Promise<number> {
  await disconnect();
  console.log("VPN stopped.");
  return 0;
}

function readFrom(file: string, start: number): { text: string; end: number } {
  const fd = openSync(file, "r");
  try {
    const size = statSync(file).size;
    const len = Math.max(0, size - start);
    const buf = Buffer.alloc(len);
    const n = len ? readSync(fd, buf, 0, len, start) : 0;
    return { text: buf.subarray(0, n).toString("utf8"), end: start + n };
  } finally {
    closeSync(fd);
  }
}

async function cmdLogs(follow: boolean): Promise<number> {
  const lines = tailLog(40);
  if (!lines.length && !existsSync(LOG_FILE)) console.log(c.grey("No log yet."));
  for (const l of lines) console.log(l);
  if (!follow) return 0;
  console.log(c.cyan(`Following ${LOG_FILE} (Ctrl+C to stop)`));
  let pos = existsSync(LOG_FILE) ? statSync(LOG_FILE).size : 0;
  let partial = "";
  for (;;) {
    await sleep(500);
    if (!existsSync(LOG_FILE)) continue;
    const size = statSync(LOG_FILE).size;
    if (size < pos) pos = 0; // rotated
    if (size === pos) continue;
    const { text, end } = readFrom(LOG_FILE, pos);
    pos = end;
    const parts = (partial + text).split(/\r?\n/);
    partial = parts.pop() ?? "";
    for (const l of parts) console.log(l);
  }
}

/** Runs a quick command. Returns the exit code. */
export async function runCli(cmd: string, args: string[]): Promise<number> {
  try {
    switch (cmd) {
      case "status":
        return await cmdStatus();
      case "on":
      case "start":
      case "connect":
      case "restart":
        return await cmdOn();
      case "off":
      case "stop":
      case "disconnect":
        return await cmdOff();
      case "logs":
      case "log":
        return await cmdLogs(args.includes("-f") || args.includes("--follow"));
      default:
        console.log(USAGE);
        return 2;
    }
  } catch (e) {
    console.error(c.red(e instanceof UserError ? e.message : `Error: ${(e as Error).message}`));
    return 1;
  }
}


// ---------------------------------------------------------------------------------------------
// setup / uninstall in the console
// ---------------------------------------------------------------------------------------------

/** Reads one line from the console. */
function readLine(): Promise<string> {
  return new Promise((resolve) => {
    const onData = (d: Buffer) => {
      process.stdin.off("data", onData);
      process.stdin.pause();
      resolve(d.toString("utf8").split(/\r?\n/)[0] ?? "");
    };
    process.stdin.on("data", onData);
    process.stdin.resume();
  });
}

/** Progress on one updating line; questions as y/n prompts. */
export function consoleUi(): FlowUi {
  let progressShown = false;
  const endProgress = () => {
    if (progressShown && process.stdout.isTTY) process.stdout.write("\n");
    progressShown = false;
  };
  return {
    progress(text) {
      if (process.stdout.isTTY) {
        process.stdout.write(`\r\x1b[K${c.grey(`… ${text}`)}`);
        progressShown = true;
      } else {
        console.log(`… ${text}`);
      }
    },
    async confirm(spec: ConfirmSpec) {
      endProgress();
      const color = spec.tone === "danger" ? c.red : spec.tone === "warn" ? c.yellow : c.cyan;
      console.log("");
      console.log(color(c.bold(spec.title)));
      for (const l of spec.lines) console.log(`  ${l}`);
      const yes = spec.yes ?? "Yes";
      if (spec.no === null) {
        process.stdout.write(c.grey("Press Enter to continue. "));
        await readLine();
        return true;
      }
      const def = spec.defaultYes !== false;
      for (;;) {
        process.stdout.write(`${yes}? ${def ? "[Y/n]" : "[y/N]"} `);
        const a = (await readLine()).trim().toLowerCase();
        if (!a) return def;
        if (a === "y" || a === "yes") return true;
        if (a === "n" || a === "no") return false;
      }
    },
  };
}

/** `vpn setup [--openconnect]` and `vpn uninstall`, run in this console (elevated helper if needed). */
export async function runAdminCli(job: AdminJob, opts: { askKeep?: boolean } = {}): Promise<number> {
  const ui = consoleUi();
  try {
    const [admin, sid] = await Promise.all([isAdmin(), currentUserSid()]);
    if (job.task === "uninstall") {
      const sure = await ui.confirm({
        title: "Uninstall?",
        tone: "danger",
        lines: ["This disconnects the VPN and removes the startup task, the PATH entry", `and ${currentInstallDir()}. OpenConnect stays installed.`],
        yes: "Uninstall",
        no: "Cancel",
        defaultYes: false,
      });
      if (!sure) return 0;
      if (opts.askKeep) {
        const del = await ui.confirm({
          title: "Delete your settings too?",
          tone: "warn",
          lines: [`Settings and logs are in ${DATA_DIR}.`, "Keep them to reinstall later without entering the password again."],
          yes: "Delete settings",
          no: "Keep settings",
          defaultYes: false,
        });
        job = { task: "uninstall", keepSettings: !del };
      }
      const msi = await msiInstall();
      if (msi) {
        for (const l of startMsiUninstall(msi, job.keepSettings).lines) console.log(`• ${l}`);
        return 0;
      }
    }
    if (!admin) console.log(c.grey("Administrator rights are needed: approve the UAC prompt. Setup carries on here."));
    const result = admin ? await runAdminJob(job, ui, sid) : await runElevated<AdminJobResult>(job, sid, ui);
    if (process.stdout.isTTY) process.stdout.write("\r\x1b[K");
    if (job.task === "setup") {
      const r = result as SetupResult;
      startTray(installPaths(currentInstallDir()).tray);
      if (r.cancelled) {
        console.log(c.yellow("Setup stopped: OpenConnect wasn't installed."));
        return 1;
      }
      for (const d of r.done.length ? r.done : ["Everything was already set up"]) console.log(c.green(`✔ ${d}`));
      console.log(r.configured ? "The VPN is set up. Use vpn, vpn on, vpn off from any terminal." : "Next: run vpn and enter your VPN settings (Settings, 3).");
    } else if (job.task === "install-openconnect") {
      const oc = result as OcInstall | null;
      console.log(oc ? c.green(`OpenConnect installed: ${oc.exe}`) : c.yellow("OpenConnect wasn't installed."));
    } else {
      for (const l of (result as UninstallResult).lines) console.log(`• ${l}`);
    }
    return 0;
  } catch (e) {
    if (process.stdout.isTTY) process.stdout.write("\r\x1b[K");
    console.error(c.red(e instanceof UserError ? e.message : `Error: ${(e as Error).message}`));
    return 1;
  }
}
