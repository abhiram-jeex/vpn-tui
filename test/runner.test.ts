import { describe, expect, test } from "bun:test";
import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS, abnormalExit, failureMessage, nextDelay } from "../src/core/runner";

describe("nextDelay", () => {
  test("backs off 5 → 10 → 20 … up to 300 s", () => {
    let d = 0;
    const seen: number[] = [];
    for (let i = 0; i < 9; i++) {
      d = nextDelay(d, 1000, false);
      seen.push(d / 1000);
    }
    expect(seen).toEqual([5, 10, 20, 40, 80, 160, 300, 300, 300]);
  });
  test("a connection of 2 minutes or more retries after 5 s", () => {
    expect(nextDelay(160_000, 120_000, false)).toBe(FIRST_BACKOFF_MS);
    expect(nextDelay(160_000, 119_999, false)).toBe(MAX_BACKOFF_MS);
  });
  test("a rejected login waits 300 s", () => {
    expect(nextDelay(0, 500, true)).toBe(MAX_BACKOFF_MS);
    expect(nextDelay(0, 500_000, true)).toBe(MAX_BACKOFF_MS);
  });
});

describe("failureMessage", () => {
  test("an unreachable gateway isn't reported as a rejected login", () => {
    expect(failureMessage("network", "103.98.12.50:40433", 1, 0)).toBe("Can't reach 103.98.12.50:40433 (check the network, host and port)");
    expect(failureMessage("auth", "h:1", 1, 2)).toBe("Login rejected (2 of 3)");
    expect(failureMessage("cert", "h:1", 1, 0)).toContain("Certificate");
    expect(failureMessage("other", "h:1", 2, 0)).toBe("openconnect exited (code 2)");
  });
});

describe("abnormal exits", () => {
  test("openconnect only exits with 0, 1 or 2; anything else means it was stopped or crashed", () => {
    for (const c of [0, 1, 2]) expect(abnormalExit(c)).toBe(false);
    for (const c of [255, 5, 9, 53, 127, 3]) expect(abnormalExit(c)).toBe(true);
  });
  test("the message says so instead of just showing the code", () => {
    expect(failureMessage("other", "h:1", 255, 0)).toBe(
      "openconnect was stopped unexpectedly (exit code 255): security software or a crash (see the Windows event log)",
    );
    expect(failureMessage("other", "h:1", 1, 0)).toBe("openconnect exited (code 1)");
  });
});
