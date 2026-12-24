// config.json: same file, field names and meaning as the PowerShell version.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { CONFIG_FILE, DATA_DIR, LOG_DIR, PUBLIC_SETTINGS_FILE, REQUEST_DIR, STATUS_DIR, sys32 } from "./paths";
import { run } from "./proc";

export interface Config {
  Host: string;
  Username: string;
  /** DPAPI (machine scope) encrypted, base64. */
  Password: string;
  /** "pin-sha256:…", "sha256:…" or empty for the Windows trust store. */
  ServerCert: string;
  OpenConnectExe: string;
  VpncScript: string;
  /** SID of the user allowed to use the VPN without admin rights (set by setup). */
  OwnerSid: string;
  /** "off" turns DTLS (the UDP channel) off; empty or "on" leaves it on. */
  Dtls: string;
  /** "ignore" keeps this VPN up while another VPN is connected; anything else pauses it. */
  OtherVpn: string;
  /** Where setup installed vpn-tui.exe (empty: the default, C:\Program Files\VPN-TUI). */
  InstallDir: string;
  /**
   * Networks (Wi-Fi names, or the network names Windows shows for Ethernet) where a changed
   * gateway certificate may be pinned automatically.
   */
  TrustedNetworks: string[];
  /** Unknown fields are kept as they are. */
  [extra: string]: unknown;
}

export const CONFIG_FIELDS = ["Host", "Username", "Password", "ServerCert", "OpenConnectExe", "VpncScript", "OwnerSid", "Dtls", "OtherVpn", "InstallDir"] as const;

export function emptyConfig(): Config {
  return { Host: "", Username: "", Password: "", ServerCert: "", OpenConnectExe: "", VpncScript: "", OwnerSid: "", Dtls: "", OtherVpn: "", InstallDir: "", TrustedNetworks: [] };
}

/** Parses config.json text. Strips the UTF-8 BOM that PowerShell 5.1 writes; non-string fields become "". */
export function parseConfig(text: string): Config {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!clean.trim()) return emptyConfig();
  const raw: unknown = JSON.parse(clean);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config.json is not a JSON object");
  const obj = raw as Record<string, unknown>;
  const cfg: Config = { ...obj, ...emptyConfig() };
  for (const f of CONFIG_FIELDS) {
    const v = obj[f];
    cfg[f] = typeof v === "string" ? v : "";
  }
  cfg.TrustedNetworks = cleanNetworkList(obj.TrustedNetworks);
  return cfg;
}

/** A network name as Windows shows it: 1-64 characters, no control characters. */
export function isValidNetworkName(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= 64 && !/[\x00-\x1f\x7f]/.test(v);
}

/** Valid, unique network names (at most 50); anything else is dropped. */
export function cleanNetworkList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const n of v) if (isValidNetworkName(n) && !out.includes(n.trim())) out.push(n.trim());
  return out.slice(0, 50);
}

export function serializeConfig(cfg: Config): string {
  const ordered: Record<string, unknown> = {};
  for (const f of CONFIG_FIELDS) ordered[f] = cfg[f] ?? "";
  ordered.TrustedNetworks = cfg.TrustedNetworks ?? [];
  for (const [k, v] of Object.entries(cfg)) if (!(k in ordered)) ordered[k] = v;
  return JSON.stringify(ordered, null, 2) + "\r\n";
}

/** Reads config.json; a missing file gives an empty config. Throws if the file is not valid JSON. */
export function readConfig(file = CONFIG_FILE): Config {
  if (!existsSync(file)) return emptyConfig();
  return parseConfig(readFileSync(file, "utf8"));
}

/** Like readConfig, but an unreadable file also gives an empty config. */
export function readConfigSafe(file = CONFIG_FILE): Config {
  try {
    return readConfig(file);
  } catch {
    return emptyConfig();
  }
}

/** Writes config.json through a temporary file in the same folder, so it is never half-written. */
export function writeConfig(cfg: Config, file = CONFIG_FILE): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, serializeConfig(cfg), "utf8");
  renameSync(tmp, file);
}

export function isConfigured(cfg: Config): boolean {
  return Boolean(cfg.Host && cfg.Username && cfg.Password);
}

/** Never grant these: Everyone, Authenticated Users, Users, Interactive. */
const BROAD_SIDS = new Set(["S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-4"]);

/** A user or group SID, e.g. S-1-5-21-… (local or domain) or S-1-12-1-… (Microsoft Entra ID). */
export function isValidSid(sid: string): boolean {
  return /^S-1-\d+(-\d+)+$/.test(sid) && !BROAD_SIDS.has(sid);
}

async function icacls(args: string[]): Promise<void> {
  const res = await run([sys32("icacls.exe"), ...args], { timeoutMs: 60_000 });
  if (res.code !== 0) throw new Error(`icacls ${args[0]} failed: ${(res.stdout + res.stderr).trim()}`);
}

/**
 * Creates the data folder and its subfolders and sets their access:
 *  - the folder: SYSTEM (S-1-5-18) and Administrators (S-1-5-32-544) only, nothing inherited;
 *  - status\ and logs\: the owner may also read;
 *  - requests\: the owner may also create, read and delete files.
 * SIDs keep this working on any Windows language. Needs admin or SYSTEM.
 */
export async function ensureDataDir(
  ownerSid = "",
  dirs = { root: DATA_DIR, logs: LOG_DIR, status: STATUS_DIR, requests: REQUEST_DIR },
): Promise<void> {
  if (ownerSid && !isValidSid(ownerSid)) throw new Error(`Not a valid user SID: ${ownerSid}`);
  for (const d of [dirs.root, dirs.logs, dirs.status, dirs.requests]) mkdirSync(d, { recursive: true });
  // 1. Subfolders: drop any explicit grants (e.g. a previous owner's), then add the owner's.
  for (const d of [dirs.logs, dirs.status, dirs.requests]) await icacls([d, "/reset", "/T", "/C", "/Q"]);
  if (ownerSid) {
    await icacls([dirs.status, "/grant", `*${ownerSid}:(OI)(CI)RX`]);
    await icacls([dirs.logs, "/grant", `*${ownerSid}:(OI)(CI)RX`]);
    await icacls([dirs.requests, "/grant", `*${ownerSid}:(OI)(CI)M`]);
  }
  // 2. The folder: SYSTEM + Administrators only. This replaces what the subfolders inherit and
  //    keeps their explicit owner grants.
  await icacls([dirs.root, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"]);
}

// ---------------------------------------------------------------------------------------------
// Public settings: what the user may see (everything except the password)
// ---------------------------------------------------------------------------------------------

export interface PublicSettings {
  Host: string;
  Username: string;
  ServerCert: string;
  OpenConnectExe: string;
  VpncScript: string;
  OwnerSid: string;
  Dtls: string;
  OtherVpn: string;
  InstallDir: string;
  TrustedNetworks: string[];
  HasPassword: boolean;
}

export function publicSettings(cfg: Config): PublicSettings {
  return {
    Host: cfg.Host,
    Username: cfg.Username,
    ServerCert: cfg.ServerCert,
    OpenConnectExe: cfg.OpenConnectExe,
    VpncScript: cfg.VpncScript,
    OwnerSid: cfg.OwnerSid,
    Dtls: cfg.Dtls,
    OtherVpn: cfg.OtherVpn,
    InstallDir: cfg.InstallDir,
    TrustedNetworks: [...(cfg.TrustedNetworks ?? [])],
    HasPassword: Boolean(cfg.Password),
  };
}

/** Writes status\settings.json. Called by the service and by setup whenever config.json changes. */
export function writePublicSettings(cfg: Config, file = PUBLIC_SETTINGS_FILE): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(publicSettings(cfg), null, 2), "utf8");
  renameSync(tmp, file);
}

/** Reads status\settings.json; null if it's missing or unreadable. */
export function readPublicSettings(file = PUBLIC_SETTINGS_FILE): PublicSettings | null {
  try {
    if (!existsSync(file)) return null;
    const raw = parseConfig(readFileSync(file, "utf8"));
    const has = (raw as Record<string, unknown>).HasPassword === true;
    return { ...publicSettings(raw), HasPassword: has };
  } catch {
    return null;
  }
}

/** Saves config.json and the public copy together. */
export function saveConfig(cfg: Config): void {
  writeConfig(cfg);
  try {
    writePublicSettings(cfg);
  } catch {
    // status\ may not exist yet (setup creates it); the service rewrites it at start
  }
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

export interface Endpoint {
  /** The URL given to openconnect: what the user typed, with https:// added if missing. */
  url: string;
  /** Host name or IP address, without IPv6 brackets. */
  host: string;
  port: number;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Parses "vpn.company.com", "vpn.company.com:10443", "https://vpn.company.com/realm" or "[2001:db8::1]:443". */
export function parseEndpoint(input: string): Parsed<Endpoint> {
  const s = (input ?? "").trim();
  if (!s) return { ok: false, error: "Enter the VPN host." };
  if (/[\s"'`]/.test(s)) return { ok: false, error: "The host cannot contain spaces or quotes." };
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  if (hasScheme && !/^https:\/\//i.test(s)) return { ok: false, error: "Only https:// addresses are supported." };
  const url = hasScheme ? s : `https://${s}`;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, error: "Not a valid host name or URL." };
  }
  if (u.username || u.password) return { ok: false, error: "Leave the username out of the host; it has its own field." };
  if (u.hash) return { ok: false, error: "The host cannot contain '#'." };
  const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!host) return { ok: false, error: "Not a valid host name or URL." };
  const port = u.port ? Number(u.port) : 443;
  return { ok: true, value: { url, host, port } };
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** The port written in a host string ("vpn.x.com:10443/realm" → "10443"), or "" if none. */
function explicitPort(input: string): string {
  const authority = input.trim().replace(SCHEME, "").split(/[/?#]/)[0] ?? "";
  return /:(\d+)$/.exec(authority)?.[1] ?? "";
}

/** Rebuilds a host string the way it was typed (scheme only if given), with `port` (omitted for 443). */
function rebuild(input: string, port: string): string {
  const hadScheme = SCHEME.test(input.trim());
  const u = new URL(hadScheme ? input.trim() : `https://${input.trim()}`);
  const path = u.pathname === "/" ? "" : u.pathname;
  return `${hadScheme ? "https://" : ""}${u.hostname}${port && port !== "443" ? `:${port}` : ""}${path}${u.search}`;
}

export function validatePort(input: string): string | null {
  const p = input.trim();
  if (!p) return null;
  if (!/^\d{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535) return "The port must be a number from 1 to 65535.";
  return null;
}

/**
 * Splits the stored Host into the Settings screen's Host and Port fields.
 * "https://vpn.x.com:10443/realm" → { host: "https://vpn.x.com/realm", port: "10443" }.
 * Anything it can't parse stays in Host as it is.
 */
export function splitHostPort(stored: string): { host: string; port: string } {
  const s = (stored ?? "").trim();
  const port = explicitPort(s);
  if (!port || !parseEndpoint(s).ok) return { host: s, port: "" };
  return { host: rebuild(s, ""), port };
}

/**
 * Joins the Host and Port fields into the stored Host. An empty port keeps the host as typed
 * (443 unless the host has a port). A port in both fields must agree.
 */
export function joinHostPort(host: string, port: string): Parsed<string> {
  const h = (host ?? "").trim();
  const p = (port ?? "").trim();
  const ep = parseEndpoint(h);
  if (!ep.ok) return ep;
  if (!p) return { ok: true, value: h };
  const bad = validatePort(p);
  if (bad) return { ok: false, error: bad };
  const inHost = explicitPort(h);
  if (inHost && Number(inHost) !== Number(p)) {
    return { ok: false, error: `The host already has port ${inHost}; put the port only in the Port field.` };
  }
  return { ok: true, value: rebuild(h, String(Number(p))) };
}

export function validateUsername(input: string): string | null {
  const s = (input ?? "").trim();
  if (!s) return "Enter the username.";
  if (s.includes('"')) return "The username cannot contain double quotes.";
  if (/[\x00-\x1f\x7f]/.test(s)) return "The username cannot contain control characters.";
  return null;
}

/** Passwords go to openconnect as one line on stdin, so they cannot contain line breaks. */
export function validatePassword(input: string): string | null {
  if (/[\r\n\x00]/.test(input)) return "The password cannot contain line breaks.";
  return null;
}
