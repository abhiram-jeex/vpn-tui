import { describe, expect, test } from "bun:test";
import { DUMMY_PIN, buildArgs, certChanged, classifyFailure, isGuiExe, ocCandidates, connectedIp, extractPin, isCertFailure, isLoginFailure, isSecretLine, parseVersion } from "../src/core/openconnect";

const base = { url: "https://vpn.x.com:10443/realm", username: "alice", serverCert: "", vpncScript: "C:\\oc\\vpnc-script.js" };

describe("buildArgs", () => {
  test("connect", () => {
    expect(buildArgs({ ...base, mode: "connect", scriptExists: true })).toEqual([
      "--protocol=fortinet", "--non-inter", "--reconnect-timeout=120", "--passwd-on-stdin", "--user=alice",
      "--script=C:\\oc\\vpnc-script.js", "https://vpn.x.com:10443/realm",
    ]);
  });
  test("connect with pin, script absent", () => {
    expect(buildArgs({ ...base, serverCert: "pin-sha256:abc", mode: "connect", scriptExists: false })).toEqual([
      "--protocol=fortinet", "--non-inter", "--reconnect-timeout=120", "--passwd-on-stdin", "--user=alice",
      "--servercert=pin-sha256:abc", "https://vpn.x.com:10443/realm",
    ]);
  });
  test("authenticate never passes the script", () => {
    expect(buildArgs({ ...base, serverCert: "sha256:ff", mode: "authenticate", scriptExists: true })).toEqual([
      "--protocol=fortinet", "--non-inter", "--authenticate", "--passwd-on-stdin", "--user=alice",
      "--servercert=sha256:ff", "https://vpn.x.com:10443/realm",
    ]);
  });
  test("probe: no user or password, dummy pin", () => {
    const a = buildArgs({ ...base, serverCert: "pin-sha256:real", mode: "probe" });
    expect(a).toEqual(["--protocol=fortinet", "--non-inter", "--authenticate", `--servercert=${DUMMY_PIN}`, "https://vpn.x.com:10443/realm"]);
    expect(a.join(" ")).not.toContain("passwd");
  });
  test("DTLS off adds --no-dtls to the tunnel only", () => {
    expect(buildArgs({ ...base, mode: "connect", scriptExists: false, noDtls: true })).toContain("--no-dtls");
    expect(buildArgs({ ...base, mode: "connect", scriptExists: false })).not.toContain("--no-dtls");
    expect(buildArgs({ ...base, mode: "authenticate", noDtls: true })).not.toContain("--no-dtls");
  });
  test("pin override", () => {
    expect(buildArgs({ ...base, serverCert: "pin-sha256:old", pinOverride: "pin-sha256:new", mode: "authenticate" })).toContain("--servercert=pin-sha256:new");
  });
  test("username with spaces stays one argument", () => {
    expect(buildArgs({ ...base, username: "DOMAIN\\Alice Smith", mode: "authenticate" })).toContain("--user=DOMAIN\\Alice Smith");
  });
});

describe("output parsing", () => {
  test("secret lines", () => {
    for (const l of ["COOKIE='SVPNCOOKIE=abc'", "  HOST='1.2.3.4'", "CONNECT_URL='https://x'", "FINGERPRINT='pin-sha256:x'", "RESOLVE=x:1", "Set-Cookie: SVPNCOOKIE=zzz"]) {
      expect(isSecretLine(l)).toBe(true);
    }
    expect(isSecretLine("Connected to 1.2.3.4:443")).toBe(false);
    expect(isSecretLine("Got session cookie")).toBe(false);
  });
  test("login failures", () => {
    for (const l of ["Login failed.", "Authentication failed", "Invalid credentials; try again.", "Permission denied", "401 Unauthorized"]) {
      expect(isLoginFailure(l)).toBe(true);
    }
    expect(isLoginFailure("Connected as 10.0.0.5")).toBe(false);
    expect(isLoginFailure("Failed to connect to host")).toBe(false);
  });
  test("certificate failures", () => {
    expect(isCertFailure("Server certificate verify failed: signer not found")).toBe(true);
    expect(isCertFailure("Server SSL certificate didn't match: pin-sha256:x")).toBe(true);
    expect(isCertFailure("Connected to 1.2.3.4")).toBe(false);
  });
  test("connected IP", () => {
    expect(connectedIp("Configured as 10.212.134.5, with SSL connected and DTLS in progress")).toBe("10.212.134.5");
    expect(connectedIp("Connected as 10.0.0.7 + fe80::1, using SSL")).toBe("10.0.0.7");
    expect(connectedIp("Connected as fd00::5, using SSL")).toBe("fd00::5");
    expect(connectedIp("Connected to HTTPS on vpn.x.com")).toBeNull();
  });
  test("pin extraction ignores the dummy pin", () => {
    const real = "pin-sha256:" + "Q".repeat(43) + "=";
    expect(extractPin(`Server SSL certificate didn't match: ${DUMMY_PIN}\nServer cert pin: ${real}`)).toBe(real);
    expect(extractPin(`only ${DUMMY_PIN}`)).toBeNull();
    expect(extractPin("nothing")).toBeNull();
  });
  test("version", () => {
    expect(parseVersion("OpenConnect version v9.12-188\nUsing GnuTLS 3.8.4.")).toBe("OpenConnect version v9.12-188");
  });
});

describe("finding openconnect", () => {
  test("openconnect-gui.exe is never used", () => {
    expect(isGuiExe("C:\\Program Files\\OpenConnect-GUI\\openconnect-gui.exe")).toBe(true);
    expect(isGuiExe("openconnect-gui.exe")).toBe(true);
    expect(isGuiExe("C:\\Program Files\\OpenConnect\\openconnect.exe")).toBe(false);
    const c = ocCandidates("C:\\Program Files\\OpenConnect-GUI\\openconnect-gui.exe");
    expect(c.some((p) => /openconnect-gui\.exe$/i.test(p))).toBe(false);
    expect(c[0]).toMatch(/\\OpenConnect\\openconnect\.exe$/);
  });
});

describe("classifyFailure", () => {
  // Real output: wrong port (nothing listening), 2026-12-09.
  const unreachable = [
    "GET https://103.98.12.50:40433/",
    "Failed to connect to 103.98.12.50:40433: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.",
    "Failed to connect to host 103.98.12.50",
    "Failed to open HTTPS connection to 103.98.12.50",
    "Failed to complete authentication",
  ];
  // Real output: reachable FortiGate, pin mismatch, 2026-12-09.
  const certMismatch = [
    "GET https://103.98.12.50:40443/",
    "Connected to 103.98.12.50:40443",
    "SSL negotiation with 103.98.12.50",
    "Server certificate verify failed: signer not found",
    "None of the 1 fingerprint(s) specified via --servercert match server's certificate: pin-sha256:UwR9jIqtscYSR1XEDtVZMnakZy24G/dQN1NqMAMwf78=",
    "SSL connection failure: Error in the certificate.",
    "Failed to open HTTPS connection to 103.98.12.50",
    "Failed to complete authentication",
  ];
  // Per fortinet.c: a 405 reply means bad credentials; --non-inter can't re-prompt.
  const badPassword = [
    "GET https://vpn.x.com:40443/",
    "Connected to 203.0.113.5:40443",
    "SSL negotiation with vpn.x.com",
    "Connected to HTTPS on vpn.x.com with ciphersuite (TLS1.3)-(ECDHE-SECP256R1)-(RSA-PSS-RSAE-SHA256)-(AES-256-GCM)",
    "Got HTTP response: HTTP/1.1 405 Method Not Allowed",
    "Invalid credentials; try again.",
    "User input required in non-interactive mode",
    "Failed to complete authentication",
  ];
  const dnsFailure = ["getaddrinfo failed for host 'vpn.nowhere.example': No such host is known.", "Failed to open HTTPS connection to vpn.nowhere.example", "Failed to complete authentication"];
  const refused = ["GET https://10.0.0.1:443/", "Failed to connect to 10.0.0.1:443: No connection could be made because the target machine actively refused it.", "Failed to complete authentication"];

  test("an unreachable gateway is a network failure, not a rejected login", () => {
    expect(classifyFailure(unreachable)).toBe("network");
    expect(classifyFailure(dnsFailure)).toBe("network");
    expect(classifyFailure(refused)).toBe("network");
  });
  test("a certificate problem is a certificate failure", () => {
    expect(classifyFailure(certMismatch)).toBe("cert");
  });
  // Real output (other PC, 2026-12-09): pinned self-signed certificate accepted, login sent.
  const pinnedThenLogin = [
    "GET https://103.98.12.50:40443/",
    "Connected to 103.98.12.50:40443",
    "SSL negotiation with 103.98.12.50",
    "Server certificate verify failed: signer not found",
    "Connected to HTTPS on 103.98.12.50 with ciphersuite (TLS1.3)-(ECDHE-SECP384R1)-(RSA-PSS-RSAE-SHA256)-(AES-256-GCM)",
    "GET https://103.98.12.50:40443/remote/login",
    "POST https://103.98.12.50:40443/remote/logincheck",
  ];
  test("'signer not found' with an accepted pin is not a certificate failure", () => {
    expect(classifyFailure([...pinnedThenLogin, "Invalid credentials; try again.", "Failed to complete authentication"])).toBe("auth");
    expect(classifyFailure(pinnedThenLogin)).toBe("other");
  });
  test("a changed certificate (pin mismatch) is told apart from one that was never pinned", () => {
    expect(certChanged(certMismatch)).toBe(true);
    expect(certChanged(["Server certificate verify failed: signer not found", "SSL connection failure: Error in the certificate."])).toBe(false);
  });
  test("bad credentials are a rejected login", () => {
    expect(classifyFailure(badPassword)).toBe("auth");
    expect(classifyFailure(["Login failed.", "Failed to complete authentication"])).toBe("auth");
  });
  test("reaching the gateway but not finishing authentication counts as rejected", () => {
    // e.g. a token or second step that --non-inter can't answer: retrying can't help either.
    expect(classifyFailure(["Connected to 203.0.113.5:443", "User input required in non-interactive mode", "Failed to complete authentication"])).toBe("auth");
  });
  test("anything else is other", () => {
    expect(classifyFailure([])).toBe("other");
    expect(classifyFailure(["Error establishing Fortinet connection"])).toBe("other");
  });
  test("the generic closing line alone is not a login failure", () => {
    expect(isLoginFailure("Failed to complete authentication")).toBe(false);
  });
});
