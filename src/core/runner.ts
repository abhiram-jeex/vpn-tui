// `vpn run`: the VPN service. Started at boot by the Scheduled Task as SYSTEM. It owns the tunnel
// (connects, reconnects, backs off), and does the privileged work the app asks for through the
// request queue, so everyday use needs no admin rights. It keeps running when it has nothing to
// do (not configured, disconnected, logins rejected) so the app can always reach it.
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { existsSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname } from "node:path";
import {
  cleanNetworkList,
  ensureDataDir,
  isConfigured,
  isValidNetworkName,
  parseEndpoint,
  readConfig,
  saveConfig,
  validatePassword,
  validateUsername,
  writePublicSettings,
} from "./config";
import { log, logger } from "./log";
import {
  buildArgs,
  certChanged,
  classifyFailure,
  extractPin,
  probePin,
  connectedIp,
  describeInstall,
  findOpenConnect,
  isGuiExe,
  startOpenConnect,
  testLogin,
  type FailureKind,
  type OcSession,
} from "./openconnect";
import { pickOwner, signedInPeople } from "./owner";
import { blockingVpns, onTrustedNetwork, scanNetwork, wintunIndex } from "./othervpn";
import { DATA_DIR, OWN_IMAGE_NAMES, PID_FILE, PROGRAM_FILES, PROGRAM_FILES_X86, REQUEST_DIR } from "./paths";
import { processName } from "./proc";
import { takeRequests, writeResponse, type ServiceRequest, type ServiceResponse } from "./queue";
import { DecryptError, decryptSecret } from "./secret";
import { readState, setNetworkState, touchState, writeState, type Phase } from "./state";
import { killOpenConnect, ourOcPaths } from "./system";

export const MAX_AUTH_FAILURES = 3;
export const MAX_BACKOFF_MS = 300_000;
export const FIRST_BACKOFF_MS = 5_000;
/** A connection that lasted this long was a working one: retry quickly. */
export const LONG_RUN_MS = 120_000;
const NETWORK_POLL_MS = 10_000;
const REQUEST_POLL_MS = 300;
const HEARTBEAT_MS = 5_000;
/** How long an idle service sleeps between checks (requests wake it sooner). */
const IDLE_MS = 60_000;
/** How often to look at the network interfaces for another VPN (a cheap check). */
const OTHER_VPN_POLL_MS = 5_000;
/** How often to look for the first person signed in, while the VPN has no owner. */
const OWNER_POLL_MS = 15_000;
/** Scan for another VPN at least this often even if the interfaces look unchanged. */
const OTHER_VPN_RESCAN_MS = 120_000;

/** The network interfaces with an address, as one comparable string. */
function interfaceSignature(): string {
  const all = networkInterfaces();
  return Object.keys(all)
    .filter((k) => (all[k] ?? []).length > 0)
    .sort()
    .join("|");
}

/**
 * How long to wait before the next attempt.
 *  - rejected login: the maximum (300 s)
 *  - ran 2 minutes or more: 5 s
 *  - otherwise: double the previous delay (5 → 10 → 20 …), up to 300 s; 5 s the first time
 */
export function nextDelay(prevDelayMs: number, ranMs: number, rejected: boolean): number {
  if (rejected) return MAX_BACKOFF_MS;
  if (ranMs >= LONG_RUN_MS) return FIRST_BACKOFF_MS;
  if (prevDelayMs <= 0) return FIRST_BACKOFF_MS;
  return Math.min(prevDelayMs * 2, MAX_BACKOFF_MS);
}

/** Output lines kept per attempt to classify a failure. */
const RECENT_LINES = 40;

/**
 * openconnect itself only exits with 0, 1 or 2. Anything else (Bun reports the low 8 bits of
 * the Windows exit code, e.g. 255 for -1, 5 for an access violation) means the process was
 * terminated from outside, typically by security software, or crashed. Its last messages are
 * then usually missing too: its output to a pipe is buffered and dies with it.
 */
export function abnormalExit(code: number): boolean {
  return code !== 0 && code !== 1 && code !== 2;
}

/** The state message after an attempt that never connected. */
export function failureMessage(kind: FailureKind, endpoint: string, code: number, authFailures: number): string {
  switch (kind) {
    case "auth":
      return `Login rejected (${authFailures} of ${MAX_AUTH_FAILURES})`;
    case "network":
      return `Can't reach ${endpoint} (check the network, host and port)`;
    case "cert":
      return "Certificate not accepted (if it was renewed, Test & save again)";
    case "other":
      return abnormalExit(code)
        ? `openconnect was stopped unexpectedly (exit code ${code}): security software or a crash (see the Windows event log)`
        : `openconnect exited (code ${code})`;
  }
}

function fmtDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

// ---------------------------------------------------------------------------------------------
// Request validation (the requester is a user without admin rights; the service is SYSTEM)
// ---------------------------------------------------------------------------------------------

const PIN = /^(pin-sha256:[A-Za-z0-9+/]{43}=|sha256:[0-9a-fA-F]{64}|sha1:[0-9a-fA-F]{40})$/;

export function validServerCert(v: unknown): v is string {
  return typeof v === "string" && (v === "" || PIN.test(v));
}

function str(v: unknown, max = 2048): string | null {
  return typeof v === "string" && v.length <= max ? v : null;
}

/**
 * The service runs openconnect.exe as SYSTEM, so it only accepts one that only administrators
 * can have put there: openconnect.exe inside Program Files (links resolved). Returns the real
 * path or an error message.
 */
export function checkOpenConnectPath(input: string, roots = [PROGRAM_FILES, PROGRAM_FILES_X86]): { path: string } | { error: string } {
  const p = input.trim().replace(/^"(.*)"$/, "$1");
  if (!p) return { error: "Enter the full path to openconnect.exe." };
  if (isGuiExe(p)) {
    return {
      error: "openconnect-gui.exe is OpenConnect-GUI's graphical app and can't run unattended. Install the command-line openconnect.exe (Setup → o).",
    };
  }
  let real: string;
  try {
    const target = existsSync(p) && statSync(p).isDirectory() ? `${p.replace(/[\\/]+$/, "")}\\openconnect.exe` : p;
    real = realpathSync.native(target);
    if (!statSync(real).isFile()) return { error: `Not a file: ${target}` };
  } catch {
    return { error: `openconnect.exe not found at ${p}` };
  }
  if (basename(real).toLowerCase() !== "openconnect.exe") return { error: "The file must be openconnect.exe." };
  // Compare real paths on both sides: a root given as a short 8.3 name (C:\PROGRA~1, RUNNER~1)
  // or through a link must still match the long path realpath returns.
  const realRoot = (r: string) => {
    try {
      return realpathSync.native(r);
    } catch {
      return r;
    }
  };
  const inRoot = roots.some((r) => real.toLowerCase().startsWith(realRoot(r).replace(/[\\/]+$/, "").toLowerCase() + "\\"));
  if (!inRoot) {
    return { error: `For safety the VPN service only runs openconnect.exe from ${roots[0]}. Install it there (Setup → o).` };
  }
  return { path: real };
}

// ---------------------------------------------------------------------------------------------
// Single-instance lock (runner.pid)
// ---------------------------------------------------------------------------------------------

function ownImageName(): string {
  return basename(process.execPath).toLowerCase();
}

/** Takes runner.pid unless another live service (same program) holds it. */
async function acquireLock(): Promise<boolean> {
  if (existsSync(PID_FILE)) {
    const pid = Number(readFileSync(PID_FILE, "utf8").trim());
    if (pid && pid !== process.pid) {
      const name = await processName(pid);
      const n = name?.toLowerCase();
      if (n && (n === ownImageName() || OWN_IMAGE_NAMES.includes(n))) return false;
    }
  }
  writeFileSync(PID_FILE, String(process.pid), "utf8");
  return true;
}

function releaseLock(): void {
  try {
    if (existsSync(PID_FILE) && Number(readFileSync(PID_FILE, "utf8").trim()) === process.pid) unlinkSync(PID_FILE);
  } catch {
    // ignore
  }
}

async function resolves(host: string): Promise<boolean> {
  if (isIP(host)) return true;
  try {
    await Promise.race([lookup(host), new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8_000))]);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------------------------

/** Runs the service until it's stopped. Returns the process exit code. */
export async function runRunner(opts: { echo?: boolean } = {}): Promise<number> {
  if (!existsSync(DATA_DIR)) return 0;
  logger.echo = opts.echo ?? false;

  let locked = false;
  try {
    locked = await acquireLock();
  } catch (e) {
    console.error(`vpn run must run as SYSTEM or administrator (${(e as Error).message}).`);
    return 1;
  }
  if (!locked) {
    log("Another FortiVpn service is already running; exiting.");
    return 0;
  }

  // Control state, changed by requests.
  let stopping = false;
  /** Whether the user wants the VPN up. Always up at boot. */
  // (asserted, not narrowed: requests change it from callbacks TypeScript can't follow)
  let desired = "up" as "up" | "down";
  /** Set when a request ended the current wait or openconnect run on purpose. */
  let interrupted = false;
  let session: OcSession | null = null;
  let authFailures = 0;
  let prevDelay = 0;
  /** Our tunnel adapter's interface index (from openconnect's output), kept between sessions. */
  let ownIfIndex: number | null = null;
  /** Our gateway's host name; openconnect names its adapter after it. */
  let ownHost = "";
  /** Other connected VPNs to pause for (empty: none, or the OtherVpn setting ignores them). */
  let otherVpns: string[] = [];
  /** The networks this PC is on (Wi-Fi names, or Ethernet network names). */
  let networks: string[] = [];
  /** A changed certificate was already pinned automatically once; don't loop on it. */
  let autoRepinned = false;
  const trustedNow = () => {
    try {
      return onTrustedNetwork(networks, readConfig().TrustedNetworks);
    } catch {
      return false;
    }
  };

  const otherVpnSetting = () => {
    try {
      return readConfig().OtherVpn;
    } catch {
      return "";
    }
  };

  let wake: (() => void) | null = null;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
    });
  /** Ends the current wait or openconnect run so the loop looks at `desired` again. */
  const interrupt = () => {
    interrupted = true;
    session?.kill();
    wake?.();
  };

  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    log("Stop requested.");
    interrupt();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGBREAK", onSignal);

  // ---- requests -----------------------------------------------------------------------------

  async function handle(req: ServiceRequest): Promise<ServiceResponse> {
    switch (req.type) {
      case "ping":
        return { ok: true, phase: readState()?.phase ?? "starting" };

      case "connect": {
        if (!isConfigured(readConfig())) return { ok: false, error: "Enter the VPN settings first (Settings, 3)." };
        log("Connect requested.");
        desired = "up";
        authFailures = 0;
        prevDelay = 0;
        interrupt();
        return { ok: true };
      }

      case "disconnect": {
        log("Disconnect requested.");
        desired = "down";
        const running = session;
        interrupt();
        if (running) await Promise.race([running.done, new Promise((r) => setTimeout(r, 10_000))]);
        try {
          await killOpenConnect(ourOcPaths(readConfig().OpenConnectExe));
        } catch {
          // best effort
        }
        writeState({ phase: "stopped", message: "Disconnected", authFailures });
        return { ok: true };
      }

      case "save-settings": {
        const host = str(req.host, 512);
        const username = str(req.username, 256);
        const serverCert = req.serverCert;
        const cipher = req.passwordCipher === undefined ? "" : str(req.passwordCipher, 16_384);
        if (host === null || username === null || cipher === null) return { ok: false, error: "Invalid request." };
        const ep = parseEndpoint(host);
        if (!ep.ok) return { ok: false, error: ep.error };
        const badUser = validateUsername(username);
        if (badUser) return { ok: false, error: badUser };
        if (!validServerCert(serverCert)) return { ok: false, error: "Invalid certificate pin." };
        if (req.dtls !== undefined && req.dtls !== "on" && req.dtls !== "off") return { ok: false, error: "Invalid request." };
        const cfg = readConfig();
        if (cipher) {
          // Must be our own DPAPI encryption (machine scope, our entropy) of a usable password.
          let plain: string;
          try {
            plain = await decryptSecret(cipher);
          } catch (e) {
            if (e instanceof DecryptError && e.temporary) return { ok: false, error: `${e.message}. Try again.` };
            return { ok: false, error: "The password couldn't be read. Enter it again." };
          }
          const badPw = validatePassword(plain);
          if (badPw || !plain) return { ok: false, error: badPw ?? "Enter the password." };
          cfg.Password = cipher;
        } else if (!cfg.Password) {
          return { ok: false, error: "Enter the password." };
        }
        cfg.Host = host.trim();
        cfg.Username = username.trim();
        cfg.ServerCert = serverCert;
        if (req.dtls !== undefined) cfg.Dtls = req.dtls === "off" ? "off" : "";
        if (!cfg.OpenConnectExe) {
          const oc = findOpenConnect(cfg);
          if (oc) {
            cfg.OpenConnectExe = oc.exe;
            cfg.VpncScript = oc.vpncScript;
          }
        }
        saveConfig(cfg);
        log(
          `Saved settings for ${cfg.Username}@${ep.value.host}:${ep.value.port}` +
            `${cfg.ServerCert ? ` (pinned ${cfg.ServerCert})` : ""}${cfg.Dtls === "off" ? ", DTLS off" : ""}.`,
        );
        return { ok: true };
      }

      case "test-login": {
        const url = str(req.url, 512);
        const username = str(req.username, 256);
        const serverCert = req.serverCert;
        if (url === null || username === null || !validServerCert(serverCert)) return { ok: false, error: "Invalid request." };
        const ep = parseEndpoint(url);
        if (!ep.ok) return { ok: false, error: ep.error };
        const badUser = validateUsername(username);
        if (badUser) return { ok: false, error: badUser };
        const cfg = readConfig();
        if (!cfg.Password) return { ok: false, error: "No password is saved yet. Enter it." };
        const oc = findOpenConnect(cfg);
        if (!oc) return { ok: false, error: "OpenConnect isn't installed. Run Setup (2)." };
        let password: string;
        try {
          password = await decryptSecret(cfg.Password);
        } catch (e) {
          return { ok: false, error: (e as Error).message };
        }
        log(`Testing login for ${username.trim()} at ${ep.value.url} with the saved password (no tunnel).`);
        const r = await testLogin({ exe: oc.exe, url: ep.value.url, username: username.trim(), password, serverCert });
        password = "";
        log(r.ok ? "Login test succeeded." : `Login test failed (${r.failure}).`);
        return { ok: true, result: { ok: r.ok, timedOut: r.timedOut, failure: r.failure, lines: r.lines, exitCode: r.exitCode } };
      }

      case "set-trusted-networks": {
        const list = req.networks;
        if (!Array.isArray(list) || list.length > 50 || !list.every(isValidNetworkName)) return { ok: false, error: "Invalid network names." };
        const cfg = readConfig();
        cfg.TrustedNetworks = cleanNetworkList(list);
        saveConfig(cfg);
        setNetworkState(networks, trustedNow());
        log(`Trusted networks: ${cfg.TrustedNetworks.length ? cfg.TrustedNetworks.join(", ") : "none"}.`);
        return { ok: true };
      }

      case "set-other-vpn": {
        if (typeof req.pause !== "boolean") return { ok: false, error: "Invalid request." };
        const cfg = readConfig();
        cfg.OtherVpn = req.pause ? "" : "ignore";
        saveConfig(cfg);
        log(req.pause ? "This VPN pauses while another VPN is connected." : "This VPN stays connected alongside other VPNs.");
        if (req.pause) {
          lastScan = 0; // if this look fails, the next poll tries again
          void scanOtherVpns(true);
        } else if (otherVpns.length) {
          otherVpns = [];
          wake?.(); // paused for one: connect now
        }
        return { ok: true };
      }

      case "set-cert": {
        if (!validServerCert(req.serverCert)) return { ok: false, error: "Invalid certificate pin." };
        const cfg = readConfig();
        cfg.ServerCert = req.serverCert;
        saveConfig(cfg);
        log(req.serverCert ? `Pinned server certificate: ${req.serverCert}` : "Certificate pin removed (the system trust store decides).");
        return { ok: true };
      }

      case "set-openconnect": {
        const input = str(req.path, 1024);
        if (input === null) return { ok: false, error: "Invalid request." };
        const checked = checkOpenConnectPath(input);
        if ("error" in checked) return { ok: false, error: checked.error };
        const oc = describeInstall(checked.path);
        const cfg = readConfig();
        cfg.OpenConnectExe = oc.exe;
        cfg.VpncScript = oc.vpncScript;
        saveConfig(cfg);
        log(`OpenConnect: ${oc.exe}${oc.vpncScript ? ` (vpnc-script: ${oc.vpncScript})` : ""}`);
        return { ok: true, exe: oc.exe, wintun: oc.wintun, vpncScript: oc.vpncScript, dir: dirname(oc.exe) };
      }

      default:
        return { ok: false, error: "Unknown request." };
    }
  }

  // Control requests run one at a time, in order; a login test (up to a minute) runs alongside.
  let control: Promise<void> = Promise.resolve();
  const dispatch = (req: ServiceRequest) => {
    const run = async () => {
      let res: ServiceResponse;
      try {
        res = await handle(req);
      } catch (e) {
        log(`Request ${req.type} failed: ${(e as Error).message}`);
        res = { ok: false, error: (e as Error).message };
      }
      writeResponse(req.id, res);
    };
    if (req.type === "test-login" || req.type === "ping") void run();
    else control = control.then(run);
  };

  // Another VPN? Look when the set of interfaces changes (or every 2 minutes), not constantly.
  let lastSignature = "";
  let lastScan = 0;
  let scanning = false;
  const scanOtherVpns = async (force: boolean) => {
    if (scanning) return;
    const sig = interfaceSignature();
    if (!force && sig === lastSignature && Date.now() - lastScan < OTHER_VPN_RESCAN_MS) return;
    scanning = true;
    try {
      const scan = await scanNetwork(ownIfIndex, ownHost);
      const found = blockingVpns(scan.otherVpns, otherVpnSetting());
      lastSignature = sig;
      lastScan = Date.now();
      if (scan.networks.join("\n") !== networks.join("\n")) {
        networks = scan.networks;
        log(`Network: ${networks.length ? networks.join(", ") : "none"}${trustedNow() ? " (trusted)" : ""}.`);
      }
      setNetworkState(networks, trustedNow());
      const before = otherVpns.length > 0;
      otherVpns = found;
      if (found.length && !before) {
        log(`Another VPN is connected (${found.join(", ")}); this VPN pauses until it disconnects.`);
        if (desired === "up") interrupt(); // ends the current session or wait; the loop pauses
      } else if (!found.length && before) {
        log("The other VPN disconnected; reconnecting.");
        wake?.();
      }
    } catch (e) {
      log(`Couldn't check for other VPNs: ${(e as Error).message}`);
    } finally {
      scanning = false;
    }
  };
  // Runs while disconnected too, so the Dashboard always shows the current network.
  const otherVpnTimer = setInterval(() => {
    if (!stopping) void scanOtherVpns(false);
  }, OTHER_VPN_POLL_MS);

  // Installed silently by an administrator: the VPN goes to the first person who signs in.
  let ownerCheck = false;
  let ownerProblem = "";
  const ownerTimer = setInterval(() => {
    if (ownerCheck || stopping) return;
    ownerCheck = true;
    control = control.then(async () => {
      try {
        if (readConfig().OwnerSid) return clearInterval(ownerTimer);
        const sid = pickOwner(await signedInPeople());
        if (!sid) return;
        const cfg = readConfig();
        cfg.OwnerSid = sid;
        saveConfig(cfg);
        writePublicSettings(cfg);
        await ensureDataDir(sid);
        log(`The VPN now belongs to ${sid}, the first person signed in after the install.`);
      } catch (e) {
        const msg = `Couldn't choose who may use the VPN: ${(e as Error).message}`;
        if (msg !== ownerProblem) log(msg); // once, not every 15 seconds
        ownerProblem = msg;
      } finally {
        ownerCheck = false;
      }
    });
  }, OWNER_POLL_MS);

  const requestTimer = setInterval(() => {
    for (const req of takeRequests(REQUEST_DIR)) dispatch(req);
  }, REQUEST_POLL_MS);
  const heartbeatTimer = setInterval(() => touchState(), HEARTBEAT_MS);

  // ---- the connection loop ------------------------------------------------------------------

  /** Records why the VPN is down, then idles until a request (or a stop) changes `desired`. */
  const idle = async (phase: Phase, message: string, extra: { gateway?: string; user?: string } = {}) => {
    writeState({ phase, message, authFailures, ...extra });
    desired = "down";
    while (!stopping && desired === "down") {
      interrupted = false;
      await pause(IDLE_MS);
    }
  };

  let exitCode = 0;
  try {
    log("=== FortiVpn service started ===");
    try {
      await ensureDataDir(readConfig().OwnerSid); // repairs the folders and their access if needed
    } catch (e) {
      log(`Startup check: ${(e as Error).message}`);
    }
    writeState({ phase: "starting", message: "Service started", authFailures: 0 }, { reset: true });
    void scanOtherVpns(true);

    try {
      const first = readConfig();
      writePublicSettings(first);
      const killed = await killOpenConnect(ourOcPaths(first.OpenConnectExe));
      for (const pid of killed) log(`Stopped leftover openconnect (PID ${pid}).`);
    } catch (e) {
      log(`Startup check: ${(e as Error).message}`);
    }

    while (!stopping) {
      interrupted = false;
      if (desired === "down") {
        await idle("stopped", "Disconnected");
        continue;
      }

      // 1. Re-read the config every attempt so new settings apply on the next reconnect.
      let cfg;
      try {
        cfg = readConfig();
      } catch (e) {
        const msg = `config.json cannot be read: ${(e as Error).message}`;
        log(msg);
        await idle("error", msg);
        continue;
      }
      if (!isConfigured(cfg)) {
        log("Not configured yet; waiting for settings.");
        await idle("not-configured", "Enter the VPN settings (Settings, 3)");
        continue;
      }
      const ep = parseEndpoint(cfg.Host);
      if (!ep.ok) {
        log(`Invalid host '${cfg.Host}': ${ep.error}`);
        await idle("not-configured", `Invalid host: ${ep.error}`);
        continue;
      }
      const oc = findOpenConnect(cfg);
      if (!oc) {
        log("openconnect.exe not found; waiting for setup.");
        await idle("not-configured", "OpenConnect is not installed (Setup, 2)");
        continue;
      }
      const gateway = ep.value.url;
      const user = cfg.Username;
      const endpoint = `${ep.value.host}:${ep.value.port}`;
      ownHost = ep.value.host;

      // Another VPN connected? Step aside until it disconnects (a fresh look before each attempt).
      await scanOtherVpns(true);
      if (otherVpns.length) {
        writeState({ phase: "paused", message: `Paused: another VPN is connected (${otherVpns[0]})`, gateway, user, authFailures });
        await pause(OTHER_VPN_RESCAN_MS);
        continue;
      }

      // 2. Wait for DNS.
      let waitingLogged = false;
      while (!stopping && !interrupted && !(await resolves(ep.value.host))) {
        if (!waitingLogged) {
          log(`Waiting for network: cannot resolve ${ep.value.host} yet.`);
          waitingLogged = true;
        }
        writeState({ phase: "waiting-network", message: `Cannot resolve ${ep.value.host} yet`, gateway, user, authFailures });
        await pause(NETWORK_POLL_MS);
      }
      if (stopping) break;
      if (interrupted) continue;

      // 3. Decrypt and start openconnect.
      let password: string;
      try {
        password = await decryptSecret(cfg.Password);
      } catch (e) {
        const msg = (e as Error).message;
        log(msg);
        // A timeout says nothing about the password (typical right after sleep): keep trying.
        if (e instanceof DecryptError && e.temporary) {
          if (stopping) break;
          if (interrupted) continue;
          prevDelay = nextDelay(prevDelay, 0, false);
          log(`Trying again in ${Math.round(prevDelay / 1000)} seconds.`);
          writeState({ phase: "reconnecting", message: msg, nextRetryAt: new Date(Date.now() + prevDelay).toISOString(), gateway, user, authFailures });
          await pause(prevDelay);
          continue;
        }
        await idle("error", msg, { gateway, user });
        continue;
      }
      if (stopping) break;
      if (interrupted) continue; // a request arrived while the password was being read
      const args = buildArgs({
        url: gateway,
        username: user,
        serverCert: cfg.ServerCert,
        vpncScript: oc.vpncScript || cfg.VpncScript, // the script next to the exe matches it
        mode: "connect",
        noDtls: cfg.Dtls === "off",
      });
      log(`Connecting to ${gateway} as ${user}.`);
      writeState({ phase: "connecting", message: `Connecting to ${endpoint}`, gateway, user, authFailures });

      let connected = false;
      const recent: string[] = [];
      const startedAt = Date.now();
      const s = startOpenConnect(oc.exe, args, password, (line) => {
        if (!line.trim()) return;
        log(`openconnect: ${line}`);
        recent.push(line);
        if (recent.length > RECENT_LINES) recent.shift();
        const idx = wintunIndex(line);
        if (idx !== null) ownIfIndex = idx;
        const ip = connectedIp(line);
        if (ip && !connected) {
          connected = true;
          authFailures = 0;
          autoRepinned = false;
          writeState({ phase: "connected", message: "Tunnel up", ip, ocPid: s.pid, gateway, user, authFailures: 0 });
        }
      });
      session = s;
      if (interrupted || stopping) s.kill(); // a request arrived while it was starting
      password = "";
      log(`openconnect started (PID ${s.pid}).`);
      if (!connected) writeState({ phase: "connecting", message: `Logging in to ${endpoint}`, ocPid: s.pid, gateway, user, authFailures });

      // 4. Wait for it to end.
      const code = await s.done;
      session = null;
      const ranMs = Date.now() - startedAt;
      log(`openconnect exited with code ${code} after ${fmtDuration(ranMs)}.`);
      if (abnormalExit(code) && !interrupted && !stopping) {
        log(
          "openconnect didn't exit normally (it only exits with 0, 1 or 2), so it was terminated from outside or crashed, " +
            "and its last messages may be missing. Check security software (it may block this unsigned openconnect.exe) " +
            "and the Windows event log (Application: 'Application Error' for openconnect.exe).",
        );
      }
      if (stopping) break;
      if (interrupted) continue; // a connect or disconnect request ended it on purpose

      // 5. Decide what next. Only a login the gateway actually refused counts towards the
      //    limit; an unreachable gateway (no network yet, wrong port) just backs off and retries.
      const kind: FailureKind = connected ? "other" : classifyFailure(recent);
      const loginRejected = kind === "auth";
      if (!connected && kind === "network") log(`Can't reach ${endpoint}.`);
      // The certificate isn't accepted: retrying can't fix that, so wait for the user to review
      // the new certificate (Settings → Reset certificate). Never trust it automatically.
      if (!connected && kind === "cert") {
        const changed = certChanged(recent);
        // On a trusted network, pin the gateway's current certificate by itself (once per
        // change: if that doesn't help either, fall through and ask).
        await scanOtherVpns(true);
        if (trustedNow() && !autoRepinned) {
          const pin = extractPin(recent.join("\n")) ?? (await probePin(oc.exe, gateway));
          if (pin && validServerCert(pin)) {
            const c = readConfig();
            c.ServerCert = pin;
            saveConfig(c);
            autoRepinned = true;
            log(
              `The gateway's certificate ${changed ? "changed" : "isn't trusted"}; on trusted network ${networks.join(", ")} ` +
                `it was pinned automatically: ${pin}`,
            );
            writeState({ phase: "reconnecting", message: "Certificate changed; pinned automatically on a trusted network", gateway, user, authFailures, nextRetryAt: new Date().toISOString() });
            continue;
          }
          log("Couldn't read the gateway's new certificate pin; waiting for a manual Reset certificate.");
        }
        log(
          changed
            ? "The gateway's certificate no longer matches the pinned one. Waiting: review it in Settings → Reset certificate."
            : "The gateway's certificate isn't trusted. Waiting: review and pin it in Settings → Reset certificate.",
        );
        await idle(
          "cert-changed",
          changed
            ? "The gateway's certificate changed: review it in Settings (3) → Reset certificate"
            : "The gateway's certificate isn't trusted: review it in Settings (3) → Reset certificate",
          { gateway, user },
        );
        continue;
      }
      if (loginRejected) {
        authFailures++;
        log(`Login rejected (${authFailures} of ${MAX_AUTH_FAILURES}).`);
        if (authFailures >= MAX_AUTH_FAILURES) {
          log("Stopping retries to avoid locking the account. Fix the password in Settings, then connect.");
          await idle("auth-failed", `Login rejected ${authFailures} times; retries stopped`, { gateway, user });
          continue;
        }
      }
      const delay = nextDelay(prevDelay, ranMs, loginRejected);
      prevDelay = ranMs >= LONG_RUN_MS && !loginRejected ? 0 : delay;

      // 6. Wait and try again.
      log(`Reconnecting in ${Math.round(delay / 1000)} seconds.`);
      writeState({
        phase: "reconnecting",
        message: connected ? `openconnect exited (code ${code})` : failureMessage(kind, endpoint, code, authFailures),
        nextRetryAt: new Date(Date.now() + delay).toISOString(),
        gateway,
        user,
        authFailures,
      });
      await pause(delay);
    }

    writeState({ phase: "stopped", message: "Service stopped" });
    return 0;
  } catch (e) {
    const msg = (e as Error).message;
    log(`Error: ${msg}`);
    writeState({ phase: "error", message: msg });
    exitCode = 1; // non-zero: Task Scheduler restarts the service in a minute
    return exitCode;
  } finally {
    clearInterval(requestTimer);
    clearInterval(heartbeatTimer);
    clearInterval(otherVpnTimer);
    clearInterval(ownerTimer);
    session?.kill();
    log("=== FortiVpn service stopped ===");
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGBREAK", onSignal);
    releaseLock();
  }
}
