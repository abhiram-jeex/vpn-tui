import { describe, expect, test } from "bun:test";
import { applyKey, editState, insertText, viewport, type EditKey } from "../src/ui/textedit";

const k = (name: string, sequence = "", mods: Partial<EditKey> = {}): EditKey => ({ name, sequence, ctrl: false, meta: false, ...mods });
const type = (s: string) => k(s === " " ? "space" : s.toLowerCase(), s);

describe("textedit", () => {
  test("insert and cursor moves", () => {
    let s = editState();
    for (const ch of "abc") s = applyKey(s, type(ch)).state;
    expect(s).toEqual({ value: "abc", cursor: 3 });
    s = applyKey(s, k("left")).state;
    s = applyKey(s, type("X")).state;
    expect(s).toEqual({ value: "abXc", cursor: 3 });
    s = applyKey(s, k("home")).state;
    expect(s.cursor).toBe(0);
    s = applyKey(s, k("left")).state;
    expect(s.cursor).toBe(0);
    s = applyKey(s, k("end")).state;
    s = applyKey(s, k("right")).state;
    expect(s.cursor).toBe(4);
  });
  test("backspace and delete", () => {
    let s = { value: "abcd", cursor: 2 };
    s = applyKey(s, k("backspace", "\x7f")).state;
    expect(s).toEqual({ value: "acd", cursor: 1 });
    s = applyKey(s, k("delete", "\x1b[3~")).state;
    expect(s).toEqual({ value: "ad", cursor: 1 });
    expect(applyKey({ value: "a", cursor: 0 }, k("backspace")).state).toEqual({ value: "a", cursor: 0 });
    expect(applyKey({ value: "a", cursor: 1 }, k("delete")).state).toEqual({ value: "a", cursor: 1 });
  });
  test("Ctrl+U clears, Ctrl+A/E jump", () => {
    expect(applyKey({ value: "secret", cursor: 3 }, k("u", "\x15", { ctrl: true })).state).toEqual({ value: "", cursor: 0 });
    expect(applyKey({ value: "abc", cursor: 3 }, k("a", "\x01", { ctrl: true })).state.cursor).toBe(0);
    expect(applyKey({ value: "abc", cursor: 0 }, k("e", "\x05", { ctrl: true })).state.cursor).toBe(3);
  });
  test("kitty Ctrl+U (sequence 'u') is not typed", () => {
    expect(applyKey({ value: "ab", cursor: 2 }, k("u", "u", { ctrl: true })).state.value).toBe("");
    expect(applyKey({ value: "ab", cursor: 2 }, k("x", "x", { ctrl: true })).handled).toBe(false);
  });
  test("paste", () => {
    expect(insertText({ value: "ab", cursor: 1 }, "XYZ\r\n")).toEqual({ value: "aXYZb", cursor: 4 });
    expect(insertText({ value: "", cursor: 0 }, "p\tw\x1bd")).toEqual({ value: "pwd", cursor: 3 });
    expect(applyKey({ value: "", cursor: 0 }, k("h", "hello")).state.value).toBe("hello");
  });
  test("non-printable keys are ignored", () => {
    const s = { value: "ab", cursor: 1 };
    for (const key of [k("return", "\r"), k("tab", "\t"), k("escape", "\x1b"), k("up", "\x1b[A"), k("f1", "\x1bOP"), k("x", "x", { meta: true })]) {
      const r = applyKey(s, key);
      expect(r.handled).toBe(false);
      expect(r.state).toEqual(s);
    }
  });
  test("unicode is edited by character", () => {
    let s = editState("pä😀");
    expect(s.cursor).toBe(3);
    s = applyKey(s, k("backspace")).state;
    expect(s).toEqual({ value: "pä", cursor: 2 });
    s = applyKey(s, k("€", "€")).state;
    expect(s.value).toBe("pä€");
  });
  test("viewport keeps the cursor visible and masks", () => {
    expect(viewport({ value: "abcdef", cursor: 6 }, 4)).toEqual({ text: "def", cursor: 3 });
    expect(viewport({ value: "abcdef", cursor: 2 }, 4)).toEqual({ text: "abcd", cursor: 2 });
    expect(viewport({ value: "abc", cursor: 1 }, 10, "•")).toEqual({ text: "•••", cursor: 1 });
  });
});
