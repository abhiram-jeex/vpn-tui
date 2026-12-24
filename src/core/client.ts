// What the app does as the signed-in user, without admin rights: read the status, settings and
// log the service publishes, and ask the service to connect, disconnect or save settings.
import { existsSync } from "node:fs";
import { getCertificate, type CertInfo } from "./cert";
import { isValidSid, joinHostPort, parseEndpoint, readPublicSettings, validatePassword, validateUsername, type PublicSettings } from "./config";
import { UserError, type FlowUi } from "./flow";
import { findOpenConnect, guiOnlyInstalled, openConnectVersion, probePin, testLogin, type FailureKind, type OcInstall } from "./openconnect";
import { DATA_DIR, LEGACY_DATA_DIR, LEGACY_INSTALL_DIR, isCompiled, samePath } from "./paths";
import { currentInstallDir, installPaths } from "./install";
import { sleep } from "./proc";
import { sendRequest } from "./queue";
import { encryptSecret } from "./secret";
import { FINAL_PHASES, heartbeatAge, readState, type Phase, type RunnerState } from "./state";
import { getSnapshot, machinePath, pathHasDir, taskIsCurrent, type Snapshot } from "./system";
import { existingLegacyFiles, sameFile } from "./admin";

/** The service is alive if its last heartbeat is newer than this. */
export const ALIVE_SECONDS = 20;

// ---------------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------------

export type DisplayPhase = Phase | "not-setup";

export interface Status {
  phase: DisplayPhase;
  message: string;
  gateway: string;
  user: string;
  ip: string;
  /** ISO time the phase began. */
  since: string;
  ocPid: number;
  nextRetryAt: string;
  authFailures: number;
  /** The service answered recently. */
  serviceRunning: boolean;
  /** vpn-tui.exe is installed and the service has published its settings. */
  installed: boolean;
  configured: boolean;
  ocInstalled: boolean;
  /** Something setup should fix (not installed, OpenConnect missing). */
  setupNeeded: boolean;
  /** The networks this PC is on (Wi-Fi names, or Ethernet network names); empty if unknown. */
  networks: string[];
  /** One of them is trusted (a changed certificate is then pinned automatically). */
  networkTrusted: boolean;
}

export function settingsConfigured(s: PublicSettings | null): boolean {
  return Boolean(s && s.Host && s.Username && s.HasPassword);
}

/** Combines the service's state with what's installed. A stale state from a dead service shows as not running. */
export function deriveStatus(
  state: RunnerState | null,
  settings: PublicSettings | null,
  installed: boolean,
  ocFound: boolean,
  now = Date.now(),
): Status {
  const alive = heartbeatAge(state, now) < ALIVE_SECONDS;
  const configured = settingsConfigured(settings);
  const setupNeeded = !installed || !ocFound;
  let phase: DisplayPhase;
  let message: string;
  if (!installed) {
    phase = "not-setup";
    message = "Run Setup (2)";
  } else if (!alive) {
    phase = "error";
    message = "The VPN service isn't running (it starts 30 s after boot; if it doesn't, run Setup again)";
  } else {
    phase = state!.phase;
    message = state!.message;
  }
  const fromState = alive && state;
  const live = phase === "connected" || phase === "connecting";
  return {
    phase,
    message,
    gateway: (fromState && state.gateway) || settings?.Host || "",
    user: (fromState && state.user) || settings?.Username || "",
    ip: fromState && phase === "connected" ? state.ip : "",
    since: fromState ? state.since : "",
    ocPid: fromState && live ? state.ocPid : 0,
    nextRetryAt: fromState && phase === "reconnecting" ? state.nextRetryAt : "",
    authFailures: fromState ? state.authFailures : 0,
    serviceRunning: alive,
    installed,
    configured,
    ocInstalled: ocFound,
    setupNeeded,
    networks: fromState ? state.networks : [],
    networkTrusted: fromState ? state.networkTrusted : false,
  };
}

export function isInstalled(settings: PublicSettings | null): boolean {
  return settings !== null && (existsSync(installPaths(settings.InstallDir || undefined).exe) || !isCompiled());
}

export async function getStatus(): Promise<Status> {
  const settings = readPublicSettings();
  const ocFound = findOpenConnect(settings ?? undefined) !== null;
  return deriveStatus(readState(), settings, isInstalled(settings), ocFound);
}

/** The settings without the password, as the service published them. */
export function readSettings(): PublicSettings | null {
  return readPublicSettings();
}

// ---------------------------------------------------------------------------------------------
// Connect / disconnect
// ---------------------------------------------------------------------------------------------

export async function connect(): Promise<void> {
  await sendRequest("connect");
}

export async function disconnect(): Promise<void> {
  await sendRequest("disconnect", {}, { timeoutMs: 30_000 });
}

/**
 * Waits until the service reports a result (connected or a final phase) after `startedAt`,
 * or the timeout passes. Returns the last state seen.
 */
export async function waitForResult(
  startedAt: number,
  timeoutMs = 30_000,
  onTick?: (s: RunnerState | null) => void,
): Promise<RunnerState | null> {
  const deadline = Date.now() + timeoutMs;
  let last: RunnerState | null = null;
  while (Date.now() < deadline) {
    await sleep(1000);
    const s = readState();
    if (s && Date.parse(s.updatedAt) >= startedAt - 1000) {
      last = s;
      onTick?.(s);
      if (s.phase === "connected" || s.phase === "paused" || (s.phase !== "stopped" && FINAL_PHASES.includes(s.phase))) return s;
    } else {
      onTick?.(null);
    }
  }
  return last;
}

/** `p` on the Setup screen: the service checks and saves the path (Program Files only). */
export async function setOpenConnectPath(path: string): Promise<{ exe: string; wintun: boolean }> {
  const res = await sendRequest("set-openconnect", { path });
  return { exe: String(res.exe ?? path), wintun: Boolean(res.wintun) };
}

// ---------------------------------------------------------------------------------------------
// Setup checklist (works with or without admin rights; more detail with)
// ---------------------------------------------------------------------------------------------

export type CheckStatus = "ok" | "missing" | "warn";

export interface CheckItem {
  id: "data" | "exe" | "openconnect" | "service" | "path" | "tray" | "legacy" | "settings";
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface SetupReport {
  items: CheckItem[];
  oc: OcInstall | null;
  /** Whether this running copy is the installed vpn-tui.exe. */
  runningInstalled: boolean;
}

export async function setupChecklist(admin: boolean, mySid: string): Promise<SetupReport> {
  const settings = readPublicSettings();
  const state = readState();
  const alive = heartbeatAge(state) < ALIVE_SECONDS;
  let snap: Snapshot | null = null;
  if (admin) {
    try {
      snap = await getSnapshot(0);
    } catch {
      snap = null;
    }
  }
  const items: CheckItem[] = [];

  // 1. Data folder and who may use the VPN
  const owner = settings?.OwnerSid ?? "";
  if (!existsSync(DATA_DIR)) {
    items.push({ id: "data", label: "Data folder", status: "missing", detail: `${DATA_DIR} doesn't exist` });
  } else if (!settings) {
    items.push({
      id: "data",
      label: "Data folder",
      status: "warn",
      detail: admin ? "Not prepared for use without admin rights yet" : "This account can't read it (setup prepares it)",
    });
  } else if (!owner || !isValidSid(owner)) {
    items.push({ id: "data", label: "Data folder", status: "warn", detail: "No account is set to use the VPN without admin rights" });
  } else if (owner !== mySid) {
    items.push({ id: "data", label: "Data folder", status: "warn", detail: "Set up for another Windows account (run setup from this one to take over)" });
  } else {
    items.push({ id: "data", label: "Data folder", status: "ok", detail: "This account can use the VPN without admin rights" });
  }

  // 2. vpn-tui.exe
  const INSTALL_DIR = currentInstallDir();
  const INSTALLED_EXE = installPaths(INSTALL_DIR).exe;
  const runningInstalled = isCompiled() && samePath(process.execPath, INSTALLED_EXE);
  if (runningInstalled) {
    items.push({ id: "exe", label: "vpn-tui.exe installed", status: "ok", detail: `${INSTALLED_EXE} (this copy)` });
  } else if (!isCompiled()) {
    items.push({
      id: "exe",
      label: "vpn-tui.exe installed",
      status: existsSync(INSTALLED_EXE) ? "ok" : "warn",
      detail: existsSync(INSTALLED_EXE) ? `${INSTALLED_EXE} (this is a dev run under Bun)` : "Dev run under Bun: build vpn-tui.exe and run it to install",
    });
  } else if (!existsSync(INSTALLED_EXE)) {
    items.push({ id: "exe", label: "vpn-tui.exe installed", status: "missing", detail: `Not in ${INSTALL_DIR}` });
  } else if (await sameFile(process.execPath, INSTALLED_EXE)) {
    items.push({ id: "exe", label: "vpn-tui.exe installed", status: "ok", detail: `${INSTALLED_EXE} (same as this copy)` });
  } else {
    items.push({ id: "exe", label: "vpn-tui.exe installed", status: "warn", detail: `${INSTALLED_EXE} differs from this copy (a updates it)` });
  }

  // 3. OpenConnect
  const oc = findOpenConnect(settings ?? undefined);
  if (oc) {
    const version = await openConnectVersion(oc.exe);
    const parts = [oc.exe, version, `Wintun ${oc.wintun ? "✔" : "✖"}`, `vpnc-script ${oc.vpncScript ? "✔" : "✖"}`];
    items.push({ id: "openconnect", label: "OpenConnect", status: oc.wintun && oc.vpncScript ? "ok" : "warn", detail: parts.join(" · ") });
  } else {
    items.push({
      id: "openconnect",
      label: "OpenConnect",
      status: "missing",
      detail: guiOnlyInstalled()
        ? "OpenConnect-GUI has no command-line openconnect.exe (o installs it)"
        : "Not found (o installs it)",
    });
  }

  // 4. The service (startup task)
  if (snap && !snap.task) {
    items.push({ id: "service", label: "VPN service", status: "missing", detail: "Startup task not registered" });
  } else if (snap && !taskIsCurrent(snap.task, INSTALLED_EXE)) {
    items.push({ id: "service", label: "VPN service", status: "warn", detail: "Startup task runs an older version (a updates it)" });
  } else if (alive) {
    items.push({ id: "service", label: "VPN service", status: "ok", detail: "Running as SYSTEM; starts at boot" });
  } else if (settings || snap?.task) {
    items.push({ id: "service", label: "VPN service", status: "warn", detail: "Not running (a starts it)" });
  } else {
    items.push({ id: "service", label: "VPN service", status: "missing", detail: "Not installed" });
  }

  // 5. PATH
  let path: string[] | null = snap?.path ?? null;
  if (!path) {
    try {
      path = await machinePath();
    } catch {
      path = null;
    }
  }
  if (!path) items.push({ id: "path", label: "vpn on PATH", status: "warn", detail: "Unknown" });
  else if (pathHasDir(path, INSTALL_DIR)) items.push({ id: "path", label: "vpn on PATH", status: "ok", detail: `${INSTALL_DIR} is on the system PATH` });
  else items.push({ id: "path", label: "vpn on PATH", status: "missing", detail: `${INSTALL_DIR} is not on the system PATH` });

  // 6. The tray icon
  if (existsSync(installPaths(INSTALL_DIR).tray)) items.push({ id: "tray", label: "Tray icon", status: "ok", detail: "Starts when you sign in" });
  else items.push({ id: "tray", label: "Tray icon", status: "missing", detail: "Not installed (a installs it)" });

  // 7. Earlier versions
  const legacy = existingLegacyFiles();
  const legacyOnPath = path ? pathHasDir(path, LEGACY_INSTALL_DIR) : false;
  const legacyData = existsSync(LEGACY_DATA_DIR);
  if (legacyData) items.push({ id: "legacy", label: "Earlier versions", status: "warn", detail: `${LEGACY_DATA_DIR} (setup moves its settings here)` });
  else if (legacy.length === 0 && !legacyOnPath) items.push({ id: "legacy", label: "Earlier versions", status: "ok", detail: "None left" });
  else items.push({ id: "legacy", label: "Earlier versions", status: "warn", detail: `${LEGACY_INSTALL_DIR} (setup removes it)` });

  // 8. Settings
  if (settingsConfigured(settings)) {
    const ep = parseEndpoint(settings!.Host);
    items.push({ id: "settings", label: "Settings", status: "ok", detail: `${settings!.Username} @ ${ep.ok ? `${ep.value.host}:${ep.value.port}` : settings!.Host}` });
  } else {
    items.push({ id: "settings", label: "Settings", status: "missing", detail: "Not entered yet (Settings, 3)" });
  }

  return { items, oc, runningInstalled };
}

// ---------------------------------------------------------------------------------------------
// Settings: Test & save
// ---------------------------------------------------------------------------------------------

export interface SettingsInput {
  /** Host name or https:// URL (may include a realm path). */
  host: string;
  /** Port; empty means 443, or the port written in host. */
  port: string;
  username: string;
  /** Newly typed password; empty means keep the saved one. */
  password: string;
  /** DTLS (UDP) on or off; leave out to keep the saved choice. */
  dtls?: boolean;
}

export interface SaveResult {
  saved: boolean;
  connected: boolean;
  message: string;
}

function certLines(c: CertInfo): string[] {
  return [
    `Subject:  ${c.subject}`,
    `Issuer:   ${c.issuer}`,
    `Valid:    ${c.validFrom}  to  ${c.validTo}`,
    `SHA-256:  ${c.sha256}`,
    `Trusted:  ${c.trusted ? "yes" : `no (${c.problem})`}`,
  ];
}

async function pinFor(exe: string, url: string, cert: CertInfo | null, ui: FlowUi): Promise<string> {
  ui.progress("Getting the certificate pin from OpenConnect…");
  const pin = await probePin(exe, url);
  if (pin) return pin;
  if (cert) return `sha256:${cert.sha256}`;
  throw new UserError("Could not get the certificate pin.");
}

/** Title and explanation for a failed login test. */
export function loginFailureText(kind: FailureKind, endpoint: string): { title: string; text: string } {
  switch (kind) {
    case "network":
      return { title: "Can't reach the gateway", text: `Nothing answered at ${endpoint}. Check the host and port, and that this network can reach the VPN.` };
    case "cert":
      return { title: "Certificate not accepted", text: "OpenConnect didn't accept the gateway's certificate." };
    case "auth":
      return {
        title: "Login rejected",
        text: "The gateway didn't accept the login: wrong username or password, or it asked for a step (such as a token) that can't be answered unattended.",
      };
    case "other":
      return { title: "Test login failed", text: "The test login did not succeed." };
  }
}

/** Checks the input before anything slow runs. Returns an error message or null. */
export function validateSettings(input: SettingsInput, hasSavedPassword: boolean): string | null {
  const joined = joinHostPort(input.host, input.port);
  if (!joined.ok) return joined.error;
  const u = validateUsername(input.username);
  if (u) return u;
  if (!input.password && !hasSavedPassword) return "Enter the password.";
  return validatePassword(input.password);
}

interface LoginOutcome {
  ok: boolean;
  failure: FailureKind;
  certFailure: boolean;
  lines: string[];
}

/** Tests the login: with the typed password here, or with the saved one by the service. */
async function runLoginTest(oc: OcInstall, url: string, username: string, password: string, serverCert: string): Promise<LoginOutcome> {
  if (password) {
    const r = await testLogin({ exe: oc.exe, url, username, password, serverCert });
    return { ok: r.ok, failure: r.failure, certFailure: r.certFailure, lines: r.lines };
  }
  const res = await sendRequest("test-login", { url, username, serverCert }, { timeoutMs: 100_000 });
  const r = (res.result ?? {}) as Partial<LoginOutcome>;
  const failure = (r.failure ?? "other") as FailureKind;
  return { ok: Boolean(r.ok), failure, certFailure: failure === "cert", lines: Array.isArray(r.lines) ? r.lines.map(String) : [] };
}

export async function testAndSave(input: SettingsInput, ui: FlowUi): Promise<SaveResult> {
  const settings = readPublicSettings();
  if (!settings) throw new UserError("The VPN isn't set up yet. Open Setup (2) and press a.");
  const invalid = validateSettings(input, settings.HasPassword);
  if (invalid) throw new UserError(invalid);
  const joined = joinHostPort(input.host, input.port);
  if (!joined.ok) throw new UserError(joined.error);
  const hostField = joined.value;
  const ep = parseEndpoint(hostField);
  if (!ep.ok) throw new UserError(ep.error);
  const { url, host, port } = ep.value;
  const username = input.username.trim();
  const oc = findOpenConnect(settings);
  if (!oc) throw new UserError("OpenConnect isn't installed. Run Setup (2) first.");

  // Certificate
  ui.progress(`Reading the certificate of ${host}:${port}…`);
  let cert: CertInfo | null = null;
  try {
    cert = await getCertificate(host, port);
  } catch (e) {
    const go = await ui.confirm({
      title: "Can't read the gateway certificate",
      tone: "warn",
      lines: [(e as Error).message, "", "The login test will probably fail too. Continue anyway?"],
      yes: "Continue",
      no: "Cancel",
      defaultYes: false,
    });
    if (!go) return { saved: false, connected: false, message: "Cancelled" };
  }

  let serverCert = "";
  if (cert) {
    let pin: boolean;
    if (cert.trusted) {
      pin = await ui.confirm({
        title: "Pin this certificate?",
        tone: "info",
        lines: [
          ...certLines(cert),
          "",
          "Pinning blocks a look-alike gateway even if it has a valid certificate,",
          "but you must save these settings again whenever the certificate is renewed.",
        ],
        yes: "Pin",
        no: "Don't pin",
        defaultYes: Boolean(settings.ServerCert),
      });
    } else {
      pin = await ui.confirm({
        title: "Certificate not trusted",
        tone: "warn",
        lines: [
          ...certLines(cert),
          "",
          "This certificate isn't trusted (common for self-signed FortiGate certificates).",
          "Check the SHA-256 above with your IT team before trusting it.",
        ],
        yes: "Trust and pin",
        no: "Cancel",
        defaultYes: false,
      });
      if (!pin) return { saved: false, connected: false, message: "Cancelled: certificate not trusted" };
    }
    if (pin) serverCert = await pinFor(oc.exe, url, cert, ui);
  }

  // Login test
  ui.progress(input.password ? "Testing the login (no tunnel)…" : "Testing the login with the saved password (no tunnel)…");
  let result = await runLoginTest(oc, url, username, input.password, serverCert);
  if (!result.ok && !serverCert && result.certFailure) {
    const retry = await ui.confirm({
      title: "Certificate not accepted by OpenConnect",
      tone: "warn",
      lines: ["OpenConnect could not verify the certificate on its own.", ...(cert ? ["", ...certLines(cert)] : []), "", "Pin this certificate and try again?"],
      yes: "Pin and retry",
      no: "No",
      defaultYes: true,
    });
    if (retry) {
      serverCert = await pinFor(oc.exe, url, cert, ui);
      ui.progress("Testing the login again…");
      result = await runLoginTest(oc, url, username, input.password, serverCert);
    }
  }

  if (!result.ok) {
    const why = loginFailureText(result.failure, `${host}:${port}`);
    const save = await ui.confirm({
      title: why.title,
      tone: "danger",
      lines: [
        why.text,
        "",
        "Last openconnect lines:",
        ...(result.lines.slice(-8).length ? result.lines.slice(-8) : ["(no output)"]),
        "",
        "Save these settings anyway?",
      ],
      yes: "Save anyway",
      no: "Don't save",
      defaultYes: false,
    });
    if (!save) return { saved: false, connected: false, message: "Settings not saved" };
  }

  // Save: the password is encrypted here (machine-scope DPAPI works for any user) and only the
  // encrypted value goes to the service.
  ui.progress("Saving…");
  const fields: Record<string, unknown> = { host: hostField, username, serverCert };
  if (input.dtls !== undefined) fields.dtls = input.dtls ? "on" : "off";
  if (input.password) fields.passwordCipher = await encryptSecret(input.password);
  await sendRequest("save-settings", fields, { timeoutMs: 30_000 });

  const now = await ui.confirm({
    title: "Settings saved",
    tone: "info",
    lines: [result.ok ? "The login test succeeded." : "Saved without a successful login test.", "", "Connect now?"],
    yes: "Connect",
    no: "Later",
    defaultYes: true,
  });
  if (now) {
    ui.progress("Connecting…");
    await connect();
    return { saved: true, connected: true, message: "Saved; connecting" };
  }
  return { saved: true, connected: false, message: "Settings saved" };
}

// ---------------------------------------------------------------------------------------------
// Reset certificate: review the gateway's current certificate and pin it
// ---------------------------------------------------------------------------------------------

export interface ResetCertResult {
  pinned: boolean;
  connected: boolean;
  message: string;
}

/**
 * Reads the certificate the gateway presents now, shows it next to the pinned one and pins it
 * if you confirm (never automatically: a changed certificate can also mean a fake gateway).
 */
export async function resetCertificate(ui: FlowUi): Promise<ResetCertResult> {
  const settings = readPublicSettings();
  if (!settings || !settings.Host) throw new UserError("Enter and save the VPN settings first (Settings, 3).");
  const ep = parseEndpoint(settings.Host);
  if (!ep.ok) throw new UserError(ep.error);
  const { url, host, port } = ep.value;
  const oc = findOpenConnect(settings);
  if (!oc) throw new UserError("OpenConnect isn't installed. Run Setup (2) first.");

  ui.progress(`Reading the certificate of ${host}:${port}…`);
  let cert: CertInfo;
  try {
    cert = await getCertificate(host, port);
  } catch (e) {
    throw new UserError(`Can't read the gateway's certificate: ${(e as Error).message}`);
  }
  const pin = await pinFor(oc.exe, url, cert, ui);
  const current = settings.ServerCert;
  const same = Boolean(current) && (current === pin || current.toLowerCase() === `sha256:${cert.sha256}`);
  const ok = await ui.confirm({
    title: same ? "Certificate unchanged" : "Trust this certificate?",
    tone: same ? "info" : "warn",
    lines: [
      ...certLines(cert),
      `Pin:      ${pin}`,
      "",
      same
        ? "This is the certificate that's pinned now."
        : current
          ? `It's different from the pinned one (${current}).`
          : "No certificate is pinned now.",
      "Check the SHA-256 above with your IT team before trusting a new certificate.",
    ],
    yes: same ? "Pin again" : "Trust and pin",
    no: "Cancel",
    defaultYes: false,
  });
  if (!ok) return { pinned: false, connected: false, message: "Certificate not changed" };
  await sendRequest("set-cert", { serverCert: pin });
  const now = await ui.confirm({
    title: "Certificate pinned",
    tone: "info",
    lines: [pin, "", "Connect now?"],
    yes: "Connect",
    no: "Later",
    defaultYes: true,
  });
  if (now) {
    ui.progress("Connecting…");
    await connect();
    return { pinned: true, connected: true, message: "Certificate pinned; connecting" };
  }
  return { pinned: true, connected: false, message: "Certificate pinned" };
}

/** Saves the trusted networks (the service checks the names). */
export async function setTrustedNetworks(networks: string[]): Promise<void> {
  await sendRequest("set-trusted-networks", { networks });
}

/** Whether this VPN pauses while another VPN is connected (applies straight away). */
export async function setPauseForOtherVpn(pause: boolean): Promise<void> {
  await sendRequest("set-other-vpn", { pause });
}
