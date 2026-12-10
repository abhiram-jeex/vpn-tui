// Pure text-field editing logic. The cursor counts characters (code points), not UTF-16 units.

export interface EditState {
  value: string;
  cursor: number;
}

/** The parts of a key event the editor needs (OpenTUI's KeyEvent fits). */
export interface EditKey {
  name: string;
  sequence: string;
  ctrl: boolean;
  meta: boolean;
}

export function editState(value = ""): EditState {
  return { value, cursor: Array.from(value).length };
}

function chars(s: string): string[] {
  return Array.from(s);
}

function isPrintable(ch: string): boolean {
  const code = ch.codePointAt(0)!;
  return code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code < 0xa0);
}

/** Text that can go into a single-line field: line breaks and tabs dropped, no control characters. */
export function printableText(text: string): string {
  return chars(text.replace(/[\r\n\t]/g, "")).filter(isPrintable).join("");
}

/** Inserts text at the cursor (typing or paste). */
export function insertText(s: EditState, text: string): EditState {
  const ins = chars(printableText(text));
  if (!ins.length) return s;
  const c = chars(s.value);
  const at = Math.max(0, Math.min(s.cursor, c.length));
  c.splice(at, 0, ...ins);
  return { value: c.join(""), cursor: at + ins.length };
}

/**
 * Applies one key. `handled` is false for keys the editor doesn't use (Enter, Tab, Esc, Up/Down,
 * function keys, other Ctrl combinations), so the screen can act on them.
 */
export function applyKey(s: EditState, key: EditKey): { state: EditState; handled: boolean } {
  const c = chars(s.value);
  const cur = Math.max(0, Math.min(s.cursor, c.length));
  const done = (state: EditState) => ({ state, handled: true });

  switch (key.name) {
    case "left":
      return done({ value: s.value, cursor: Math.max(0, cur - 1) });
    case "right":
      return done({ value: s.value, cursor: Math.min(c.length, cur + 1) });
    case "home":
      return done({ value: s.value, cursor: 0 });
    case "end":
      return done({ value: s.value, cursor: c.length });
    case "backspace":
      if (cur === 0) return done({ value: s.value, cursor: 0 });
      c.splice(cur - 1, 1);
      return done({ value: c.join(""), cursor: cur - 1 });
    case "delete":
      if (cur >= c.length) return done({ value: s.value, cursor: cur });
      c.splice(cur, 1);
      return done({ value: c.join(""), cursor: cur });
  }

  if (key.ctrl && !key.meta) {
    if (key.name === "u") return done({ value: "", cursor: 0 });
    if (key.name === "a") return done({ value: s.value, cursor: 0 });
    if (key.name === "e") return done({ value: s.value, cursor: c.length });
    return { state: s, handled: false };
  }
  if (key.meta) return { state: s, handled: false };

  // Printable input: one character, or several when a paste arrives as plain key input.
  const seq = key.sequence ?? "";
  if (!seq || !chars(seq).every(isPrintable)) return { state: s, handled: false };
  return done(insertText({ value: s.value, cursor: cur }, seq));
}

/**
 * What to show for a field `width` cells wide: the visible slice and the cursor position in it.
 * `mask` replaces every character (password fields).
 */
export function viewport(s: EditState, width: number, mask?: string): { text: string; cursor: number } {
  const c = chars(s.value).map((ch) => mask ?? ch);
  const cur = Math.max(0, Math.min(s.cursor, c.length));
  const w = Math.max(1, width);
  // Keep the cursor visible; when it's at the end it needs one free cell.
  const start = cur >= w ? cur - w + 1 : 0;
  return { text: c.slice(start, start + w).join(""), cursor: cur - start };
}
