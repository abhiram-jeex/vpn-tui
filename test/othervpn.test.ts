import { describe, expect, test } from "bun:test";
import { blockingVpns, currentNetworks, onTrustedNetwork, otherVpnAdapters, rasConnections, wintunIndex, type AdapterInfo, type ProfileInfo } from "../src/core/othervpn";

// The adapters on the development PC while connected (2026-12-09), plus other VPN clients.
const ours: AdapterInfo = { ifIndex: 63, name: "103.98.12.501", description: "OpenConnect Tunnel" };
const wifi: AdapterInfo = { ifIndex: 11, name: "Wi-Fi", description: "Intel(R) Wi-Fi 6E AX210 160MHz" };
const wsl: AdapterInfo = { ifIndex: 50, name: "vEthernet (WSL (Hyper-V firewall))", description: "Hyper-V Virtual Ethernet Adapter" };

describe("other VPNs", () => {
  test("our own tunnel, Wi-Fi and WSL don't count", () => {
    expect(otherVpnAdapters([ours, wifi, wsl], 63)).toEqual([]);
  });
  test("common VPN clients count", () => {
    const cases: AdapterInfo[] = [
      { ifIndex: 70, name: "wg0", description: "WireGuard Tunnel" },
      { ifIndex: 71, name: "Ethernet 2", description: "Fortinet Virtual Ethernet Adapter (NDIS 6.30)" },
      { ifIndex: 72, name: "Ethernet 3", description: "Fortinet SSL VPN Virtual Ethernet Adapter" },
      { ifIndex: 73, name: "Local Area Connection", description: "PPPoP WAN Adapter" },
      { ifIndex: 74, name: "OpenVPN", description: "TAP-Windows Adapter V9" },
      { ifIndex: 75, name: "Ethernet 4", description: "Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter for Windows x64" },
      { ifIndex: 76, name: "Ethernet 5", description: "PANGP Virtual Ethernet Adapter Secure" },
      { ifIndex: 77, name: "NordLynx", description: "NordLynx Tunnel" },
    ];
    for (const a of cases) expect(otherVpnAdapters([wifi, a], 63)).toEqual([`${a.name} (${a.description})`]);
  });
  test("another OpenConnect tunnel (not ours) counts", () => {
    expect(otherVpnAdapters([{ ifIndex: 80, name: "vpn2", description: "OpenConnect Tunnel" }], 63)).toHaveLength(1);
    // While we're not connected we have no index, so any OpenConnect tunnel is someone else's.
    expect(otherVpnAdapters([ours], null)).toHaveLength(1);
  });
  test("our own adapter is also recognised by its name (the gateway host)", () => {
    expect(otherVpnAdapters([ours], null, "103.98.12.50")).toEqual([]);
    expect(otherVpnAdapters([{ ifIndex: 81, name: "other.vpn.com", description: "OpenConnect Tunnel" }], null, "103.98.12.50")).toHaveLength(1);
  });
  test("mesh networks don't pause the VPN", () => {
    expect(otherVpnAdapters([{ ifIndex: 90, name: "Tailscale", description: "Tailscale Tunnel" }], 63)).toEqual([]);
    expect(otherVpnAdapters([{ ifIndex: 91, name: "ZeroTier One", description: "ZeroTier Virtual Port" }], 63)).toEqual([]);
  });
  test("our tunnel's index comes from openconnect's output", () => {
    expect(wintunIndex("Using Wintun device '103.98.12.50', index 63")).toBe(63);
    expect(wintunIndex("Configured as 10.3.63.132")).toBeNull();
  });
  test("Windows VPN connections from rasdial, in any language", () => {
    expect(rasConnections(["No connections", "Command completed successfully."])).toEqual([]);
    expect(rasConnections(["Connected to", "Work VPN", "Command completed successfully."])).toEqual(["Work VPN"]);
    expect(rasConnections(["Verbunden mit", "Büro", "Zweites", "Befehl wurde erfolgreich ausgeführt.", ""])).toEqual(["Büro", "Zweites"]);
    expect(rasConnections([])).toEqual([]);
  });
});

describe("current network", () => {
  // The development PC (2026-12-09): Wi-Fi plus our tunnel and WSL.
  const profiles: ProfileInfo[] = [
    { ifIndex: 11, name: "Airtel_kalm_5384", alias: "Wi-Fi" },
    { ifIndex: 63, name: "Unidentified network", alias: "103.98.12.501" },
    { ifIndex: 50, name: "Unidentified network", alias: "vEthernet (WSL (Hyper-V firewall))" },
  ];
  test("the Wi-Fi network, without VPN tunnels or virtual adapters", () => {
    expect(currentNetworks(profiles, [ours, wifi, wsl], 63, "103.98.12.50").map((p) => p.name)).toEqual(["Airtel_kalm_5384"]);
    // Our tunnel is also recognised by name before its index is known.
    expect(currentNetworks(profiles, [ours, wifi, wsl], null, "103.98.12.50").map((p) => p.name)).toEqual(["Airtel_kalm_5384"]);
  });
  test("another VPN's network isn't a network you're on", () => {
    const wg: AdapterInfo = { ifIndex: 70, name: "wg0", description: "WireGuard Tunnel" };
    expect(currentNetworks([...profiles, { ifIndex: 70, name: "wg0", alias: "wg0" }], [ours, wifi, wsl, wg], 63).map((p) => p.name)).toEqual(["Airtel_kalm_5384"]);
  });
  test("trusted means an exact name match", () => {
    expect(onTrustedNetwork(["Airtel_kalm_5384"], ["Airtel_kalm_5384"])).toBe(true);
    expect(onTrustedNetwork(["Airtel_kalm_5384"], ["airtel_kalm_5384"])).toBe(false);
    expect(onTrustedNetwork([], ["Office"])).toBe(false);
  });
});

describe("blockingVpns", () => {
  test("other VPNs pause this one unless the setting is \"ignore\"", () => {
    expect(blockingVpns(["WG"], "")).toEqual(["WG"]);
    expect(blockingVpns(["WG"], "anything else")).toEqual(["WG"]);
    expect(blockingVpns(["WG"], "ignore")).toEqual([]);
  });
});
