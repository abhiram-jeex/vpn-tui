import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanNetworkList, joinHostPort, parseConfig, parseEndpoint, readConfig, serializeConfig, splitHostPort, validatePassword, validatePort, validateUsername, writeConfig } from "../src/core/config";

describe("parseEndpoint", () => {
  const ok = (input: string) => {
    const r = parseEndpoint(input);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  };
  test("plain host", () => {
    expect(ok("vpn.company.com")).toEqual({ url: "https://vpn.company.com", host: "vpn.company.com", port: 443 });
  });
  test("host:port", () => {
    expect(ok("vpn.company.com:10443")).toEqual({ url: "https://vpn.company.com:10443", host: "vpn.company.com", port: 10443 });
  });
  test("URL with realm is kept as typed", () => {
    expect(ok("  https://vpn.company.com:10443/realm ")).toEqual({ url: "https://vpn.company.com:10443/realm", host: "vpn.company.com", port: 10443 });
  });
  test("explicit 443", () => {
    expect(ok("https://vpn.company.com:443/x").port).toBe(443);
  });
  test("IPv6", () => {
    expect(ok("[2001:db8::1]:10443")).toEqual({ url: "https://[2001:db8::1]:10443", host: "2001:db8::1", port: 10443 });
    expect(ok("https://[2001:db8::1]/r").host).toBe("2001:db8::1");
  });
  test("IPv4", () => {
    expect(ok("10.0.0.1:8443").host).toBe("10.0.0.1");
  });
  test("bad input", () => {
    for (const bad of ["", "   ", "http://vpn.company.com", "ftp://x", "vpn company.com", 'vpn"x.com', "vpn'x.com", "https://user@vpn.com", "https://vpn.com/#x", "https://", "2001:db8::1"]) {
      expect(parseEndpoint(bad).ok).toBe(false);
    }
  });
});

describe("parseConfig", () => {
  test("strips the BOM PowerShell writes", () => {
    const c = parseConfig('\uFEFF{"Host":"vpn.x.com","Username":"alice","Password":"abc=","ServerCert":"","OpenConnectExe":"C:\\\\oc.exe","VpncScript":""}');
    expect(c.Host).toBe("vpn.x.com");
    expect(c.Username).toBe("alice");
    expect(c.OpenConnectExe).toBe("C:\\oc.exe");
  });
  test("missing and non-string fields become empty strings", () => {
    const c = parseConfig('{"Host":"h","Username":5,"Password":null,"ServerCert":["x"]}');
    expect(c).toMatchObject({ Host: "h", Username: "", Password: "", ServerCert: "", OpenConnectExe: "", VpncScript: "", OwnerSid: "", Dtls: "", OtherVpn: "", InstallDir: "", TrustedNetworks: [] });
  });
  test("keeps unknown fields", () => {
    const c = parseConfig('{"Host":"h","Extra":42}');
    expect(c.Extra).toBe(42);
    expect(JSON.parse(serializeConfig(c)).Extra).toBe(42);
  });
  test("empty file is an empty config; non-object throws", () => {
    expect(parseConfig("  ").Host).toBe("");
    expect(() => parseConfig("[1,2]")).toThrow();
    expect(() => parseConfig("{bad")).toThrow();
  });
  test("write then read round-trips", () => {
    const dir = mkdtempSync(join(tmpdir(), "fvcfg-"));
    const f = join(dir, "config.json");
    const cfg = { Host: "h", Username: "u", Password: "p", ServerCert: "pin-sha256:x", OpenConnectExe: "o", VpncScript: "s", OwnerSid: "S-1-5-21-1-2-3-1001", Dtls: "off", OtherVpn: "ignore", InstallDir: "D:\\Apps\\VPN-TUI", TrustedNetworks: ["Office Wi-Fi", "Home"] };
    writeConfig(cfg, f);
    expect(readConfig(f)).toEqual(cfg);
    expect(Object.keys(JSON.parse(readFileSync(f, "utf8")))).toEqual(["Host", "Username", "Password", "ServerCert", "OpenConnectExe", "VpncScript", "OwnerSid", "Dtls", "OtherVpn", "InstallDir", "TrustedNetworks"]);
    writeFileSync(f, "\uFEFF" + readFileSync(f, "utf8"));
    expect(readConfig(f).Host).toBe("h");
    expect(readConfig(join(dir, "missing.json")).Host).toBe("");
  });
});

describe("validation", () => {
  test("username", () => {
    expect(validateUsername("alice")).toBeNull();
    expect(validateUsername(" ")).not.toBeNull();
    expect(validateUsername('al"ice')).not.toBeNull();
  });
  test("password", () => {
    expect(validatePassword("p@ss w0rd'\"")).toBeNull();
    expect(validatePassword("a\nb")).not.toBeNull();
  });
});

describe("host and port fields", () => {
  test("split", () => {
    expect(splitHostPort("vpn.x.com")).toEqual({ host: "vpn.x.com", port: "" });
    expect(splitHostPort("vpn.x.com:10443")).toEqual({ host: "vpn.x.com", port: "10443" });
    expect(splitHostPort("https://vpn.x.com:10443/realm")).toEqual({ host: "https://vpn.x.com/realm", port: "10443" });
    expect(splitHostPort("https://vpn.x.com:443")).toEqual({ host: "https://vpn.x.com", port: "443" });
    expect(splitHostPort("[2001:db8::1]:8443")).toEqual({ host: "[2001:db8::1]", port: "8443" });
    expect(splitHostPort("[2001:db8::1]")).toEqual({ host: "[2001:db8::1]", port: "" });
    expect(splitHostPort("bad host:1")).toEqual({ host: "bad host:1", port: "" });
    expect(splitHostPort("")).toEqual({ host: "", port: "" });
  });
  test("join", () => {
    const ok = (h: string, p: string) => {
      const r = joinHostPort(h, p);
      if (!r.ok) throw new Error(r.error);
      return r.value;
    };
    expect(ok("vpn.x.com", "")).toBe("vpn.x.com");
    expect(ok("vpn.x.com", "10443")).toBe("vpn.x.com:10443");
    expect(ok("https://vpn.x.com/realm", "10443")).toBe("https://vpn.x.com:10443/realm");
    expect(ok("vpn.x.com", "443")).toBe("vpn.x.com");
    expect(ok("vpn.x.com:10443", "")).toBe("vpn.x.com:10443");
    expect(ok("vpn.x.com:10443", "10443")).toBe("vpn.x.com:10443");
    expect(ok("[2001:db8::1]", "8443")).toBe("[2001:db8::1]:8443");
    expect(ok(" vpn.x.com ", " 08443 ")).toBe("vpn.x.com:8443");
    expect(joinHostPort("vpn.x.com:10443", "8443").ok).toBe(false);
    expect(joinHostPort("vpn.x.com", "70000").ok).toBe(false);
    expect(joinHostPort("vpn.x.com", "0").ok).toBe(false);
    expect(joinHostPort("vpn.x.com", "abc").ok).toBe(false);
    expect(joinHostPort("http://vpn.x.com", "443").ok).toBe(false);
  });
  test("split then join round-trips", () => {
    for (const stored of ["vpn.x.com", "vpn.x.com:10443", "https://vpn.x.com:10443/realm", "https://vpn.x.com/realm?x=1", "[2001:db8::1]:8443"]) {
      const { host, port } = splitHostPort(stored);
      const r = joinHostPort(host, port);
      expect(r.ok && r.value).toBe(stored);
    }
  });
  test("validatePort", () => {
    expect(validatePort("")).toBeNull();
    expect(validatePort("65535")).toBeNull();
    expect(validatePort("65536")).not.toBeNull();
  });
});

describe("trusted networks", () => {
  test("only sensible names are kept, once each", () => {
    expect(cleanNetworkList(["Office", " Office ", "", "a\nb", 5, "x".repeat(65), "Home"])).toEqual(["Office", "Home"]);
    expect(cleanNetworkList("Office")).toEqual([]);
    expect(parseConfig('{"TrustedNetworks":["Office",3]}').TrustedNetworks).toEqual(["Office"]);
    expect(parseConfig("{}").TrustedNetworks).toEqual([]);
  });
});
