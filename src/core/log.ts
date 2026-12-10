// Log file with size-based rotation (same format and rotation as the PowerShell version).
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { LOG_FILE } from "./paths";

export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_KEEP = 3;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** "2026-12-09 14:03:07", local time. */
export function timestamp(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Defence in depth: hide session-cookie values even if one reaches the logger. */
export function redact(msg: string): string {
  return msg.replace(/(\b[A-Z_]*COOKIE[A-Z_]*\s*[=:]\s*)\S+/gi, "$1***");
}

/** Renames log → log.1 → log.2 … keeping `keep` old files. */
export function rotate(file: string, keep = LOG_KEEP): void {
  for (let i = keep - 1; i >= 1; i--) {
    const src = `${file}.${i}`;
    const dst = `${file}.${i + 1}`;
    if (existsSync(src)) {
      if (existsSync(dst)) unlinkSync(dst);
      renameSync(src, dst);
    }
  }
  const first = `${file}.1`;
  if (existsSync(first)) unlinkSync(first);
  if (existsSync(file)) renameSync(file, first);
}

export interface LoggerOptions {
  file?: string;
  maxBytes?: number;
  keep?: number;
  /** Also print each line to the console. */
  echo?: boolean;
  /**
   * Only write if this folder exists. The log folder is created inside it when needed, so the
   * logger never creates the locked-down data folder itself (setup does that and sets its ACL).
   */
  requireDir?: string;
}

export class Logger {
  file: string;
  maxBytes: number;
  keep: number;
  echo: boolean;
  requireDir?: string;

  constructor(opts: LoggerOptions = {}) {
    this.file = opts.file ?? LOG_FILE;
    this.maxBytes = opts.maxBytes ?? LOG_MAX_BYTES;
    this.keep = opts.keep ?? LOG_KEEP;
    this.echo = opts.echo ?? false;
    this.requireDir = opts.requireDir ?? dirname(dirname(this.file));
  }

  write(msg: string): void {
    const line = `${timestamp()}  ${redact(msg)}`;
    if (this.echo) console.log(line);
    try {
      if (this.requireDir && !existsSync(this.requireDir)) return;
      const dir = dirname(this.file);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      if (existsSync(this.file) && statSync(this.file).size > this.maxBytes) rotate(this.file, this.keep);
      appendFileSync(this.file, line + "\r\n", "utf8");
    } catch {
      // Logging must never break the caller.
    }
  }
}

/** The shared logger for the app. */
export const logger = new Logger();

export function log(msg: string): void {
  logger.write(msg);
}

/** Reads up to `maxBytes` from the end of a file, starting at a line boundary. */
function readEnd(file: string, maxBytes: number): string[] {
  if (!existsSync(file)) return [];
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    let read = 0;
    while (read < len) {
      const n = readSync(fd, buf, read, len - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    let text = buf.subarray(0, read).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines;
  } finally {
    closeSync(fd);
  }
}

/** The last `count` lines of the log, reaching into the newest rotated file if needed. */
export function tailLog(count: number, file = LOG_FILE): string[] {
  if (count <= 0) return [];
  const budget = Math.max(64 * 1024, count * 400);
  let lines = readEnd(file, budget);
  if (lines.length < count) {
    const older = readEnd(`${file}.1`, budget);
    lines = older.concat(lines);
  }
  return lines.slice(-count);
}
