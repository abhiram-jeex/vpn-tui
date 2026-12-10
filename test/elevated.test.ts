// The relay between this window and the elevated helper, with the helper simulated in-process
// (the same code as the real one, minus the UAC prompt).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperArgs, openHelperChannel, runElevated } from "../src/core/elevated";
import { UserError, type ConfirmSpec, type FlowUi } from "../src/core/flow";

function recordingUi(answers: boolean[]) {
  const seen: string[] = [];
  const ui: FlowUi = {
    progress: (t) => void seen.push(`progress:${t}`),
    confirm: async (spec: ConfirmSpec) => {
      seen.push(`confirm:${spec.title}`);
      return answers.shift() ?? false;
    },
  };
  return { ui, seen };
}

/** Starts a fake helper that runs `job` with the real helper channel. */
function fakeHelper(job: (ui: FlowUi) => Promise<unknown>, opts: { crash?: boolean } = {}) {
  let running = true;
  const start = async (session: string) => {
    void (async () => {
      const ch = openHelperChannel(session, process.pid, { alive: async () => true, pollMs: 10 });
      try {
        const result = await job(ch.ui);
        if (!opts.crash) ch.done(result);
      } catch (e) {
        ch.fail(e);
      } finally {
        ch.close();
        running = false;
      }
    })();
    return 4242;
  };
  return { start, alive: async () => running };
}

describe("runElevated", () => {
  test("progress and questions come through, answers go back, the result returns", async () => {
    const { ui, seen } = recordingUi([true, false]);
    const helper = fakeHelper(async (h) => {
      h.progress("Downloading OpenConnect…");
      const a = await h.confirm({ title: "Install OpenConnect?", lines: [] });
      const b = await h.confirm({ title: "Second question", lines: [] });
      h.progress("Done");
      return { a, b, done: ["Installed OpenConnect"] };
    });
    const result = await runElevated<{ a: boolean; b: boolean; done: string[] }>({ task: "setup" }, "S-1-5-21-1-2-3-4", ui, {
      ...helper,
      pollMs: 10,
    });
    expect(result).toEqual({ a: true, b: false, done: ["Installed OpenConnect"] });
    expect(seen).toContain("progress:Downloading OpenConnect…");
    expect(seen.indexOf("confirm:Install OpenConnect?")).toBeLessThan(seen.indexOf("confirm:Second question"));
  });

  test("a UserError in the helper stays a UserError here", async () => {
    const { ui } = recordingUi([]);
    const helper = fakeHelper(async () => {
      throw new UserError("Download failed: HTTP 404");
    });
    const err = (await runElevated({ task: "setup" }, "S-1-5-21-1-2-3-4", ui, { ...helper, pollMs: 10 }).catch((e: Error) => e)) as Error;
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe("Download failed: HTTP 404");
  });

  test("other errors come through as errors", async () => {
    const { ui } = recordingUi([]);
    const helper = fakeHelper(async () => {
      throw new Error("icacls failed");
    });
    const err = (await runElevated({ task: "setup" }, "S-1-5-21-1-2-3-4", ui, { ...helper, pollMs: 10 }).catch((e: Error) => e)) as Error;
    expect(err).not.toBeInstanceOf(UserError);
    expect(err.message).toBe("icacls failed");
  });

  test("a helper that exits without a result is reported", async () => {
    const { ui } = recordingUi([]);
    const helper = fakeHelper(async () => "never sent", { crash: true });
    const err = (await runElevated({ task: "setup" }, "S-1-5-21-1-2-3-4", ui, { ...helper, pollMs: 10 }).catch((e: Error) => e)) as Error;
    expect(err.message).toContain("stopped unexpectedly");
  }, 15_000);

  test("the session folder is removed afterwards", async () => {
    const { ui } = recordingUi([]);
    let session = "";
    const inner = fakeHelper(async () => 1);
    await runElevated({ task: "setup" }, "S-1-5-21-1-2-3-4", ui, {
      start: async (dir) => {
        session = dir;
        return inner.start(dir);
      },
      alive: inner.alive,
      pollMs: 10,
    });
    expect(session).not.toBe("");
    expect(existsSync(session)).toBe(false);
  });
});

describe("helper channel", () => {
  test("never writes into a file someone placed at its name", () => {
    const dir = mkdtempSync(join(tmpdir(), "fvh-"));
    writeFileSync(join(dir, "events.jsonl"), "placed");
    expect(() => openHelperChannel(dir, process.pid)).toThrow();
  });

  test("answers 'no' when the window that asked has gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fvh-"));
    const ch = openHelperChannel(dir, 999999, { alive: async () => false, pollMs: 10 });
    const t0 = Date.now();
    const yes = await ch.ui.confirm({ title: "Delete everything?", lines: [] });
    ch.close();
    expect(yes).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 10_000);

  test("command lines for the helper", () => {
    expect(helperArgs({ task: "setup" }, "S-1-12-1-9", "C:\\t\\s", 77)).toEqual(["setup", "--owner", "S-1-12-1-9", "--session", "C:\\t\\s", "--parent", "77"]);
    expect(helperArgs({ task: "install-openconnect" }, "S-1-12-1-9", "d", 1)).toEqual(["setup", "--openconnect", "--owner", "S-1-12-1-9", "--session", "d", "--parent", "1"]);
    expect(helperArgs({ task: "uninstall", keepSettings: false }, "S-1-12-1-9", "d", 1)).toEqual(["uninstall", "--delete-settings", "--owner", "S-1-12-1-9", "--session", "d", "--parent", "1"]);
    expect(helperArgs({ task: "uninstall", keepSettings: true }, "S-1-12-1-9", "d", 1)[1]).toBe("--keep-settings");
  });
});
