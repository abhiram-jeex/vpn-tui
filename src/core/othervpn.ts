// The network around this VPN: is another VPN connected (then this one steps aside until it
// disconnects), and which network is this PC on (shown on the Dashboard; trusted networks allow
// re-pinning a changed certificate automatically).
//
// A VPN shows up as a network adapter that is "Up": WireGuard, OpenVPN (TAP), FortiClient,
// Cisco, GlobalProtect and others each have their own adapter description. Windows' own VPN
// connections (IKEv2, SSTP, L2TP, PPTP) don't appear there, so `rasdial` is asked as well.
// Our own tunnel is an "OpenConnect Tunnel" adapter; it's recognised by its interface index.
import { powershellJson } from "./proc";

export interface AdapterInfo {
  ifIndex: number;
  name: string;
  description: string;
}

/** Adapter descriptions of other VPN clients. */
const VPN_ADAPTER =
  /WireGuard|TAP-Windows|TAP-Win32|OpenVPN|Fortinet|FortiClient|PPPoP WAN|Cisco AnyConnect|Cisco Secure Client|PANGP|Palo Alto|GlobalProtect|Juniper|Pulse Secure|Ivanti|Check ?Point|SonicWall|NetExtender|WatchGuard|Sophos|NordLynx|ProtonVPN|ExpressVPN|Windscribe|Mullvad|Surfshark|OpenConnect Tunnel/i;

/**
 * Mesh and overlay networks stay connected all the time and don't route company traffic the
 * same way, so they never pause this VPN.
 */
const NOT_A_VPN = /Tailscale|ZeroTier|Hyper-V|VirtualBox|VMware|Loopback|WSL/i;

/** "Using Wintun device '103.98.12.50', index 63" → 63 (our own tunnel adapter). */
export function wintunIndex(line: string): number | null {
  const m = /Using Wintun device '.*', index (\d+)/i.exec(line);
  return m ? Number(m[1]) : null;
}

/**
 * Names of other connected VPNs among the "Up" adapters, ignoring our own tunnel: the adapter
 * with our interface index, and OpenConnect adapters named after our gateway (openconnect names
 * its adapter after the host, adding a digit when the name is taken).
 */
export function otherVpnAdapters(up: AdapterInfo[], ownIfIndex: number | null, ownHost = ""): string[] {
  const ours = (a: AdapterInfo) =>
    a.ifIndex === ownIfIndex || (!!ownHost && /OpenConnect Tunnel/i.test(a.description) && a.name.toLowerCase().startsWith(ownHost.toLowerCase()));
  return up
    .filter((a) => !ours(a) && VPN_ADAPTER.test(a.description) && !NOT_A_VPN.test(a.description))
    .map((a) => `${a.name} (${a.description})`);
}

/**
 * Active Windows VPN connections from `rasdial` output. With none, it prints two lines (no
 * connections, command completed); with some, the connection names sit between a heading and
 * that last line. This works in any Windows language.
 */
export function rasConnections(lines: string[]): string[] {
  const l = lines.map((x) => x.trim()).filter(Boolean);
  return l.length >= 3 ? l.slice(1, -1) : [];
}

/** The connected VPNs this one must pause for: none when the OtherVpn setting is "ignore". */
export function blockingVpns(found: string[], setting: string): string[] {
  return setting === "ignore" ? [] : found;
}

export interface ProfileInfo {
  ifIndex: number;
  /** The network's name: the Wi-Fi name (SSID), or what Windows calls an Ethernet network. */
  name: string;
  /** The adapter's name, e.g. "Wi-Fi" or "Ethernet". */
  alias: string;
}

/**
 * The real networks this PC is on: Windows network profiles, minus VPN tunnels (ours and others)
 * and virtual adapters (WSL, Hyper-V, …). Names are unique, in Windows' order.
 */
export function currentNetworks(profiles: ProfileInfo[], up: AdapterInfo[], ownIfIndex: number | null, ownHost = ""): ProfileInfo[] {
  const byIndex = new Map(up.map((a) => [a.ifIndex, a]));
  const seen = new Set<string>();
  return profiles.filter((p) => {
    if (p.ifIndex === ownIfIndex || !p.name.trim()) return false;
    const a = byIndex.get(p.ifIndex);
    if (a && (VPN_ADAPTER.test(a.description) || NOT_A_VPN.test(a.description))) return false;
    if (ownHost && p.alias.toLowerCase().startsWith(ownHost.toLowerCase())) return false;
    if (seen.has(p.name)) return false;
    seen.add(p.name);
    return true;
  });
}

/** Whether any of the current networks is in the trusted list (exact names). */
export function onTrustedNetwork(networks: string[], trusted: string[]): boolean {
  return networks.some((n) => trusted.includes(n));
}

export interface NetworkScan {
  /** Other connected VPNs (empty: none). */
  otherVpns: string[];
  /** Names of the networks this PC is on. */
  networks: string[];
}

/** One look at the network: other VPNs, and the networks this PC is on. */
export async function scanNetwork(ownIfIndex: number | null, ownHost = ""): Promise<NetworkScan> {
  const r = await powershellJson<{
    adapters: AdapterInfo | AdapterInfo[] | null;
    profiles: ProfileInfo | ProfileInfo[] | null;
    ras: string | string[] | null;
  }>(
    "$a = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' } | ForEach-Object {\n" +
      "  [ordered]@{ ifIndex = [int]$_.ifIndex; name = [string]$_.Name; description = [string]$_.InterfaceDescription } })\n" +
      "$p = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object {\n" +
      "  [ordered]@{ ifIndex = [int]$_.InterfaceIndex; name = [string]$_.Name; alias = [string]$_.InterfaceAlias } })\n" +
      "$ras = @(& (Join-Path $env:SystemRoot 'System32\\rasdial.exe') 2>$null | ForEach-Object { [string]$_ })\n" +
      "ConvertTo-Json -Compress -Depth 4 -InputObject ([ordered]@{ adapters = $a; profiles = $p; ras = $ras })",
    { timeoutMs: 30_000 },
  );
  const list = <T>(v: T | T[] | null | undefined): T[] => (Array.isArray(v) ? v : v ? [v] : []);
  const adapters = list(r.adapters).map((a) => ({ ifIndex: Number(a.ifIndex), name: String(a.name ?? ""), description: String(a.description ?? "") }));
  const profiles = list(r.profiles).map((x) => ({ ifIndex: Number(x.ifIndex), name: String(x.name ?? ""), alias: String(x.alias ?? "") }));
  return {
    otherVpns: [...otherVpnAdapters(adapters, ownIfIndex, ownHost), ...rasConnections(list(r.ras).map(String)).map((n) => `${n} (Windows VPN)`)],
    networks: currentNetworks(profiles, adapters, ownIfIndex, ownHost).map((x) => x.name),
  };
}
