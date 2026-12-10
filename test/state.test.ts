import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextState, parseState, readState, writeState } from "../src/core/state";

const t0 = new Date("2026-12-09T10:00:00Z");
const t1 = new Date("2026-12-09T10:05:00Z");

describe("state", () => {
  test("since changes only when the phase changes", () => {
    const a = nextState(null, { phase: "connecting", gateway: "g", user: "u", ocPid: 5 }, t0, 1);
    expect(a.since).toBe(t0.toISOString());
    const b = nextState(a, { phase: "connecting", message: "still" }, t1, 1);
    expect(b.since).toBe(t0.toISOString());
    expect(b.updatedAt).toBe(t1.toISOString());
    const c = nextState(b, { phase: "connected", ip: "10.0.0.5" }, t1, 1);
    expect(c.since).toBe(t1.toISOString());
  });
  test("fields are cleaned up outside their phases; others carry over", () => {
    const a = nextState(null, { phase: "connected", ip: "10.0.0.5", ocPid: 9, gateway: "g", user: "u", authFailures: 0 }, t0, 1);
    expect(a.ocPid).toBe(9);
    const b = nextState(a, { phase: "reconnecting", nextRetryAt: t1.toISOString(), message: "exited" }, t0, 1);
    expect(b).toMatchObject({ ip: "", ocPid: 0, nextRetryAt: t1.toISOString(), gateway: "g", user: "u", message: "exited" });
    const c = nextState(b, { phase: "connecting", authFailures: 1 }, t1, 1);
    expect(c).toMatchObject({ nextRetryAt: "", message: "", authFailures: 1, ocPid: 0 });
  });
  test("writeState / readState, with reset", () => {
    const f = join(mkdtempSync(join(tmpdir(), "fvst-")), "state.json");
    expect(readState(f)).toBeNull();
    writeState({ phase: "connected", ip: "1.2.3.4", gateway: "g" }, { file: f, now: t0 });
    expect(readState(f)).toMatchObject({ phase: "connected", ip: "1.2.3.4", gateway: "g", runnerPid: process.pid });
    const s = writeState({ phase: "starting" }, { file: f, reset: true, now: t1 });
    expect(s.gateway).toBe("");
    expect(JSON.parse(readFileSync(f, "utf8")).phase).toBe("starting");
  });
  test("invalid files read as null", () => {
    const f = join(mkdtempSync(join(tmpdir(), "fvst-")), "state.json");
    writeFileSync(f, "{bad");
    expect(readState(f)).toBeNull();
    expect(parseState('{"phase":"flying"}')).toBeNull();
    expect(parseState('\uFEFF{"phase":"stopped","ocPid":"x"}')).toMatchObject({ phase: "stopped", ocPid: 0 });
  });
});
