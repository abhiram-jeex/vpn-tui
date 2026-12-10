import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UserError } from "../src/core/flow";
import { MAX_REQUEST_BYTES, SERVICE_DOWN, sendRequest, takeRequests, writeResponse } from "../src/core/queue";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "fvq-"));
}

/** A tiny service: answers every request in `dir` with `answer(req)`. */
function serve(dir: string, answer: (req: Record<string, unknown>) => Record<string, unknown>) {
  const t = setInterval(() => {
    for (const req of takeRequests(dir)) writeResponse(req.id, { ok: true, ...answer(req) } as never, dir);
  }, 20);
  return () => clearInterval(t);
}

describe("request queue", () => {
  test("a request gets the service's answer, and both files are cleaned up", async () => {
    const dir = tempDir();
    const stop = serve(dir, (req) => ({ echoType: req.type, host: req.host }));
    try {
      const res = await sendRequest("save-settings", { host: "vpn.x.com" }, { dir, pollMs: 10 });
      expect(res).toMatchObject({ ok: true, echoType: "save-settings", host: "vpn.x.com" });
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      stop();
    }
  });

  test("a refusal becomes a UserError with the service's message", async () => {
    const dir = tempDir();
    const t = setInterval(() => {
      for (const req of takeRequests(dir)) writeResponse(req.id, { ok: false, error: "Enter the password." }, dir);
    }, 20);
    try {
      await expect(sendRequest("save-settings", {}, { dir, pollMs: 10 })).rejects.toThrow("Enter the password.");
    } finally {
      clearInterval(t);
    }
  });

  test("no service: times out with a clear message and withdraws the request", async () => {
    const dir = tempDir();
    const err = await sendRequest("connect", {}, { dir, timeoutMs: 200, pollMs: 20 }).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe(SERVICE_DOWN);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("not set up: the folder doesn't exist", async () => {
    await expect(sendRequest("connect", {}, { dir: join(tempDir(), "missing") })).rejects.toThrow("isn't set up");
  });

  test("the type and id can't be overridden by the fields", async () => {
    const dir = tempDir();
    const stop = serve(dir, (req) => ({ echoType: req.type }));
    try {
      const res = await sendRequest("ping", { type: "disconnect", id: "x" }, { dir, pollMs: 10 });
      expect(res.echoType).toBe("ping");
    } finally {
      stop();
    }
  });

  test("the service skips and deletes files that aren't valid requests", () => {
    const dir = tempDir();
    const id = "0b8f6f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    writeFileSync(join(dir, "notes.txt"), "x");
    writeFileSync(join(dir, `${id}.req.json`), "{not json");
    writeFileSync(join(dir, "1b8f6f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.req.json"), JSON.stringify({ id: "someone-else", type: "connect" }));
    writeFileSync(join(dir, "2b8f6f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.req.json"), "x".repeat(MAX_REQUEST_BYTES + 1));
    mkdirSync(join(dir, "3b8f6f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.req.json"));
    expect(takeRequests(dir)).toEqual([]);
    expect(readdirSync(dir).filter((n) => n !== "3b8f6f8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b.req.json")).toEqual([]);
  });

  test("requests come out oldest first", () => {
    const dir = tempDir();
    const a = "aaaaaaaa-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const b = "bbbbbbbb-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    writeFileSync(join(dir, `${b}.req.json`), JSON.stringify({ id: b, type: "connect" }));
    writeFileSync(join(dir, `${a}.req.json`), JSON.stringify({ id: a, type: "disconnect" }));
    utimesSync(join(dir, `${b}.req.json`), new Date(2000, 0, 1), new Date(2000, 0, 1));
    expect(takeRequests(dir).map((r) => r.type)).toEqual(["connect", "disconnect"]);
  });

  test("a response never replaces a file already at its name", () => {
    const dir = tempDir();
    const id = "cccccccc-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    writeFileSync(join(dir, `${id}.res.json`), "placed by someone");
    writeResponse(id, { ok: true }, dir);
    expect(Bun.file(join(dir, `${id}.res.json`)).size).toBe("placed by someone".length);
    writeResponse("../escape", { ok: true }, dir);
    expect(existsSync(join(dir, "..", "escape.res.json"))).toBe(false);
  });

  test("stale responses nobody collected are cleaned up", () => {
    const dir = tempDir();
    const id = "dddddddd-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const f = join(dir, `${id}.res.json`);
    writeFileSync(f, "{}");
    takeRequests(dir);
    expect(existsSync(f)).toBe(true); // fresh: the client may still read it
    utimesSync(f, new Date(2000, 0, 1), new Date(2000, 0, 1));
    takeRequests(dir);
    expect(existsSync(f)).toBe(false);
  });
});
