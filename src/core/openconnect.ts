// OpenConnect: find it, build its arguments, read its output, test a login and get the certificate pin.
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "./config";
import { parseEndpoint } from "./config";
import { OC_EXE, OC_GUI_DIR, OC_GUI_EXE, PROGRAM_FILES_X86 } from "./paths";
import { LineSplitter, run } from "./proc";

// ---------------------------------------------------------------------------------------------
// Output parsing (patterns proven in the PowerShell version)
// ---------------------------------------------------------------------------------------------

/** Lines that --authenticate prints. COOKIE is a live session token: never log or show these. */
const SECRET_LINE = /^\s*(COOKIE|FINGERPRINT|CONNECT_URL|HOST|RESOLVE)=/i;
const SECRET_ANYWHERE = /SVPNCOOKIE|\bwebvpn=/i;
/** The gateway said no to the username or password. */
const LOGIN_FAILURE = /(login failed|authentication failed|invalid (user|credential|password)|permission denied|unauthori[sz]ed)/i;
/**
 * openconnect's closing lines when authentication didn't finish. They also follow network and
 * certificate failures, so on their own they only count once the gateway was reached.
 */
const AUTH_INCOMPLETE = /(failed to complete authentication|user input required in non-interactive mode)/i;
const CERT_FAILURE = /(certificate|didn.t match|untrusted|unknown issuer|signer not found)/i;
/** The gateway couldn't be reached at all (DNS, refused, timed out, no route). */
const NETWORK_FAILURE =
  /(failed to connect to|getaddrinfo failed|failed to resolve|could not resolve|actively refused|connection refused|did not properly respond|connection timed out|no route to host|network is unreachable|failed to reconnect to host)/i;
const CONNECTED_IP = /\b(?:Configured|Connected) as\s+([0-9A-Fa-f][0-9A-Fa-f.:]*[0-9A-Fa-f])/i;

/** A pin that can never match, used to make openconnect report the real one. */
export const DUMMY_PIN = "pin-sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

export function isSecretLine(line: string): boolean {
  return SECRET_LINE.test(line) || SECRET_ANYWHERE.test(line);
}

export function isLoginFailure(line: string): boolean {
  return LOGIN_FAILURE.test(line);
}

export function isCertFailure(line: string): boolean {
  return CERT_FAILURE.test(line);
}

export function isNetworkFailure(line: string): boolean {
  return NETWORK_FAILURE.test(line);
}

export type FailureKind = "network" | "cert" | "auth" | "other";

/** openconnect logs this once the TLS connection (and any pin) was accepted. */
const TLS_UP = /Connected to HTTPS on /i;
/** The pinned certificate no longer matches what the gateway presents. */
const PIN_MISMATCH = /fingerprint\(s\) specified via --servercert match|didn.t match/i;

/** A certificate failure caused by the gateway presenting a different certificate than the pinned one. */
export function certChanged(lines: string[]): boolean {
  return lines.some((l) => PIN_MISMATCH.test(l));
}

/**
 * Why an openconnect run that never connected failed, from its output:
 *  - cert:    the certificate wasn't accepted
 *  - network: the gateway couldn't be reached (wrong host or port, no network, firewall)
 *  - auth:    the gateway was reached and the login didn't succeed (wrong password, or a
 *             step --non-inter can't answer, such as a token)
 *  - other:   anything else
 * Only "auth" should count towards the limit on rejected logins.
 */
export function classifyFailure(lines: string[]): FailureKind {
  // A self-signed gateway always logs "certificate verify failed: signer not found" before its
  // pin is checked; it's only a certificate failure if the HTTPS connection never came up.
  if (lines.some(isCertFailure) && !lines.some((l) => TLS_UP.test(l))) return "cert";
  if (lines.some(isNetworkFailure)) return "network";
  if (lines.some((l) => isLoginFailure(l) || AUTH_INCOMPLETE.test(l))) return "auth";
  return "other";
}

/** The tunnel IP from "Configured as 10.0.0.5, …" or "Connected as 10.0.0.5, …", else null. */
export function connectedIp(line: string): string | null {
  const m = CONNECTED_IP.exec(line);
  return m ? m[1]! : null;
}

/** The server's pin from openconnect's "didn't match" output, ignoring our dummy pin. */
export function extractPin(output: string): string | null {
  for (const m of output.matchAll(/pin-sha256:[A-Za-z0-9+/]{43}=/g)) {
    if (m[0] !== DUMMY_PIN) return m[0];
  }
  return null;
}

/** First line of `openconnect --version`, e.g. "OpenConnect version v9.12". */
export function parseVersion(output: string): string {
  const line = output.split(/\r?\n/).find((l) => /openconnect version/i.test(l));
  return (line ?? output.split(/\r?\n/)[0] ?? "").trim();
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

export type OcMode = "connect" | "authenticate" | "probe";

export interface ArgsInput {
  url: string;
  username: string;
  serverCert: string;
  vpncScript: string;
  mode: OcMode;
  /** Use this --servercert value instead of serverCert (the probe uses the dummy pin). */
  pinOverride?: string;
  /** Whether the script file exists; the script is only passed when it does. Defaults to checking. */
  scriptExists?: boolean;
  /** Don't try DTLS (the UDP channel); the tunnel then uses TLS only. */
  noDtls?: boolean;
}

/**
 * Builds openconnect's argument list. Each argument is a separate array element (no shell quoting).
 *  - connect:      the tunnel, with the password on stdin and session resume for 120 s
 *  - authenticate: login test only (no tunnel), password on stdin
 *  - probe:        no username or password; used with a dummy pin to learn the real pin
 */
export function buildArgs(a: ArgsInput): string[] {
  const args = ["--protocol=fortinet", "--non-inter"];
  if (a.mode === "connect") args.push("--reconnect-timeout=120");
  else args.push("--authenticate");
  if (a.mode !== "probe") {
    args.push("--passwd-on-stdin", `--user=${a.username}`);
  }
  const cert = a.mode === "probe" ? (a.pinOverride ?? DUMMY_PIN) : (a.pinOverride ?? a.serverCert);
  if (cert) args.push(`--servercert=${cert}`);
  if (a.mode === "connect" && a.noDtls) args.push("--no-dtls");
  if (a.mode === "connect" && a.vpncScript) {
    const exists = a.scriptExists ?? existsSync(a.vpncScript);
    if (exists) args.push(`--script=${a.vpncScript}`);
  }
  args.push(a.url);
  return args;
}

// ---------------------------------------------------------------------------------------------
// Finding OpenConnect
// ---------------------------------------------------------------------------------------------

export interface OcInstall {
  exe: string;
  dir: string;
  vpncScript: string;
  wintun: boolean;
}

/** vpnc-script-win.js, then vpnc-script.js, then any vpnc-script*.js below the folder. */
export function findVpncScript(dir: string): string {
  for (const name of ["vpnc-script-win.js", "vpnc-script.js"]) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  const walk = (d: string, depth: number): string => {
    if (depth > 3) return "";
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return "";
    }
    for (const e of entries) {
      if (/^vpnc-script.*\.js$/i.test(e)) return join(d, e);
    }
    for (const e of entries) {
      const p = join(d, e);
      try {
        if (statSync(p).isDirectory()) {
          const found = walk(p, depth + 1);
          if (found) return found;
        }
      } catch {
        // ignore unreadable entries
      }
    }
    return "";
  };
  return walk(dir, 0);
}

export function describeInstall(exe: string): OcInstall {
  const dir = dirname(exe);
  return { exe, dir, vpncScript: findVpncScript(dir), wintun: existsSync(join(dir, "wintun.dll")) };
}

/** openconnect-gui.exe is OpenConnect-GUI's graphical app: it can't be driven from the command line. */
export function isGuiExe(path: string): boolean {
  return /(^|[\\/])openconnect-gui\.exe$/i.test(path.trim());
}

/** Places a command-line openconnect.exe is usually found. */
export function ocCandidates(configured?: string): string[] {
  return [
    configured ?? "",
    OC_EXE,
    join(PROGRAM_FILES_X86, "OpenConnect", "openconnect.exe"),
    join(OC_GUI_DIR, "openconnect.exe"), // older OpenConnect-GUI builds shipped it
  ].filter((c) => c && !isGuiExe(c));
}

/** The configured openconnect.exe if it exists, else the standard install locations. */
export function findOpenConnect(cfg?: Pick<Config, "OpenConnectExe">): OcInstall | null {
  for (const c of ocCandidates(cfg?.OpenConnectExe)) {
    if (existsSync(c)) return describeInstall(c);
  }
  return null;
}

/** OpenConnect-GUI is installed, which has no command-line openconnect.exe. */
export function guiOnlyInstalled(): boolean {
  return existsSync(OC_GUI_EXE);
}

export async function openConnectVersion(exe: string): Promise<string> {
  try {
    const res = await run([exe, "--version"], { timeoutMs: 15_000, cwd: dirname(exe) });
    return parseVersion(res.stdout + "\n" + res.stderr) || "unknown version";
  } catch {
    return "unknown version";
  }
}

// ---------------------------------------------------------------------------------------------
// Running openconnect
// ---------------------------------------------------------------------------------------------

export interface OcSession {
  pid: number;
  /** Resolves with the exit code once the process ends and its output has been read. */
  done: Promise<number>;
  kill: () => void;
}

/**
 * Starts openconnect. Every output line (stdout and stderr) goes to onLine except secret lines,
 * which go to onSecret (if given) so callers can detect them without seeing them in logs.
 * The password, if given, is written to stdin followed by a newline, then stdin is closed.
 */
export function startOpenConnect(
  exe: string,
  args: string[],
  password: string | null,
  onLine: (line: string) => void,
  onSecret?: (line: string) => void,
): OcSession {
  const proc = Bun.spawn([exe, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    cwd: dirname(exe),
    windowsHide: true,
  });
  const handle = (line: string) => {
    if (isSecretLine(line)) onSecret?.(line);
    else onLine(line);
  };
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    const splitter = new LineSplitter(handle);
    const reader = stream.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        splitter.push(decoder.decode(value, { stream: true }));
      }
      splitter.push(decoder.decode());
      splitter.end();
    } catch {
      // stream closed while killing
    } finally {
      reader.releaseLock();
    }
  };
  void (async () => {
    try {
      if (password !== null) proc.stdin.write(password + "\n");
      await proc.stdin.end();
    } catch {
      // process exited before reading stdin
    }
  })();
  const done = Promise.all([pump(proc.stdout), pump(proc.stderr), proc.exited]).then(([, , code]) => code);
  return {
    pid: proc.pid,
    done,
    kill: () => {
      try {
        proc.kill();
      } catch {
        // already gone
      }
    },
  };
}

export interface LoginTestResult {
  ok: boolean;
  timedOut: boolean;
  /** Why it failed ("other" when it succeeded or timed out); see classifyFailure. */
  failure: FailureKind;
  /** The gateway was reached and the login didn't succeed. */
  authFailure: boolean;
  /** The certificate wasn't accepted. */
  certFailure: boolean;
  /** The gateway couldn't be reached (wrong host or port, no network, firewall). */
  networkFailure: boolean;
  /** Output lines with secrets removed. */
  lines: string[];
  exitCode: number;
}

export interface LoginTestInput {
  exe: string;
  url: string;
  username: string;
  password: string;
  serverCert: string;
  timeoutMs?: number;
}

/** `openconnect --authenticate`: logs in without making a tunnel. */
export async function testLogin(t: LoginTestInput): Promise<LoginTestResult> {
  const lines: string[] = [];
  const args = buildArgs({ url: t.url, username: t.username, serverCert: t.serverCert, vpncScript: "", mode: "authenticate" });
  const s = startOpenConnect(t.exe, args, t.password, (line) => {
    if (line.trim()) lines.push(line);
  });
  let timedOut = false;
  const timeoutMs = t.timeoutMs ?? 60_000;
  const timer = setTimeout(() => {
    timedOut = true;
    s.kill();
  }, timeoutMs);
  const exitCode = await s.done;
  clearTimeout(timer);
  const ok = !timedOut && exitCode === 0;
  const failure: FailureKind = ok || timedOut ? "other" : classifyFailure(lines);
  if (timedOut) lines.push(`Timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
  return {
    ok,
    timedOut,
    failure,
    authFailure: failure === "auth",
    certFailure: failure === "cert",
    networkFailure: failure === "network",
    lines,
    exitCode,
  };
}

/**
 * Gets the server's pin in openconnect's own format: run it with a pin that cannot match and read
 * the real one from the mismatch error. Returns null if openconnect didn't report one.
 */
export async function probePin(exe: string, url: string, timeoutMs = 30_000): Promise<string | null> {
  const lines: string[] = [];
  const s = startOpenConnect(exe, buildArgs({ url, username: "", serverCert: "", vpncScript: "", mode: "probe" }), null, (l) => lines.push(l));
  const timer = setTimeout(() => s.kill(), timeoutMs);
  await s.done;
  clearTimeout(timer);
  return extractPin(lines.join("\n"));
}

/** The URL openconnect should use for a config, or null if Host is invalid. */
export function endpointUrl(cfg: Pick<Config, "Host">): string | null {
  const p = parseEndpoint(cfg.Host);
  return p.ok ? p.value.url : null;
}
