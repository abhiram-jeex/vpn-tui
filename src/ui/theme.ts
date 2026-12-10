// Colours. Hex values work in any true-colour terminal (Windows Terminal, recent conhost).
import type { PhaseTone, LogTone } from "../core/format";
import type { Tone } from "../core/flow";

export const theme = {
  text: "#E5E9F0",
  dim: "#7B8494",
  faint: "#4C566A",
  border: "#4C566A",
  accent: "#88C0D0",
  tabActiveBg: "#88C0D0",
  tabActiveFg: "#1B1F27",
  selectBg: "#3B4252",
  cursorBg: "#E5E9F0",
  cursorFg: "#1B1F27",
  good: "#A3BE8C",
  busy: "#EBCB8B",
  bad: "#BF616A",
  setup: "#88C0D0",
  idle: "#8A8F98",
  info: "#81A1C1",
  warn: "#EBCB8B",
  danger: "#BF616A",
} as const;

export function phaseColor(t: PhaseTone): string {
  return { good: theme.good, busy: theme.busy, bad: theme.bad, idle: theme.idle, setup: theme.setup }[t];
}

export function toneColor(t: Tone): string {
  return { info: theme.info, warn: theme.warn, danger: theme.danger }[t];
}

export function logColor(t: LogTone): string {
  return { error: theme.bad, warn: theme.warn, good: theme.good, info: theme.text, dim: theme.dim }[t];
}
