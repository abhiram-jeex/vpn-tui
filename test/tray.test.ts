// The tray icon's logic is C# (tray/): compile it with its tests, using Windows' own compiler, and run them.
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEM_ROOT } from "../src/core/paths";
import { run, sleep } from "../src/core/proc";
import { replaceFile, stopTray } from "../src/core/tray";

const root = join(import.meta.dir, "..");
const csc = join(SYSTEM_ROOT, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const source = (name: string) => join(root, "tray", name);

describe.skipIf(process.platform !== "win32")("tray icon", () => {
  test("status, texts and notifications", async () => {
    const exe = join(mkdtempSync(join(tmpdir(), "vpntray-")), "tray-tests.exe");
    const built = await run([csc, "/nologo", `/out:${exe}`, "/reference:System.Web.Extensions.dll", source("TrayLogic.cs"), source("TrayTests.cs")]);
    expect(built.stdout + built.stderr).toBe("");
    const r = await run([exe]);
    expect(r.stdout.trim()).toBe("ok");
    expect(r.code).toBe(0);
  }, 60_000);

  test("setup can close a running one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpntray-"));
    const exe = join(dir, "vpn-tray.exe");
    const icon = join(root, "assets", "icon.ico");
    const refs = ["System", "System.Drawing", "System.Windows.Forms", "System.Web.Extensions"].map((r) => `/reference:${r}.dll`);
    const built = await run([csc, "/nologo", "/target:winexe", `/out:${exe}`, `/resource:${icon},icon.ico`, ...refs, source("TrayLogic.cs"), source("VpnTray.cs")]);
    expect(built.stdout + built.stderr).toBe("");
    mkdirSync(join(dir, "data", "status"), { recursive: true });
    writeFileSync(join(dir, "data", "status", "state.json"), JSON.stringify({ phase: "stopped", heartbeatAt: new Date().toISOString() }));
    const tray = Bun.spawn([exe, "--data", join(dir, "data")]);
    try {
      await sleep(2000);
      expect(tray.exitCode).toBeNull();
      await stopTray(dir, 20);
      expect(await Promise.race([tray.exited, sleep(2000).then(() => "still running")])).toBe(0); // left by itself
      expect(existsSync(join(dir, "vpn-tray.stop"))).toBe(false);
    } finally {
      tray.kill();
    }
  }, 60_000);
});

test("a program's file is replaced once it is no longer locked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vpn-replace-"));
  const exe = join(dir, "busy.exe");
  copyFileSync(join(SYSTEM_ROOT, "System32", "ping.exe"), exe);
  writeFileSync(`${exe}.new`, "new");
  const p = Bun.spawn([exe, "-n", "60", "127.0.0.1"], { stdout: "ignore" });
  try {
    await expect(replaceFile(`${exe}.new`, exe, 1)).rejects.toThrow(); // running: locked
    setTimeout(() => p.kill(), 600);
    await replaceFile(`${exe}.new`, exe);
    expect(readFileSync(exe, "utf8")).toBe("new");
  } finally {
    p.kill();
  }
}, 20_000);
