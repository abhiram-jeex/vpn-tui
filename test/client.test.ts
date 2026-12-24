import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveStatus, loginFailureText, validateSettings } from "../src/core/client";
import { isValidSid, parseConfig, publicSettings, readPublicSettings, writePublicSettings, type PublicSettings } from "../src/core/config";
import { emptyState, type RunnerState } from "../src/core/state";
import { checkOpenConnectPath, validServerCert } from "../src/core/runner";

const now = Date.parse("2026-12-09T10:00:00Z");
const settings: PublicSettings = {
  Host: "103.98.12.50:40443",
  Username: "alice",
  ServerCert: "",
  OpenConnectExe: "",
  VpncScript: "",
  OwnerSid: "S-1-12-1-1-2-3-4",
  Dtls: "",
  OtherVpn: "",
  InstallDir: "",
  TrustedNetworks: [],
  HasPassword: true,
};
function state(over: Partial<RunnerState>): RunnerState {
  return { ...emptyState(), heartbeatAt: new Date(now - 3000).toISOString(), ...over };
}

describe("deriveStatus", () => {
  test("not installed", () => {
    const s = deriveStatus(null, null, false, false, now);
    expect(s).toMatchObject({ phase: "not-setup", serviceRunning: false, setupNeeded: true, configured: false });
  });
  test("service alive: its phase and details", () => {
    const s = deriveStatus(state({ phase: "connected", ip: "10.1.2.3", gateway: "https://103.98.12.50:40443", user: "alice", ocPid: 9 }), settings, true, true, now);
    expect(s).toMatchObject({ phase: "connected", ip: "10.1.2.3", ocPid: 9, serviceRunning: true, configured: true, setupNeeded: false });
  });
  test("a stale 'connected' from a service that died is not shown as connected", () => {
    const old = state({ phase: "connected", ip: "10.1.2.3", heartbeatAt: new Date(now - 120_000).toISOString() });
    const s = deriveStatus(old, settings, true, true, now);
    expect(s.phase).toBe("error");
    expect(s.serviceRunning).toBe(false);
    expect(s.ip).toBe("");
    expect(s.message).toContain("isn't running");
    expect(s.gateway).toBe("103.98.12.50:40443"); // from the settings instead
  });
  test("the network comes from the service while it's alive", () => {
    const s = deriveStatus(state({ phase: "connected", networks: ["Airtel_kalm_5384"], networkTrusted: true }), settings, true, true, now);
    expect(s.networks).toEqual(["Airtel_kalm_5384"]);
    expect(s.networkTrusted).toBe(true);
    const stale = deriveStatus(state({ phase: "connected", networks: ["Old"], heartbeatAt: new Date(now - 120_000).toISOString() }), settings, true, true, now);
    expect(stale.networks).toEqual([]);
  });
  test("OpenConnect missing means setup is needed", () => {
    expect(deriveStatus(state({ phase: "not-configured" }), settings, true, false, now).setupNeeded).toBe(true);
  });
  test("configured needs host, username and a saved password", () => {
    expect(deriveStatus(state({ phase: "stopped" }), { ...settings, HasPassword: false }, true, true, now).configured).toBe(false);
  });
});

describe("validateSettings", () => {
  const base = { host: "103.98.12.50", port: "40443", username: "alice", password: "" };
  test("uses the saved password when none is typed", () => {
    expect(validateSettings(base, true)).toBeNull();
    expect(validateSettings(base, false)).toBe("Enter the password.");
  });
  test("checks the host, port and username", () => {
    expect(validateSettings({ ...base, port: "99999" }, true)).toContain("port");
    expect(validateSettings({ ...base, host: "" }, true)).toBe("Enter the VPN host.");
    expect(validateSettings({ ...base, username: 'a"b' }, true)).toContain("double quotes");
  });
});

describe("loginFailureText", () => {
  test("the wrong-port case says the gateway can't be reached", () => {
    expect(loginFailureText("network", "103.98.12.50:40433").title).toBe("Can't reach the gateway");
    expect(loginFailureText("auth", "x").title).toBe("Login rejected");
  });
});

describe("SIDs", () => {
  test("user SIDs are accepted, broad groups are not", () => {
    expect(isValidSid("S-1-5-21-1004336348-1177238915-682003330-1001")).toBe(true);
    expect(isValidSid("S-1-12-1-1234567890-1234567890-1234567890-1234567890")).toBe(true);
    for (const bad of ["S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-4", "", "everyone", "S-1-5-21-1; rm", "*S-1-5-18"]) {
      expect(isValidSid(bad)).toBe(false);
    }
  });
});

describe("public settings", () => {
  test("never contain the password", () => {
    const cfg = parseConfig(JSON.stringify({ Host: "h", Username: "u", Password: "SECRET-CIPHER", OwnerSid: "S-1-5-21-1-2-3-4" }));
    const pub = publicSettings(cfg);
    expect(JSON.stringify(pub)).not.toContain("SECRET-CIPHER");
    expect(pub.HasPassword).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "fvpub-"));
    const f = join(dir, "settings.json");
    writePublicSettings(cfg, f);
    expect(Bun.file(f).size).toBeGreaterThan(0);
    expect(readPublicSettings(f)).toEqual(pub);
    expect(readPublicSettings(join(dir, "missing.json"))).toBeNull();
  });
});

describe("service request checks", () => {
  test("certificate pins", () => {
    expect(validServerCert("")).toBe(true);
    expect(validServerCert("pin-sha256:UwR9jIqtscYSR1XEDtVZMnakZy24G/dQN1NqMAMwf78=")).toBe(true);
    expect(validServerCert("sha256:" + "ab".repeat(32))).toBe(true);
    for (const bad of ["pin-sha256:short=", "--script=evil", "sha256:zz", 5, null]) expect(validServerCert(bad)).toBe(false);
  });

  test("openconnect.exe is only accepted inside the admin-only folders", async () => {
    const root = mkdtempSync(join(tmpdir(), "fvpf-"));
    const pf = join(root, "Program Files");
    const userDir = join(root, "Users", "bob");
    mkdirSync(join(pf, "OpenConnect"), { recursive: true });
    mkdirSync(userDir, { recursive: true });
    await Bun.write(join(pf, "OpenConnect", "openconnect.exe"), "x");
    await Bun.write(join(userDir, "openconnect.exe"), "x");
    await Bun.write(join(pf, "OpenConnect", "evil.exe"), "x");
    const ok = checkOpenConnectPath(join(pf, "OpenConnect"), [pf]);
    expect("path" in ok && ok.path.toLowerCase().endsWith("\\openconnect\\openconnect.exe")).toBe(true);
    expect("error" in checkOpenConnectPath(join(userDir, "openconnect.exe"), [pf])).toBe(true);
    expect("error" in checkOpenConnectPath(join(pf, "OpenConnect", "evil.exe"), [pf])).toBe(true);
    expect("error" in checkOpenConnectPath(join(pf, "OpenConnect", "..", "..", "Users", "bob", "openconnect.exe"), [pf])).toBe(true);
    expect("error" in checkOpenConnectPath(join(pf, "OpenConnect-GUI", "openconnect-gui.exe"), [pf])).toBe(true);
    expect("error" in checkOpenConnectPath("", [pf])).toBe(true);
  });
});
