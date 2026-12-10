// What screens get from the app: data, layout size, and ways to run tasks and ask questions.
import type { KeyEvent } from "@opentui/core";
import { createContext, useCallback, useContext, useLayoutEffect, useReducer, useRef, type MutableRefObject } from "react";
import type { Api } from "../core/api";
import type { Status } from "../core/client";
import type { ConfirmSpec, FlowUi } from "../core/flow";

export type ScreenId = 1 | 2 | 3 | 4;
export const SCREENS: { id: ScreenId; name: string }[] = [
  { id: 1, name: "Dashboard" },
  { id: 2, name: "Setup" },
  { id: 3, name: "Settings" },
  { id: 4, name: "Logs" },
];

export type NoticeTone = "info" | "good" | "warn" | "danger";

export interface PromptSpec {
  title: string;
  lines: string[];
  label: string;
  initial: string;
}

/** Returns true if the screen used the key. */
export type KeyHandler = (key: KeyEvent) => boolean;
export type PasteHandler = (text: string) => void;

export interface AppCtx {
  api: Api;
  status: Status | null;
  /** Updated every second, for countdowns and uptime. */
  now: number;
  /** Size of the screen body inside the frame. */
  width: number;
  height: number;
  busy: boolean;
  /** Runs a task with a spinner; errors become a notice. Ignored if a task is already running. */
  runTask(label: string, fn: (ui: FlowUi) => Promise<void>): Promise<void>;
  confirm(spec: ConfirmSpec): Promise<boolean>;
  prompt(spec: PromptSpec): Promise<string | null>;
  notify(text: string, tone?: NoticeTone): void;
  setScreen(id: ScreenId): void;
  refreshStatus(): void;
  setHints(hints: string): void;
  quit(): void;
  /** Each screen's handlers, by screen id; the app routes to the active screen's. */
  handlers: MutableRefObject<Partial<Record<ScreenId, { key: KeyHandler; paste?: PasteHandler }>>>;
}

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp outside AppContext");
  return ctx;
}

/**
 * Registers a screen's key (and paste) handler, and its footer hints while it is the active screen.
 * Screens stay mounted when hidden, so what you typed survives switching screens and dialogs.
 */
export function useScreenKeys(id: ScreenId, active: boolean, hints: string, onKey: KeyHandler, onPaste?: PasteHandler): void {
  const ctx = useApp();
  ctx.handlers.current[id] = { key: onKey, paste: onPaste };
  const { setHints } = ctx;
  useLayoutEffect(() => {
    if (active) setHints(hints);
  }, [active, hints, setHints]);
}

/**
 * State that key handlers can read and update synchronously. Several keys can arrive before
 * React re-renders (fast typing, a paste without bracketed paste), so handlers must not rely
 * on the values captured at the last render.
 */
export function useLiveState<T>(initial: T): [MutableRefObject<T>, (next: T | ((prev: T) => T)) => void] {
  const ref = useRef(initial);
  const [, force] = useReducer((x: number) => x + 1, 0);
  const set = useCallback((next: T | ((prev: T) => T)) => {
    ref.current = typeof next === "function" ? (next as (prev: T) => T)(ref.current) : next;
    force();
  }, []);
  return [ref, set];
}

/** A key with no Ctrl/Alt, matched by name (letters are lower-case; Shift is ignored). */
export function isKey(key: KeyEvent, ...names: string[]): boolean {
  return !key.ctrl && !key.meta && names.includes(key.name);
}

/** Ctrl+V or Shift+Insert: paste from the clipboard when the terminal passes the key through. */
export function isPasteKey(key: KeyEvent): boolean {
  return (key.ctrl && !key.meta && key.name === "v") || (key.shift && !key.ctrl && key.name === "insert");
}
