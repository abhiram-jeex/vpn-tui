import { describe, expect, test } from "bun:test";
import { inProgramFiles, installDirProblem, installDirSafetyProblem, installPaths, normalizeInstallDir } from "../src/core/install";
import { PROGRAM_FILES } from "../src/core/paths";

describe("install folder", () => {
  test("the paths inside it", () => {
    expect(installPaths("D:\\Apps\\VPN-TUI")).toEqual({ dir: "D:\\Apps\\VPN-TUI", exe: "D:\\Apps\\VPN-TUI\\vpn-tui.exe", link: "D:\\Apps\\VPN-TUI\\vpn.exe", tray: "D:\\Apps\\VPN-TUI\\vpn-tray.exe" });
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
// These read the real permissions of this PC's folders, so they depend on how the machine is set
// up. They run on a normal Windows PC and are skipped in CI (build machines are set up differently).
describe.skipIf(process.platform !== "win32" || Boolean(process.env.CI))("install folder safety (live)", () => {
  test("C:\\Program Files\\VPN-TUI is accepted", async () => {
    expect(await installDirSafetyProblem(`${PROGRAM_FILES}\\VPN-TUI`)).toBeNull();
  }, 60_000);
  test("a folder below the user's profile is refused", async () => {
    const userOwned = `${process.env.USERPROFILE}\\Desktop\\vpn-tui-test-dir\\VPN-TUI`;
    expect(await installDirSafetyProblem(userOwned)).not.toBeNull();
  }, 60_000);
});
