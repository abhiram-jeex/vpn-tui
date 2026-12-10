// Text shared by the CLI and the TUI.
import type { DisplayPhase } from "./client";

export function phaseLabel(phase: DisplayPhase): string {
  switch (phase) {
    case "starting":
      return "Starting";
    case "waiting-network":
      return "Waiting for network";
    case "connecting":
      return "Connecting";
    case "connected":
      return "Connected";
    case "reconnecting":
      return "Reconnecting";
    case "paused":
      return "Paused (other VPN)";
    case "auth-failed":
      return "Login rejected";
    case "cert-changed":
      return "Certificate changed";
    case "not-configured":
      return "Not configured";
    case "error":
      return "Error";
    case "stopped":
      return "Disconnected";
    case "not-setup":
      return "Not set up";
  }
}

export type PhaseTone = "good" | "busy" | "bad" | "idle" | "setup";

/** green connected, yellow in progress, red failed, grey disconnected, cyan not set up. */
export function phaseTone(phase: DisplayPhase): PhaseTone {
  switch (phase) {
    case "connected":
      return "good";
    case "starting":
    case "waiting-network":
    case "connecting":
    case "reconnecting":
      return "busy";
    case "auth-failed":
    case "cert-changed":
    case "error":
      return "bad";
    case "not-configured":
    case "not-setup":
      return "setup";
    case "stopped":
    case "paused":
      return "idle";
  }
}

/** "1h 02m", "3m 05s", "12s". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

/** Time since an ISO timestamp, or "" if it isn't one. */
export function since(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? formatDuration(now - t) : "";
}

/** Time until an ISO timestamp ("now" once it has passed), or "" if it isn't one. */
export function until(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  return t <= now ? "now" : `in ${formatDuration(t - now)}`;
}

export type LogTone = "error" | "warn" | "good" | "info" | "dim";

/** Colour class for a log line. */
export function logTone(line: string): LogTone {
  const l = line.toLowerCase();
  if (/error|fail|rejected|denied|cannot|can't|could not|unable|not found|invalid/.test(l)) return "error";
  if (/warn|reconnecting|waiting|retry|timed out|timeout|exited|stopp/.test(l)) return "warn";
  if (/connected as|configured as|tunnel up|succeeded|started|saved|installed|registered/.test(l)) return "good";
  if (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d {2}openconnect: /.test(line)) return "dim";
  return "info";
}
