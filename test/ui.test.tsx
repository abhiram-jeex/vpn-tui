// Renders the real App in OpenTUI's headless test renderer with a fake api, and drives it with keys.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import type { Api } from "../src/core/api";
import type { SetupReport, Status } from "../src/core/client";
import type { PublicSettings } from "../src/core/config";
import type { ConfirmSpec, FlowUi } from "../src/core/flow";
import { App } from "../src/ui/app";

// The app updates state from async work (status polling, tasks) that these tests drive through
// the renderer, not through act(). React's "not wrapped in act(...)" warning is expected noise here.
const realConsoleError = console.error;
beforeAll(() => {
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("not wrapped in act(")) return;
    realConsoleError(...args);
  };
});
afterAll(() => {
  console.error = realConsoleError;
});

type Setup = Awaited<ReturnType<typeof testRender>>;
let current: Setup | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

function status(over: Partial<Status> = {}): Status {
  return {
    phase: "connected",
    message: "Tunnel up",
    gateway: "https://vpn.company.com:10443",
    user: "alice",
    ip: "10.212.134.5",
    since: new Date(Date.now() - 3_725_000).toISOString(),
    ocPid: 4242,
    nextRetryAt: "",
    authFailures: 0,
    serviceRunning: true,
    installed: true,
    configured: true,
    ocInstalled: true,
    setupNeeded: false,
    networks: ["Airtel_kalm_5384"],
    networkTrusted: false,
    ...over,
  };
}

function fakeApi(over: Partial<Api> = {}, calls: string[] = []) {
  const settings: PublicSettings = {
    Host: "vpn.company.com:10443",
    Username: "alice",
    ServerCert: "pin-sha256:abc",
    OpenConnectExe: "C:\\Program Files\\OpenConnect\\openconnect.exe",
    VpncScript: "",
    OwnerSid: "S-1-12-1-1-2-3-4",
    Dtls: "",
    OtherVpn: "",
    InstallDir: "",
    TrustedNetworks: [],
    HasPassword: true,
  };
  const report: SetupReport = {
    items: [
      { id: "data", label: "Data folder", status: "ok", detail: "This account can use the VPN without admin rights" },
      { id: "exe", label: "vpn.exe installed", status: "missing", detail: "Not in C:\\Program Files\\VPN-TUI" },
      { id: "openconnect", label: "OpenConnect", status: "ok", detail: "C:\\Program Files\\OpenConnect\\openconnect.exe" },
      { id: "service", label: "VPN service", status: "warn", detail: "Not running (a starts it)" },
      { id: "path", label: "vpn on PATH", status: "ok", detail: "yes" },
      { id: "legacy", label: "Earlier versions", status: "ok", detail: "None left" },
      { id: "settings", label: "Settings", status: "ok", detail: "alice @ vpn.company.com:10443" },
    ],
    oc: { exe: "C:\\Program Files\\OpenConnect\\openconnect.exe", dir: "C:\\Program Files\\OpenConnect", vpncScript: "", wintun: true },
    runningInstalled: false,
  };
  const api: Api = {
    isAdmin: false,
    sid: "S-1-12-1-1-2-3-4",
    getStatus: async () => status(),
    connect: async () => void calls.push("connect"),
    disconnect: async () => void calls.push("disconnect"),
    setupChecklist: async () => report,
    installDir: () => "C:\\Program Files\\VPN-TUI",
    adminSetup: async (ui: FlowUi, dir?: string) => {
      calls.push("adminSetup");
      if (dir !== "C:\\Program Files\\VPN-TUI") calls.push(`dir:${dir}`);
      ui.progress("Registering the startup task…");
      // A question from the setup job shows up as a dialog in this window.
      const ok = await ui.confirm({ title: "Install OpenConnect?", lines: ["SHA-256: abc"], yes: "Install", no: "Cancel", defaultYes: false });
      calls.push(`install:${ok}`);
      return { done: ["Registered the startup task"], configured: true, cancelled: false, serviceUp: true };
    },
    adminInstallOpenConnect: async () => {
      calls.push("adminInstallOpenConnect");
      return null;
    },
    setOpenConnectPath: async (p: string) => {
      calls.push(`path:${p}`);
      return { exe: report.oc!.exe, wintun: true };
    },
    adminUninstall: async (keep: boolean) => {
      calls.push(`adminUninstall:${keep}`);
      return { lines: ["Removed the startup task"], deferred: false };
    },
    testAndSave: async (input, ui) => {
      calls.push(`save:${input.host}|${input.port}|${input.username}|${input.password}`);
      if (input.dtls === false) calls.push("dtls:off");
      const pin = await ui.confirm({ title: "Pin this certificate?", lines: ["Subject: CN=vpn"], yes: "Pin", no: "Don't pin" } as ConfirmSpec);
      calls.push(`pin:${pin}`);
      return { saved: true, connected: false, message: "Settings saved" };
    },
    readSettings: () => settings,
    setTrustedNetworks: async (list: string[]) => {
      calls.push(`trusted:${list.join(";")}`);
      settings.TrustedNetworks = list;
    },
    setPauseForOtherVpn: async (pause: boolean) => {
      calls.push(`pauseForOther:${pause}`);
      settings.OtherVpn = pause ? "" : "ignore";
    },
    resetCertificate: async (ui: FlowUi) => {
      calls.push("resetCert");
      const ok = await ui.confirm({ title: "Trust this certificate?", lines: ["SHA-256: b843…"], yes: "Trust and pin", no: "Cancel", defaultYes: false });
      calls.push(`trust:${ok}`);
      return { pinned: ok, connected: false, message: ok ? "Certificate pinned" : "Certificate not changed" };
    },
    readClipboard: async () => "clip!pw\r\n",
    writeClipboard: async (text: string) => void calls.push(`copy:${text}`),
    findOpenConnect: () => report.oc,
    tailLog: () => ["2026-12-09 10:00:00  === FortiVpn service started ===", "2026-12-09 10:00:02  openconnect: Configured as 10.212.134.5, with SSL connected"],
    ...over,
  };
  return api;
}

async function render(api: Api, width = 100, height = 30) {
  let quit = false;
  current = await testRender(<App api={api} onQuit={() => (quit = true)} pollMs={0} />, { width, height, exitOnCtrlC: false });
  await current.waitForFrame((f) => f.includes("Gateway") || f.includes("Setup checklist") || f.includes("Setup complete"));
  return { s: current, quitted: () => quit };
}

async function settle(s: Setup) {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 20));
    await s.flush();
  }
  return s.captureCharFrame();
}

describe("TUI", () => {
  test("dashboard shows the connection card, badge and activity", async () => {
    const { s } = await render(fakeApi());
    const f = await settle(s);
    expect(f).toContain("VPN-TUI");
    expect(f).toContain("Sarvada Technology Pvt Ltd");
    expect(f).toContain("▗▄▟██▙▄"); // the logo, drawn beside the Connection card
    expect(f).toContain(" 1 Dashboard ");
    expect(f).toContain("● Connected");
    expect(f).toContain("https://vpn.company.com:10443");
    expect(f).toContain("10.212.134.5");
    expect(f).toContain("Connected for");
    expect(f).toContain("1h 02m");
    expect(f).toContain("4242");
    expect(f).toContain("Recent activity");
    expect(f).toContain("service started");
    expect(f).toContain("c connect");
    expect(f).toContain("q quit");
  });

  test("header badge is right-aligned inside the frame", async () => {
    const { s } = await render(fakeApi(), 80, 24);
    const lines = (await settle(s)).split("\n");
    const header = lines.find((l) => l.includes("1 Dashboard"))!;
    expect(header.trimEnd().endsWith("● Connected │")).toBe(true);
    expect(header.length).toBeLessThanOrEqual(80);
  });

  test("c connects, d disconnects", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("c");
    await settle(s);
    s.mockInput.pressKey("d");
    await settle(s);
    expect(calls).toEqual(["connect", "disconnect"]);
  });

  test("banners point to Setup and Settings", async () => {
    const { s } = await render(fakeApi({ getStatus: async () => status({ phase: "not-setup", configured: false, setupNeeded: true, ip: "", ocPid: 0, message: "Run Setup (2)" }) }));
    const f = await settle(s);
    expect(f).toContain("● Not set up");
    expect(f).toContain("press 2 to open Setup");
    expect(f).toContain("press e (or 3)");
  });

  test("without admin rights, setup runs here: its questions and result appear in this window", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("2");
    let f = await settle(s);
    expect(f).toContain("a run setup (UAC)");
    expect(f).toContain("Day-to-day use");
    s.mockInput.pressKey("a");
    f = await settle(s);
    expect(f).toContain("Install folder");
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(calls).toEqual(["adminSetup"]);
    expect(f).toContain("Install OpenConnect?");
    s.mockInput.pressKey("y");
    f = await settle(s);
    expect(calls).toEqual(["adminSetup", "install:true"]);
    expect(f).toContain("Setup complete");
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(f).toContain("Setup checklist");
  });

  test("setup: another install folder can be entered; a bad one is refused before anything runs", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("2");
    await settle(s);
    s.mockInput.pressKey("a");
    await settle(s);
    s.mockInput.pressKey("u", { ctrl: true });
    await s.mockInput.typeText("C:\\Users\\bob\\vpn");
    s.mockInput.pressEnter();
    let f = await settle(s);
    expect(calls).toEqual([]);
    expect(f).toContain("user profiles");
    s.mockInput.pressKey("a");
    await settle(s);
    s.mockInput.pressKey("u", { ctrl: true });
    await s.mockInput.typeText("D:\\Apps\\VPN-TUI");
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(calls).toEqual(["adminSetup", "dir:D:\\Apps\\VPN-TUI"]);
  });

  test("uninstall asks both questions here, then runs", async () => {
    const calls: string[] = [];
    const { s, quitted } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("2");
    await settle(s);
    s.mockInput.pressKey("u");
    let f = await settle(s);
    expect(f).toContain("It asks for administrator rights (UAC).");
    s.mockInput.pressKey("y");
    f = await settle(s);
    expect(f).toContain("Delete your settings too?");
    s.mockInput.pressKey("n");
    f = await settle(s);
    expect(calls).toEqual(["adminUninstall:true"]);
    expect(f).toContain("Removed the startup task");
    s.mockInput.pressEnter();
    await settle(s);
    expect(quitted()).toBe(true);
  });

  test("setup screen lists the checklist and runs setup (with admin rights)", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({ isAdmin: true }, calls));
    s.mockInput.pressKey("2");
    let f = await settle(s);
    expect(f).toContain("Setup checklist");
    expect(f).toContain("✔ 1. Data folder");
    expect(f).toContain("✖ 2. vpn.exe installed");
    expect(f).toContain("! 4. VPN service");
    expect(f).toContain("Running with admin rights.");
    s.mockInput.pressKey("a");
    await settle(s);
    s.mockInput.pressEnter(); // keep the install folder
    f = await settle(s);
    expect(calls).toContain("adminSetup");
    s.mockInput.pressKey("y");
    f = await settle(s);
    expect(f).toContain("Setup complete");
    expect(f).toContain("Registered the startup task");
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(f).not.toContain("Enter or Esc to close");
    expect(f).toContain("Setup checklist");
  });

  test("p prompts for the OpenConnect path", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("2");
    await settle(s);
    s.mockInput.pressKey("p");
    let f = await settle(s);
    expect(f).toContain("Use an existing openconnect.exe");
    s.mockInput.pressKey("u", { ctrl: true });
    await s.mockInput.typeText("D:\\oc");
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(calls).toContain("path:D:\\oc");
  });

  test("settings: edit fields, port, masked password, digits typed into fields, Test & save with a dialog", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("3");
    let f = await settle(s);
    expect(f).toContain("VPN settings");
    expect(f).toMatch(/Host\s+vpn\.company\.com\s/); // the port moved to its own field
    expect(f).toMatch(/Port\s+10443/);
    expect(f).toContain("(saved; leave empty to keep it)");
    expect(f).toContain("pin-sha256:abc");

    // Host: edit, clear, type (digits and q go into the field, not to the global keys)
    s.mockInput.pressEnter();
    s.mockInput.pressKey("u", { ctrl: true });
    await s.mockInput.typeText("vpn2.q.com");
    s.mockInput.pressEnter(); // → Port, still editing
    s.mockInput.pressKey("u", { ctrl: true });
    await s.mockInput.typeText("84a43"); // letters are ignored in the port
    s.mockInput.pressEnter(); // → Username
    s.mockInput.pressKey("e", { ctrl: true });
    await s.mockInput.typeText("1");
    s.mockInput.pressEnter(); // → Password
    await s.mockInput.typeText("s3cret");
    f = await settle(s);
    expect(f).toContain("vpn2.q.com");
    expect(f).toMatch(/Port\s+8443/);
    expect(f).toContain("alice1");
    expect(f).toContain("••••••");
    expect(f).not.toContain("s3cret");
    expect(f).toContain("Unsaved changes");
    expect(f).toContain(" 3 Settings "); // still on Settings despite typing digits

    s.mockInput.pressEscape();
    s.mockInput.pressKey("s", { ctrl: true });
    f = await settle(s);
    expect(f).toContain("Pin this certificate?");
    s.mockInput.pressKey("y");
    f = await settle(s);
    expect(calls).toEqual(["save:vpn2.q.com|8443|alice1|s3cret", "pin:true"]);
    expect(f).toContain("Settings saved");
  });

  test("settings: Ctrl+V pastes the clipboard into the selected field", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("3");
    await settle(s);
    s.mockInput.pressArrow("down");
    s.mockInput.pressArrow("down");
    s.mockInput.pressArrow("down"); // Password
    s.mockInput.pressKey("v", { ctrl: true });
    let f = await settle(s);
    expect(f).toContain("•••••••"); // clip!pw, line break dropped
    s.mockInput.pressKey("s", { ctrl: true });
    await settle(s);
    s.mockInput.pressKey("n");
    f = await settle(s);
    expect(calls[0]).toBe("save:vpn.company.com|10443|alice|clip!pw");
  });

  test("settings: DTLS can be turned off, and the choice is saved", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("3");
    let f = await settle(s);
    expect(f).toContain("DTLS (UDP)");
    expect(f).toContain("[x] on");
    for (let i = 0; i < 4; i++) s.mockInput.pressArrow("down"); // Host → Port → Username → Password → DTLS
    s.mockInput.pressKey(" ");
    f = await settle(s);
    expect(f).toContain("[ ] off");
    expect(f).toContain("Unsaved changes");
    s.mockInput.pressKey("s", { ctrl: true });
    await settle(s);
    s.mockInput.pressKey("n");
    await settle(s);
    expect(calls).toEqual(["save:vpn.company.com|10443|alice|", "dtls:off", "pin:false"]);
  });

  test("settings: Reset certificate asks before trusting the new certificate", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("3");
    let f = await settle(s);
    expect(f).toContain("[ Reset certificate ]");
    for (let i = 0; i < 7; i++) s.mockInput.pressArrow("down"); // … DTLS, Test & save, Revert, Reset certificate
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(f).toContain("Trust this certificate?");
    s.mockInput.pressKey("y");
    f = await settle(s);
    expect(calls).toEqual(["resetCert", "trust:true"]);
    expect(f).toContain("Certificate pinned");
  });

  test("dashboard: a changed certificate points to Reset certificate", async () => {
    const { s } = await render(fakeApi({ getStatus: async () => status({ phase: "cert-changed", message: "The gateway's certificate changed", ip: "", ocPid: 0 }) }));
    const f = await settle(s);
    expect(f).toContain("● Certificate changed");
    expect(f).toContain("Reset certificate to review it");
  });

  test("dashboard shows the network and whether it's trusted", async () => {
    let { s } = await render(fakeApi());
    let f = await settle(s);
    expect(f).toMatch(/Network\s+Airtel_kalm_5384/);
    expect(f).not.toContain("(trusted)");
    await current?.dispose();
    ({ s } = await render(fakeApi({ getStatus: async () => status({ networkTrusted: true }) })));
    f = await settle(s);
    expect(f).toContain("Airtel_kalm_5384  (trusted)");
  });

  test("settings: trust the current network, then edit the list", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("3");
    let f = await settle(s);
    expect(f).toMatch(/Network\s+\[ \] trust\s+Airtel_kalm_5384/);
    for (let i = 0; i < 8; i++) s.mockInput.pressArrow("down"); // … Reset certificate, Network
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(calls).toEqual(["trusted:Airtel_kalm_5384"]);
    expect(f).toContain("Trusted: Airtel_kalm_5384");
    s.mockInput.pressArrow("down"); // Trusted list
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(f).toContain("Trusted networks");
    s.mockInput.pressKey("e", { ctrl: true });
    await s.mockInput.typeText("; Office Wi-Fi");
    s.mockInput.pressEnter();
    await settle(s);
    expect(calls.at(-1)).toBe("trusted:Airtel_kalm_5384;Office Wi-Fi");
  });

  test("settings: pausing for other VPNs can be turned off and on, keeping unsaved edits", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("3");
    let f = await settle(s);
    expect(f).toMatch(/Other VPNs\s+\[x\] pause/);
    expect(f).toContain("Some VPNs may not work at the same time as this one.");
    for (let i = 0; i < 4; i++) s.mockInput.pressArrow("down"); // DTLS
    s.mockInput.pressKey(" ");
    for (let i = 0; i < 6; i++) s.mockInput.pressArrow("down"); // … Trusted, Other VPNs
    s.mockInput.pressKey(" ");
    f = await settle(s);
    expect(f).toMatch(/Other VPNs\s+\[ \] pause/);
    expect(f).toContain("[ ] off"); // the unsaved DTLS change is still there
    s.mockInput.pressEnter();
    f = await settle(s);
    expect(f).toMatch(/Other VPNs\s+\[x\] pause/);
    expect(calls).toEqual(["pauseForOther:false", "pauseForOther:true"]);
  });

  test("settings: bracketed paste goes into the field", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("3");
    await settle(s);
    s.mockInput.pressArrow("down");
    s.mockInput.pressArrow("down"); // Username
    s.mockInput.pressEnter();
    s.mockInput.pressKey("u", { ctrl: true });
    await s.mockInput.pasteBracketedText("bob");
    const f = await settle(s);
    expect(f).toMatch(/Username\s+bob/);
  });

  test("dialog: n answers no, arrows choose, Esc cancels", async () => {
    const calls: string[] = [];
    const { s } = await render(fakeApi({}, calls));
    s.mockInput.pressKey("3");
    await settle(s);
    s.mockInput.pressKey("s", { ctrl: true });
    await settle(s);
    s.mockInput.pressKey("n");
    await settle(s);
    expect(calls.at(-1)).toBe("pin:false");
    s.mockInput.pressKey("s", { ctrl: true });
    await settle(s);
    s.mockInput.pressArrow("right");
    s.mockInput.pressEnter();
    await settle(s);
    expect(calls.at(-1)).toBe("pin:false");
    s.mockInput.pressKey("s", { ctrl: true });
    await settle(s);
    s.mockInput.pressEscape();
    await settle(s);
    expect(calls.at(-1)).toBe("pin:false");
  });

  test("errors from a task become a notice", async () => {
    const { s } = await render(
      fakeApi({
        connect: async () => {
          throw new Error("task missing");
        },
      }),
    );
    s.mockInput.pressKey("c");
    const f = await settle(s);
    expect(f).toContain("Error: task missing");
  });

  test("logs screen shows lines and follow state", async () => {
    const many = Array.from({ length: 100 }, (_, i) => `2026-12-09 10:00:${String(i % 60).padStart(2, "0")}  line ${i}`);
    const { s } = await render(fakeApi({ tailLog: () => many }), 100, 24);
    s.mockInput.pressKey("4");
    let f = await settle(s);
    expect(f).toContain("follow: on");
    expect(f).toContain("line 99");
    expect(f).not.toContain("line 50 ");
    s.mockInput.pressKey("g");
    f = await settle(s);
    expect(f).toContain("follow: off");
    expect(f).toContain("line 0");
    s.mockInput.pressKey("g", { shift: true });
    f = await settle(s);
    expect(f).toContain("follow: on");
    expect(f).toContain("line 99");
  });

  test("Ctrl+C copies the mouse selection instead of quitting", async () => {
    const calls: string[] = [];
    const { s, quitted } = await render(fakeApi({}, calls));
    const lines = (await settle(s)).split("\n");
    const y = lines.findIndex((l) => l.includes("Gateway"));
    const x = lines[y]!.indexOf("https://");
    await s.mockMouse.drag(x, y, x + "https://vpn.company.com".length - 1, y);
    await settle(s);
    s.mockInput.pressCtrlC();
    const f = await settle(s);
    expect(quitted()).toBe(false);
    expect(calls).toEqual(["copy:https://vpn.company.com"]);
    expect(f).toContain("Copied 23 characters");
  });

  test("Ctrl+C with nothing selected asks first; a second Ctrl+C quits", async () => {
    const { s, quitted } = await render(fakeApi());
    s.mockInput.pressCtrlC();
    const f = await settle(s);
    expect(quitted()).toBe(false);
    expect(f).toContain("Press Ctrl+C again to quit");
    s.mockInput.pressCtrlC();
    await settle(s);
    expect(quitted()).toBe(true);
  });

  test("q quits; 1-4 switch screens", async () => {
    const { s, quitted } = await render(fakeApi());
    s.mockInput.pressKey("4");
    expect(await settle(s)).toContain("follow:");
    s.mockInput.pressKey("1");
    expect(await settle(s)).toContain("Recent activity");
    s.mockInput.pressKey("q");
    await settle(s);
    expect(quitted()).toBe(true);
  });

  test("small terminal still renders", async () => {
    const { s } = await render(fakeApi(), 60, 16);
    const f = await settle(s);
    expect(f).toContain("Connected");
  });
});
