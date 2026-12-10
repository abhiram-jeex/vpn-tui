import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger, redact, rotate, tailLog } from "../src/core/log";

function tempLogFile() {
  const root = mkdtempSync(join(tmpdir(), "fvlog-"));
  return { root, file: join(root, "logs", "fortivpn.log") };
}

describe("log", () => {
  test("writes timestamped lines, creating the logs folder", () => {
    const { file } = tempLogFile();
    const l = new Logger({ file });
    l.write("hello");
    expect(readFileSync(file, "utf8")).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d {2}hello\r\n$/);
  });
  test("does nothing when the data folder is missing", () => {
    const root = join(tmpdir(), `fvlog-missing-${Date.now()}`);
    const file = join(root, "logs", "fortivpn.log");
    new Logger({ file }).write("x");
    expect(existsSync(root)).toBe(false);
  });
  test("rotates past the size limit and keeps 3 old files", () => {
    const { file } = tempLogFile();
    const l = new Logger({ file, maxBytes: 100, keep: 3 });
    for (let i = 0; i < 40; i++) l.write(`line ${i} ${"x".repeat(30)}`);
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(existsSync(`${file}.2`)).toBe(true);
    expect(existsSync(`${file}.3`)).toBe(true);
    expect(existsSync(`${file}.4`)).toBe(false);
    expect(readFileSync(file, "utf8")).toContain("line 39");
  });
  test("rotate shifts files", () => {
    const { root } = tempLogFile();
    const f = join(root, "a.log");
    writeFileSync(f, "current");
    writeFileSync(`${f}.1`, "one");
    writeFileSync(`${f}.3`, "three");
    rotate(f, 3);
    expect(readFileSync(`${f}.1`, "utf8")).toBe("current");
    expect(readFileSync(`${f}.2`, "utf8")).toBe("one");
    expect(existsSync(f)).toBe(false);
  });
  test("tailLog reads the end, reaching into the rotated file", () => {
    const { root } = tempLogFile();
    mkdirSync(join(root, "t"));
    const f = join(root, "t", "x.log");
    expect(tailLog(5, f)).toEqual([]);
    writeFileSync(`${f}.1`, "a\r\nb\r\nc\r\n");
    writeFileSync(f, "\uFEFFd\r\ne\r\n");
    expect(tailLog(2, f)).toEqual(["d", "e"]);
    expect(tailLog(4, f)).toEqual(["b", "c", "d", "e"]);
    expect(tailLog(0, f)).toEqual([]);
  });
  test("tailLog on a big file starts at a line boundary", () => {
    const { root } = tempLogFile();
    const f = join(root, "big.log");
    writeFileSync(f, Array.from({ length: 5000 }, (_, i) => `line-${i}-${"y".repeat(50)}`).join("\n") + "\n");
    const t = tailLog(3, f);
    expect(t).toEqual([4997, 4998, 4999].map((i) => `line-${i}-${"y".repeat(50)}`));
  });
  test("redacts cookie values", () => {
    expect(redact("COOKIE='abc123'")).toBe("COOKIE=***");
    expect(redact("x SVPNCOOKIE=secret; path=/")).toBe("x SVPNCOOKIE=*** path=/");
    expect(redact("Got session cookie")).toBe("Got session cookie");
  });
});
