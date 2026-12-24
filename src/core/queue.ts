// Requests from the app (running as the user, no admin rights) to the service (SYSTEM).
//
// The client writes  requests\<id>.req.json  and waits for  requests\<id>.res.json.
// Only SYSTEM, Administrators and the installing user can write in requests\, so being able
// to write a request is the authorisation.
//
// The service runs as SYSTEM in a folder the user can write to, so it is careful:
//  - it only reads files named <uuid>.req.json, smaller than 64 KB, and deletes them after;
//  - it never echoes request contents back;
//  - it creates responses with an exclusive create ("wx"), so a file or link the user placed
//    at that name is never followed or overwritten.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UserError } from "./flow";
import { REQUEST_DIR } from "./paths";
import { sleep } from "./proc";

export const MAX_REQUEST_BYTES = 64 * 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQ_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.req\.json$/;

export type RequestType = "ping" | "connect" | "disconnect" | "save-settings" | "test-login" | "set-openconnect" | "set-cert" | "set-trusted-networks" | "set-other-vpn";

export interface ServiceRequest {
  id: string;
  type: RequestType;
  [field: string]: unknown;
}

export interface ServiceResponse {
  ok: boolean;
  /** Shown to the user when ok is false. */
  error?: string;
  [field: string]: unknown;
}

export const SERVICE_DOWN =
  "The VPN service isn't answering. If you just installed or restarted, wait a minute; otherwise run setup again (Setup, 2 → a).";

function safeUnlink(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
}

// ---------------------------------------------------------------------------------------------
// Client side
// ---------------------------------------------------------------------------------------------

/**
 * Sends a request and waits for the answer. Throws UserError with the service's message when it
 * refuses, or SERVICE_DOWN when nothing answers in time.
 */
export async function sendRequest(
  type: RequestType,
  fields: Record<string, unknown> = {},
  opts: { timeoutMs?: number; dir?: string; pollMs?: number } = {},
): Promise<ServiceResponse> {
  const dir = opts.dir ?? REQUEST_DIR;
  if (!existsSync(dir)) throw new UserError("The VPN isn't set up yet. Open Setup (2) and press a.");
  const id = randomUUID();
  const reqFile = join(dir, `${id}.req.json`);
  const resFile = join(dir, `${id}.res.json`);
  const body = JSON.stringify({ ...fields, id, type });
  if (body.length > MAX_REQUEST_BYTES) throw new UserError("That request is too large.");
  try {
    writeFileSync(reqFile, body, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") {
      throw new UserError("This Windows account isn't allowed to control the VPN. Run setup from the account that should use it.");
    }
    throw e;
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  const poll = opts.pollMs ?? 150;
  while (Date.now() < deadline) {
    await sleep(poll);
    if (!existsSync(resFile)) continue;
    let text: string;
    try {
      text = readFileSync(resFile, "utf8");
    } catch {
      continue; // still being written
    }
    let res: ServiceResponse;
    try {
      res = JSON.parse(text) as ServiceResponse;
    } catch {
      continue; // partially written; read again
    }
    safeUnlink(resFile);
    if (!res.ok) throw new UserError(res.error || "The VPN service refused the request.");
    return res;
  }
  // Nobody picked it up: withdraw the request so it doesn't run later by surprise.
  safeUnlink(reqFile);
  throw new UserError(SERVICE_DOWN);
}

// ---------------------------------------------------------------------------------------------
// Service side
// ---------------------------------------------------------------------------------------------

/**
 * Takes the waiting requests, oldest first: reads, validates and deletes each file.
 * Invalid files are deleted and skipped. Stale responses nobody collected are cleaned up.
 */
export function takeRequests(dir = REQUEST_DIR, now = Date.now()): ServiceRequest[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found: { req: ServiceRequest; at: number }[] = [];
  for (const name of names) {
    const file = join(dir, name);
    const m = REQ_FILE.exec(name);
    if (!m) {
      // Responses nobody read within 10 minutes, and anything else that doesn't belong here.
      try {
        const st = lstatSync(file);
        const stale = now - st.mtimeMs > 10 * 60_000;
        if (!st.isFile() || !name.endsWith(".res.json") || stale) safeUnlink(file);
      } catch {
        // ignore
      }
      continue;
    }
    try {
      const st = lstatSync(file);
      if (!st.isFile() || st.size > MAX_REQUEST_BYTES) {
        safeUnlink(file);
        continue;
      }
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      safeUnlink(file);
      if (!raw || typeof raw !== "object" || raw.id !== m[1] || typeof raw.type !== "string") continue;
      found.push({ req: raw as ServiceRequest, at: st.mtimeMs });
    } catch {
      safeUnlink(file);
    }
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.req);
}

/** Writes the answer to a request; never follows or replaces a file already at that name. */
export function writeResponse(id: string, res: ServiceResponse, dir = REQUEST_DIR): void {
  if (!ID.test(id)) return;
  try {
    writeFileSync(join(dir, `${id}.res.json`), JSON.stringify(res), { encoding: "utf8", flag: "wx" });
  } catch {
    // Something is already there (not ours to touch) or the folder is gone: drop the answer.
  }
}
