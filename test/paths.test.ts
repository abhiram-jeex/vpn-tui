import { expect, test } from "bun:test";
import { OC_INSTALLER_NAME, OC_INSTALLER_URL } from "../src/core/paths";

// Artifacts of branch builds expire after a week; only this job on a release tag keeps them.
test("installer URL points at a tagged release's permanent artifacts", () => {
  const u = new URL(OC_INSTALLER_URL);
  expect(u.pathname).toMatch(/\/artifacts\/v\d+\.\d+\/raw\//);
  expect(u.pathname.endsWith(`/${OC_INSTALLER_NAME}`)).toBe(true);
  expect(u.searchParams.get("job")).toBe("persist-windows-builds-for-tagged-releases");
});
