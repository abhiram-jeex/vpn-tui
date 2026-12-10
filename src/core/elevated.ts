// Admin tasks (setup, installing OpenConnect, uninstall) from a window without admin rights.
//
// One UAC prompt starts a hidden, elevated copy of vpn-tui.exe (the helper) that does the work. Its
// progress and questions appear in the window you're in, so no second window opens:
//
//   <temp>\vpn-tui-<uuid>\events.jsonl    the helper writes: progress, questions, the result
//   <temp>\vpn-tui-<uuid>\answers\<n>.json  this window writes: the answer to question n
//
// The folder is in the user's temp directory, so the helper (running elevated) is careful:
// it creates events.jsonl itself with an exclusive create and writes only through that handle,
// and from answers\ it only reads small regular files holding yes or no.
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfirmSpec, FlowUi } from "./flow";
import { UserError } from "./flow";
import { selfCommand } from "./paths";
import { powershell, processName, psq, sleep } from "./proc";
import { quoteArg } from "./elevate";

export type AdminJob = { task: "setup"; installDir?: string } | { task: "install-openconnect" } | { task: "uninstall"; keepSettings: boolean };

type HelperEvent =
  | { type: "progress"; text: string }
  | { type: "confirm"; id: number; spec: ConfirmSpec }
  | { type: "done"; result: unknown }
  | { type: "error"; message: string; userError: boolean };

/** The helper's command line (without the exe). */
export function helperArgs(job: AdminJob, ownerSid: string, sessionDir: string, parentPid: number): string[] {
  const base =
    job.task === "uninstall"
      ? ["uninstall", job.keepSettings ? "--keep-settings" : "--delete-settings"]
      : job.task === "install-openconnect"
        ? ["setup", "--openconnect"]
        : ["setup", ...(job.installDir ? ["--dir", job.installDir] : [])];
  return [...base, "--owner", ownerSid, "--session", sessionDir, "--parent", String(parentPid)];
}

/** Starts this program elevated (UAC prompt) with a hidden window. Returns its PID. */
export async function startElevatedHidden(args: string[]): Promise<number> {
  const [exe, ...pre] = selfCommand();
  const argLine = [...pre, ...args].map(quoteArg).join(" ");
  let out: string;
  try {
    out = await powershell(
      `$p = Start-Process -FilePath ${psq(exe!)} -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList ${psq(argLine)}\n$p.Id`,
      { timeoutMs: 300_000 },
    );
  } catch (e) {
    const msg = (e as Error).message;
    if (/cancel/i.test(msg)) throw new UserError("Cancelled at the UAC prompt; nothing was changed.");
    throw new Error(`Could not get administrator rights: ${msg}`);
  }
  const pid = Number(out.trim().split(/\r?\n/).pop());
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("The elevated helper didn't start.");
  return pid;
}

// ---------------------------------------------------------------------------------------------
// This window: start the helper and relay its progress and questions to `ui`
// ---------------------------------------------------------------------------------------------

export interface RelayOptions {
  /** Replaces starting the real elevated helper (tests). Gets the session folder. */
  start?: (sessionDir: string) => Promise<number>;
  /** Replaces the "is the helper still running" check (tests). */
  alive?: (pid: number) => Promise<boolean>;
  pollMs?: number;
}

/** Runs `job` elevated and returns its result. Throws what the helper threw. */
export async function runElevated<T>(job: AdminJob, ownerSid: string, ui: FlowUi, opts: RelayOptions = {}): Promise<T> {
  const session = join(tmpdir(), `vpn-tui-${randomUUID()}`);
  mkdirSync(join(session, "answers"), { recursive: true });
  const eventsFile = join(session, "events.jsonl");
  const alive = opts.alive ?? (async (pid: number) => (await processName(pid)) !== null);
  const poll = opts.pollMs ?? 150;
  try {
    ui.progress("Waiting for the UAC prompt…");
    const pid = opts.start ? await opts.start(session) : await startElevatedHidden(helperArgs(job, ownerSid, session, process.pid));
    ui.progress("Working with administrator rights…");
    let offset = 0;
    let partial = "";
    let lastAliveCheck = Date.now();
    for (;;) {
      await sleep(poll);
      if (existsSync(eventsFile)) {
        const text = readFileSync(eventsFile, "utf8");
        const fresh = partial + text.slice(offset);
        offset = text.length;
        const lines = fresh.split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as HelperEvent;
          if (ev.type === "progress") ui.progress(ev.text);
          else if (ev.type === "confirm") {
            const yes = await ui.confirm(ev.spec);
            writeFileSync(join(session, "answers", `${ev.id}.json`), JSON.stringify({ yes }), { flag: "wx" });
          } else if (ev.type === "done") return ev.result as T;
          else if (ev.type === "error") throw ev.userError ? new UserError(ev.message) : new Error(ev.message);
        }
      }
      if (Date.now() - lastAliveCheck > 2000) {
        lastAliveCheck = Date.now();
        if (!(await alive(pid))) {
          // One last read: it may have finished just now.
          if (existsSync(eventsFile) && readFileSync(eventsFile, "utf8").length > offset) continue;
          throw new Error("The elevated helper stopped unexpectedly. See the log (4) for details.");
        }
      }
    }
  } finally {
    try {
      rmSync(session, { recursive: true, force: true });
    } catch {
      // the helper may still hold the file for a moment; it's only a temp folder
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The helper: a FlowUi that reports to the window that started it
// ---------------------------------------------------------------------------------------------

export interface HelperChannel {
  ui: FlowUi;
  done(result: unknown): void;
  fail(e: unknown): void;
  close(): void;
}

const MAX_WAIT_MS = 30 * 60_000;

/**
 * Opens the session's events file (exclusive create: never follows anything placed there) and
 * returns a FlowUi whose questions are answered by the starting window. If that window goes away
 * (its PID ends), questions are answered "no" so nothing irreversible happens unattended.
 */
export function openHelperChannel(sessionDir: string, parentPid: number, opts: { alive?: (pid: number) => Promise<boolean>; pollMs?: number } = {}): HelperChannel {
  const st = lstatSync(sessionDir);
  if (!st.isDirectory()) throw new Error("Invalid session folder.");
  const fd = openSync(join(sessionDir, "events.jsonl"), "wx");
  const alive = opts.alive ?? (async (pid: number) => (await processName(pid)) !== null);
  const poll = opts.pollMs ?? 200;
  const emit = (ev: HelperEvent) => writeSync(fd, JSON.stringify(ev) + "\n");
  let nextId = 1;

  const readAnswer = (id: number): boolean | null => {
    const file = join(sessionDir, "answers", `${id}.json`);
    try {
      const a = lstatSync(file);
      if (!a.isFile() || a.size > 1024) return false;
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { yes?: unknown };
      return parsed.yes === true;
    } catch {
      return null; // not there yet (or half written)
    }
  };

  const ui: FlowUi = {
    progress: (text) => emit({ type: "progress", text }),
    confirm: async (spec) => {
      const id = nextId++;
      emit({ type: "confirm", id, spec });
      const deadline = Date.now() + MAX_WAIT_MS;
      let lastAliveCheck = Date.now();
      while (Date.now() < deadline) {
        await sleep(poll);
        const a = readAnswer(id);
        if (a !== null) return a;
        if (Date.now() - lastAliveCheck > 2000) {
          lastAliveCheck = Date.now();
          if (!(await alive(parentPid))) return false;
        }
      }
      return false;
    },
  };
  return {
    ui,
    done: (result) => emit({ type: "done", result }),
    fail: (e) => emit({ type: "error", message: (e as Error)?.message ?? String(e), userError: e instanceof UserError }),
    close: () => {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    },
  };
}
