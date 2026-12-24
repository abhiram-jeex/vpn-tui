// The installer's own logic is C# (installer/): compile it with its tests, using Windows' own compiler, and run them.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEM_ROOT } from "../src/core/paths";
import { run } from "../src/core/proc";

const csc = join(SYSTEM_ROOT, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const source = (name: string) => join(import.meta.dir, "..", "installer", "Shared", name);

test.skipIf(process.platform !== "win32")("installer: progress lines, folders and PATH", async () => {
  const exe = join(mkdtempSync(join(tmpdir(), "vpnmsi-")), "logic-tests.exe");
  const built = await run([csc, "/nologo", `/out:${exe}`, source("Logic.cs"), source("LogicTests.cs")]);
  expect(built.stdout + built.stderr).toBe("");
  const r = await run([exe]);
  expect(r.stdout.trim()).toBe("ok");
}, 60_000);
