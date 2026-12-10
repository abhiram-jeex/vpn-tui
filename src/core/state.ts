// state.json: what the runner is doing right now. Written by the runner, read by the TUI and CLI.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { STATE_FILE } from "./paths";

export const PHASES = [
  "starting",
  "waiting-network",
  "connecting",
  "connected",
  "reconnecting",
  "paused",
  "auth-failed",
  "cert-changed",
  "not-configured",
  "error",
  "stopped",
] as const;
export type Phase = (typeof PHASES)[number];

export interface RunnerState {
  phase: Phase;
  message: string;
  /** ISO time the current phase began. */
  since: string;
  gateway: string;
  user: string;
  /** Tunnel IP; only while connected. */
  ip: string;
  /** openconnect's PID; only while connecting or connected. */
  ocPid: number;
  /** ISO time of the next attempt; only while reconnecting. */
  nextRetryAt: string;
  /** Rejected logins in a row. */
  authFailures: number;
  /** ISO time this state was written. */
  updatedAt: string;
  /** ISO time the service last said it's alive (every few seconds while it runs). */
  heartbeatAt: string;
  /** PID of the runner that wrote it. */
  runnerPid: number;
  /** The networks this PC is on (Wi-Fi names, or Ethernet network names), as the service saw them. */
  networks: string[];
  /** One of them is a trusted network. */
  networkTrusted: boolean;
}

export type StateUpdate = Partial<Omit<RunnerState, "since" | "updatedAt" | "heartbeatAt">> & { phase: Phase };

/** Phases the runner stops in by itself; they explain why it isn't running. */
export const FINAL_PHASES: readonly Phase[] = ["auth-failed", "cert-changed", "not-configured", "error", "stopped"];

export function emptyState(): RunnerState {
  return {
    phase: "stopped",
    message: "",
    since: "",
    gateway: "",
    user: "",
    ip: "",
    ocPid: 0,
    nextRetryAt: "",
    authFailures: 0,
    updatedAt: "",
    heartbeatAt: "",
    runnerPid: 0,
    networks: [],
    networkTrusted: false,
  };
}

/**
 * Computes the next state. `since` changes only when the phase changes. Fields that only make
 * sense in some phases are cleared otherwise (ip, ocPid, nextRetryAt). gateway, user and
 * authFailures carry over unless given. message is replaced (empty if not given).
 */
export function nextState(prev: RunnerState | null, update: StateUpdate, now: Date = new Date(), pid = process.pid): RunnerState {
  const p = prev ?? emptyState();
  const phase = update.phase;
  const nowIso = now.toISOString();
  const samePhase = prev !== null && p.phase === phase && Boolean(p.since);
  const s: RunnerState = {
    phase,
    message: update.message ?? "",
    since: samePhase ? p.since : nowIso,
    gateway: update.gateway ?? p.gateway,
    user: update.user ?? p.user,
    ip: phase === "connected" ? (update.ip ?? p.ip) : "",
    ocPid: phase === "connecting" || phase === "connected" ? (update.ocPid ?? p.ocPid) : 0,
    nextRetryAt: phase === "reconnecting" ? (update.nextRetryAt ?? p.nextRetryAt) : "",
    authFailures: update.authFailures ?? p.authFailures,
    updatedAt: nowIso,
    heartbeatAt: nowIso,
    runnerPid: update.runnerPid ?? pid,
    networks: update.networks ?? p.networks,
    networkTrusted: update.networkTrusted ?? p.networkTrusted,
  };
  return s;
}

/** Parses state.json text; returns null for anything that isn't a valid state. */
export function parseState(text: string): RunnerState | null {
  try {
    const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const raw = JSON.parse(clean) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || !PHASES.includes(raw.phase as Phase)) return null;
    const e = emptyState();
    const str = (k: keyof RunnerState) => (typeof raw[k] === "string" ? (raw[k] as string) : (e[k] as string));
    const num = (k: keyof RunnerState) => (typeof raw[k] === "number" && Number.isFinite(raw[k]) ? (raw[k] as number) : (e[k] as number));
    return {
      phase: raw.phase as Phase,
      message: str("message"),
      since: str("since"),
      gateway: str("gateway"),
      user: str("user"),
      ip: str("ip"),
      ocPid: num("ocPid"),
      nextRetryAt: str("nextRetryAt"),
      authFailures: num("authFailures"),
      updatedAt: str("updatedAt"),
      heartbeatAt: str("heartbeatAt"),
      runnerPid: num("runnerPid"),
      networks: Array.isArray(raw.networks) ? raw.networks.filter((n): n is string => typeof n === "string") : [],
      networkTrusted: raw.networkTrusted === true,
    };
  } catch {
    return null;
  }
}

export function readState(file = STATE_FILE): RunnerState | null {
  try {
    if (!existsSync(file)) return null;
    return parseState(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function save(file: string, s: RunnerState): void {
  try {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2), "utf8");
    renameSync(tmp, file);
  } catch {
    // ignore
  }
}

/** Updates only the network fields (the phase and its details stay as they are). */
export function setNetworkState(networks: string[], trusted: boolean, file = STATE_FILE): void {
  const prev = readState(file);
  if (prev) save(file, { ...prev, networks, networkTrusted: trusted });
}

/** Updates only heartbeatAt: the service is alive. */
export function touchState(file = STATE_FILE, now = new Date()): void {
  const prev = readState(file);
  if (prev) save(file, { ...prev, heartbeatAt: now.toISOString() });
}

/** Seconds since the service's last heartbeat; Infinity if there is none. */
export function heartbeatAge(s: RunnerState | null, now = Date.now()): number {
  const t = Date.parse(s?.heartbeatAt || s?.updatedAt || "");
  return Number.isFinite(t) ? Math.max(0, (now - t) / 1000) : Infinity;
}

/**
 * Writes the next state and returns it. With `reset`, the previous file is ignored (a new runner).
 * Errors are swallowed: the runner must keep working even if the state can't be written.
 */
export function writeState(update: StateUpdate, opts: { file?: string; reset?: boolean; now?: Date } = {}): RunnerState {
  const file = opts.file ?? STATE_FILE;
  const prev = opts.reset ? null : readState(file);
  const s = nextState(prev, update, opts.now);
  save(file, s);
  return s;
}
