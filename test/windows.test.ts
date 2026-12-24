// Runs only on Windows: real PowerShell, DPAPI and process helpers (no admin rights needed).
import { describe, expect, test } from "bun:test";
import { quoteArg } from "../src/core/elevate";
import { powershell, powershellJson, processName, psq, readLines, run } from "../src/core/proc";
import { DecryptError, decryptSecret, encryptSecret } from "../src/core/secret";

const onWindows = process.platform === "win32";

describe.skipIf(!onWindows)("windows", () => {
  test("folder access: the owner reads status and logs and writes requests, but can't read config.json", async () => {
    const { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, unlinkSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { ensureDataDir } = await import("../src/core/config");
    const { currentUserSid, isAdmin } = await import("../src/core/elevate");
    const sid = await currentUserSid();
    const admin = await isAdmin();
    const root = mkdtempSync(join(tmpdir(), "fvacl-"));
    const dirs = { root, logs: join(root, "logs"), status: join(root, "status"), requests: join(root, "requests") };
    writeFileSync(join(root, "config.json"), "{}");
    try {
      await ensureDataDir(sid, dirs);
      writeFileSync(join(root, "status-probe.txt"), "x", { flag: "a" }); // only possible as admin
    } catch {
      // expected without admin rights: the root folder is now SYSTEM + Administrators only
    }
    try {
      // Simulate the service (as the folder's creator we can still write status and logs here).
      // The owner can create, read and delete request files:
      const req = join(dirs.requests, "probe.req.json");
      writeFileSync(req, "{}", { flag: "wx" });
      expect(readFileSync(req, "utf8")).toBe("{}");
      unlinkSync(req);
      // ...can list status and logs:
      expect(Array.isArray(readdirSync(dirs.status))).toBe(true);
      expect(Array.isArray(readdirSync(dirs.logs))).toBe(true);
      // ...but can't read config.json in the root (unless this account is an administrator).
      if (!admin) expect(() => readFileSync(join(root, "config.json"), "utf8")).toThrow();
      // ...and can't write into status or logs (they're read-only for the owner).
      if (!admin) expect(() => writeFileSync(join(dirs.status, "x.txt"), "x")).toThrow();
    } finally {
      // As the folder's owner we may always change its ACL back, then delete it.
      await run([process.env.SystemRoot + "\\System32\\icacls.exe", root, "/grant", `*${sid}:(OI)(CI)F`, "/T", "/C", "/Q"]);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("psq survives tricky values through PowerShell", async () => {
    const values = ["plain", "it's", "a‘b’c", '"dq"', "$env:PATH", "`n back`tick", "semi;colon & | <>", "ünï😀"];
    for (const v of values) {
      const out = await powershell(`[Console]::Out.Write((${psq(v)}))`);
      expect(out).toBe(v);
    }
  }, 60_000);

  test("powershellJson and errors", async () => {
    expect(await powershellJson<{ a: number }>("ConvertTo-Json -Compress -InputObject @{ a = 1 }")).toEqual({ a: 1 });
    await expect(powershell("throw 'boom here'")).rejects.toThrow("boom here");
  }, 60_000);

  test("DPAPI round trip, and compatible with the PowerShell version", async () => {
    const pw = "p@ss w0rd'\"ü€";
    const enc = await encryptSecret(pw);
    expect(enc).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(await decryptSecret(enc)).toBe(pw);

    // Encrypt exactly like FortiVpn.ps1 Protect-Secret, decrypt with ours.
    const legacy = (
      await powershell(
        "Add-Type -AssemblyName System.Security\n" +
          "$Entropy = [Text.Encoding]::UTF8.GetBytes('FortiVpn/openconnect/v1')\n" +
          `$bytes = [Text.Encoding]::UTF8.GetBytes(${psq(pw)})\n` +
          "$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $Entropy, [Security.Cryptography.DataProtectionScope]::LocalMachine)\n" +
          "[Convert]::ToBase64String($enc)",
      )
    ).trim();
    expect(await decryptSecret(legacy)).toBe(pw);

    // And ours decrypts with FortiVpn.ps1 Unprotect-Secret.
    const back = await powershell(
      "Add-Type -AssemblyName System.Security\n" +
        "$Entropy = [Text.Encoding]::UTF8.GetBytes('FortiVpn/openconnect/v1')\n" +
        `$b = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String(${psq(enc)}), $Entropy, [Security.Cryptography.DataProtectionScope]::LocalMachine)\n` +
        "[Console]::Out.Write([Convert]::ToBase64String($b))",
    );
    expect(Buffer.from(back, "base64").toString("utf8")).toBe(pw);
    await expect(decryptSecret("AAAA")).rejects.toThrow("Cannot decrypt");
  }, 120_000);

  test("a decrypt timeout is temporary; a password that can't be decrypted is not", async () => {
    const enc = await encryptSecret("pw");
    const slow = await decryptSecret(enc, 1).catch((e) => e);
    expect(slow).toBeInstanceOf(DecryptError);
    expect(slow.temporary).toBe(true);
    expect(slow.message).not.toContain("Enter it again");
    const bad = await decryptSecret("AAAA").catch((e) => e);
    expect(bad).toBeInstanceOf(DecryptError);
    expect(bad.temporary).toBe(false);
  }, 30_000);

  test("processName and run", async () => {
    expect((await processName(process.pid))?.toLowerCase()).toMatch(/^(bun|vpn)\.exe$/);
    expect(await processName(999999)).toBeNull();
    const r = await run(["cmd.exe", "/c", "echo hi"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("hi");
  }, 60_000);

  test("quoteArg survives Start-Process -ArgumentList (the UAC relaunch path)", async () => {
    const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "fvargs-"));
    const script = join(dir, "echo args.ts");
    const out = join(dir, "out.json");
    writeFileSync(script, `require("node:fs").writeFileSync(process.env.OUT_FILE, JSON.stringify(process.argv.slice(2)))`);
    const args = ["on", "x y", 'say "hi"', "trail\\", "a\\b c\\", "--pause"];
    const argLine = [script, ...args].map(quoteArg).join(" ");
    await powershell(
      `$env:OUT_FILE = ${psq(out)}\nStart-Process -FilePath ${psq(process.execPath)} -ArgumentList ${psq(argLine)} -Wait -NoNewWindow`,
    );
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(args);
  }, 60_000);

  test("readLines handles CRLF split across chunks", async () => {
    const chunks = ["a\r", "\nb\rc", "\n", "d"];
    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        for (const c of chunks) ctl.enqueue(new TextEncoder().encode(c));
        ctl.close();
      },
    });
    const lines: string[] = [];
    await readLines(stream, (l) => lines.push(l));
    expect(lines).toEqual(["a", "b", "c", "d"]);
  });
});
