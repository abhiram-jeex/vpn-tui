// Process helpers: run a program, run PowerShell, read output line by line, check and kill PIDs.
import { POWERSHELL_EXE, sys32 } from "./paths";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOptions {
  /** Text written to stdin, which is then closed. Without it stdin is empty. */
  stdin?: string;
  /** Kill the process after this many milliseconds. */
  timeoutMs?: number;
  cwd?: string;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Runs a program with arguments (no shell) and collects its output. Never throws for a non-zero exit. */
export async function run(cmd: string[], opts: RunOptions = {}): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {
    stdin: opts.stdin !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    cwd: opts.cwd,
    windowsHide: true,
  });
  if (opts.stdin !== undefined && proc.stdin) {
    proc.stdin.write(opts.stdin);
    await proc.stdin.end();
  }
  let timedOut = false;
  const timer =
    opts.timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          proc.kill();
        }, opts.timeoutMs)
      : undefined;
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (timer) clearTimeout(timer);
  return { code, stdout, stderr, timedOut };
}

/**
 * Quotes a value as a PowerShell single-quoted string literal. PowerShell also treats the
 * typographic single quotes as quote characters, so those are doubled too.
 */
export function psq(value: string): string {
  return "'" + value.replace(/['‘’‚‛]/g, "$&$&") + "'";
}

const PS_PREAMBLE =
  "$ErrorActionPreference = 'Stop'\n" +
  "$ProgressPreference = 'SilentlyContinue'\n" +
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n";

/**
 * The command line that runs a script: the script goes as plain text after -Command (one
 * argument; the process is started without a shell, so it's passed exactly). No -EncodedCommand:
 * base64-encoded commands are a classic malware pattern that antivirus programs flag. Secrets
 * never go here; they go through stdin.
 */
export function psCommand(script: string): string[] {
  return [POWERSHELL_EXE, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS_PREAMBLE + script];
}


export class PsError extends Error {
  constructor(
    message: string,
    readonly result: RunResult,
  ) {
    super(message);
  }
}

/**
 * With redirected output, powershell.exe writes errors as CLIXML ("#< CLIXML" then
 * <S S="Error">…</S> elements with _x000D__x000A_ escapes). Returns the plain text.
 */
export function decodeClixml(text: string): string {
  if (!text.includes("#< CLIXML")) return text;
  const parts: string[] = [];
  for (const m of text.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)) parts.push(m[1]!);
  return parts
    .join("")
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Turns PowerShell's verbose error output into one readable line. */
export function cleanPsError(stderr: string): string {
  const lines = decodeClixml(stderr)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(At line:|\+|CategoryInfo|FullyQualifiedErrorId|#< CLIXML|<Objs)/.test(l));
  return lines[0] ?? "";
}

/**
 * Runs a PowerShell script (as plain text after -Command; no shell is involved, so nothing goes
 * through shell quoting).
 * Inside the script, read the stdin text with [Console]::In.ReadToEnd(). Throws PsError on failure.
 */
export async function powershell(script: string, opts: RunOptions = {}): Promise<string> {
  const res = await run(psCommand(script), { timeoutMs: 120_000, ...opts });
  if (res.timedOut) throw new PsError("PowerShell timed out", res);
  if (res.code !== 0) {
    throw new PsError(cleanPsError(res.stderr) || cleanPsError(res.stdout) || `PowerShell exited with code ${res.code}`, res);
  }
  return res.stdout;
}

/** Runs a PowerShell script whose output is JSON (use ConvertTo-Json -Compress) and parses it. */
export async function powershellJson<T>(script: string, opts: RunOptions = {}): Promise<T> {
  const out = (await powershell(script, opts)).trim();
  if (!out) throw new Error("PowerShell returned no output");
  return JSON.parse(out) as T;
}

/** Splits a byte stream into lines (\n, \r\n or a lone \r) and calls onLine for each one. */
export async function readLines(stream: ReadableStream<Uint8Array> | null | undefined, onLine: (line: string) => void): Promise<void> {
  if (!stream) return;
  const decoder = new TextDecoder();
  const splitter = new LineSplitter(onLine);
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      splitter.push(decoder.decode(value, { stream: true }));
    }
    splitter.push(decoder.decode());
    splitter.end();
  } finally {
    reader.releaseLock();
  }
}

/** Incremental line splitter. A \r at the end of a chunk is held back in case \n follows. */
export class LineSplitter {
  private buf = "";
  constructor(private readonly onLine: (line: string) => void) {}

  push(text: string): void {
    this.buf += text;
    let held = "";
    if (this.buf.endsWith("\r")) {
      held = "\r";
      this.buf = this.buf.slice(0, -1);
    }
    const parts = this.buf.split(/\r\n|\n|\r/);
    const last = parts.pop() ?? "";
    this.buf = last + held;
    for (const p of parts) this.onLine(p);
  }

  end(): void {
    const parts = this.buf.split(/\r\n|\n|\r/);
    this.buf = "";
    const last = parts.pop() ?? "";
    for (const p of parts) this.onLine(p);
    if (last) this.onLine(last);
  }
}

/** Image name (e.g. "vpn-tui.exe") of a running process, or null if no process has that PID. */
export async function processName(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const res = await run([sys32("tasklist.exe"), "/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], { timeoutMs: 15_000 });
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (m && Number(m[2]) === pid) return m[1]!;
  }
  return null;
}

/** Kills a process and its children. Returns true if taskkill succeeded. */
export async function killTree(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const res = await run([sys32("taskkill.exe"), "/PID", String(pid), "/T", "/F"], { timeoutMs: 15_000 });
  return res.code === 0;
}
