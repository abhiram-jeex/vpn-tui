import { describe, expect, test } from "bun:test";
import { inProgramFiles, installDirProblem, installDirSafetyProblem, installPaths, normalizeInstallDir } from "../src/core/install";
import { PROGRAM_FILES } from "../src/core/paths";

describe("install folder", () => {
  test("the paths inside it", () => {
    expect(installPaths("D:\\Apps\\VPN-TUI")).toEqual({ dir: "D:\\Apps\\VPN-TUI", exe: "D:\\Apps\\VPN-TUI\\vpn-tui.exe", link: "D:\\Apps\\VPN-TUI\\vpn.exe" });
  });
  test("typed paths are tidied", () => {
    expect(normalizeInstallDir('  "D:\\Apps\\VPN-TUI\\"  ')).toBe("D:\\Apps\\VPN-TUI");
    expect(normalizeInstallDir("D:\\Apps\\x\\..\\VPN-TUI")).toBe("D:\\Apps\\VPN-TUI");
  });
  test("good places", () => {
    expect(installDirProblem(`${PROGRAM_FILES}\\VPN-TUI`)).toBeNull();
    expect(installDirProblem("D:\\Apps\\VPN-TUI")).toBeNull();
    expect(inProgramFiles(`${PROGRAM_FILES}\\VPN-TUI`)).toBe(true);
    expect(inProgramFiles("D:\\Apps\\VPN-TUI")).toBe(false);
  });
  test("places that would let a normal user swap the program, or make no sense", () => {
    for (const bad of ["", "VPN-TUI", "D:", "D:\\", "\\\\server\\share\\vpn", "C:\\Users\\bob\\vpn", "C:\\Windows\\vpn", "C:\\ProgramData\\vpn", PROGRAM_FILES, "D:\\a|b"]) {
      expect(installDirProblem(bad, { systemDrive: "C:" })).not.toBeNull();
    }
  });
});

// Real permission checks on this PC (they only read ACLs).
describe.skipIf(process.platform !== "win32")("install folder safety (live)", () => {
  test("Program Files is fine; a folder a normal user created is refused", async () => {
    expect(await installDirSafetyProblem(`${PROGRAM_FILES}\\VPN-TUI`)).toBeNull();
    const userOwned = `${process.env.USERPROFILE}\\Desktop\\vpn-tui-test-dir\\VPN-TUI`;
    expect(await installDirSafetyProblem(userOwned)).not.toBeNull();
  }, 60_000);
});
