import { describe, expect, test } from "bun:test";
import { fingerprintProblem } from "../src/core/admin";
import { installerUi, msiSetupProblem, ownerAfterInstall, parseMsiInstall, stepLine } from "../src/core/msi";
import { pickOwner } from "../src/core/owner";
import pkg from "../package.json";
import { COMPANY, OC_INSTALLER_SHA256 } from "../src/core/paths";

const SID = "S-1-12-1-1-2-3-4";

test("the app and the build use the same company name", () => {
  expect(pkg.author).toBe(COMPANY);
});

describe("MSI steps", () => {
  test("a progress line stays one line", () => {
    expect(stepLine("step", "Copied a|b")).toBe("step|Copied a|b");
    expect(stepLine("fail", " it broke:\r\n  because\n")).toBe("fail|it broke: because");
  });

  test("download progress replaces its own line", () => {
    const lines: string[] = [];
    const ui = installerUi((l) => lines.push(l));
    ui.progress("Downloading OpenConnect…");
    ui.progress("Downloading OpenConnect… 1.0 / 3.3 MB");
    ui.progress("Checking the installer…");
    expect(lines).toEqual(["step|Downloading OpenConnect…", "same|Downloading OpenConnect… 1.0 / 3.3 MB", "step|Checking the installer…"]);
  });

  test("a question is never approved unattended", async () => {
    expect(await installerUi(() => {}).confirm({ title: "?", lines: [] })).toBe(false);
  });

  test("only the known OpenConnect installer is run", () => {
    expect(fingerprintProblem(OC_INSTALLER_SHA256.toUpperCase(), OC_INSTALLER_SHA256)).toBeNull();
    expect(fingerprintProblem("ab".repeat(32), OC_INSTALLER_SHA256)).toContain("wasn't run");
  });

  test("an update keeps who may use the VPN", () => {
    expect(ownerAfterInstall(SID, "S-1-5-21-1-2-3-1001")).toBe(SID);
    expect(ownerAfterInstall("", SID)).toBe(SID);
    expect(ownerAfterInstall("", "")).toBe("");
  });
});

describe("an MSI install", () => {
  const code = "{0F0E0D0C-0B0A-4908-8706-050403020100}";
  const reg = `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\VPN-TUI\r\n    InstallDir    REG_SZ    D:\\My Apps\\VPN-TUI\\\r\n    ProductCode    REG_SZ    ${code}\r\n\r\n`;

  test("is recognised by what the MSI stored", () => {
    expect(parseMsiInstall(reg)).toEqual({ productCode: code, dir: "D:\\My Apps\\VPN-TUI" });
    expect(parseMsiInstall("")).toBeNull();
    expect(parseMsiInstall(reg.replace(code, "& calc.exe"))).toBeNull();
  });

  test("is only repaired by Setup, not updated or moved", () => {
    const msi = parseMsiInstall(reg)!;
    expect(msiSetupProblem(null, "D:\\X", false)).toBeNull();
    expect(msiSetupProblem(msi, "d:\\my apps\\vpn-tui", true)).toBeNull();
    expect(msiSetupProblem(msi, msi.dir, false)).toContain("run the new VPN-TUI.msi");
    expect(msiSetupProblem(msi, "D:\\X", true)).toContain("To move it");
  });
});

describe("owner after a silent install", () => {
  test("is the person signed in longest", () => {
    expect(
      pickOwner([
        { sid: "S-1-5-21-1-2-3-1002", user: "second", started: 200 },
        { sid: SID, user: "first", started: 100 },
      ]),
    ).toBe(SID);
  });

  test("is never Windows' setup account or SYSTEM", () => {
    expect(
      pickOwner([
        { sid: "S-1-5-21-1-2-3-1000", user: "defaultuser0", started: 1 },
        { sid: "S-1-5-18", user: "SYSTEM", started: 2 },
      ]),
    ).toBeNull();
    expect(pickOwner([])).toBeNull();
  });
});
