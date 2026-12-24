// The TUI: renderer, layout, key routing, dialogs, status polling.
import { createCliRenderer, decodePasteBytes, type KeyEvent, type PasteEvent } from "@opentui/core";
import { createRoot, useKeyboard, usePaste, useRenderer, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApi, type Api } from "../core/api";
import type { Status } from "../core/client";
import { UserError, type ConfirmSpec, type FlowUi } from "../core/flow";
import { log } from "../core/log";
import { COMPANY } from "../core/paths";
import { Dialog, Footer, Header, type DialogState, type FooterRight } from "./components";
import { AppContext, isPasteKey, useLiveState, type AppCtx, type KeyHandler, type NoticeTone, type PasteHandler, type PromptSpec, type ScreenId } from "./context";
import { Dashboard } from "./screens/dashboard";
import { Logs } from "./screens/logs";
import { Settings } from "./screens/settings";
import { Setup } from "./screens/setup";
import { applyKey, editState, insertText } from "./textedit";
import { theme } from "./theme";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const STATUS_POLL_MS = 3000;

const NOTICE_COLORS: Record<NoticeTone, string> = {
  info: theme.info,
  good: theme.good,
  warn: theme.warn,
  danger: theme.danger,
};

export interface AppProps {
  api: Api;
  onQuit: () => void;
  initialScreen?: ScreenId;
  /** Turn off timers (status polling, clock) for tests. */
  pollMs?: number;
}

export function App({ api, onQuit, initialScreen = 1, pollMs = STATUS_POLL_MS }: AppProps) {
  const { width, height } = useTerminalDimensions();
  const [screenRef, setScreenLive] = useLiveState<ScreenId>(initialScreen);
  const screen = screenRef.current;
  const [status, setStatus] = useState<Status | null>(null);
  const [dialog, setDialogState] = useState<DialogState | null>(null);
  const [busy, setBusyState] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: NoticeTone } | null>(null);
  const [hints, setHints] = useState("");
  const [frame, setFrame] = useState(0);
  const [now, setNow] = useState(Date.now());

  const dialogRef = useRef<DialogState | null>(null);
  const busyRef = useRef(false);
  const handlers = useRef<Partial<Record<ScreenId, { key: KeyHandler; paste?: PasteHandler }>>>({});
  const setScreen = useCallback(
    (id: ScreenId) => {
      setScreenLive(id);
    },
    [setScreenLive],
  );
  const pollingRef = useRef(false);
  const aliveRef = useRef(true);

  const setDialog = useCallback((d: DialogState | null) => {
    dialogRef.current = d;
    setDialogState(d);
  }, []);

  // ---- status polling -------------------------------------------------------------------
  const refreshStatus = useCallback(() => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    api
      .getStatus()
      .then((s) => {
        if (aliveRef.current) setStatus(s);
      })
      .catch(() => {})
      .finally(() => {
        pollingRef.current = false;
      });
  }, [api]);

  useEffect(() => {
    aliveRef.current = true;
    refreshStatus();
    if (pollMs <= 0) return;
    const t = setInterval(refreshStatus, pollMs);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      aliveRef.current = false;
      clearInterval(t);
      clearInterval(clock);
    };
  }, [refreshStatus, pollMs]);

  // Spinner while a task runs.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setFrame((f) => (f + 1) % SPINNER.length), 100);
    return () => clearInterval(t);
  }, [busy]);

  // ---- dialogs, tasks, notices ----------------------------------------------------------
  const confirm = useCallback(
    (spec: ConfirmSpec) =>
      new Promise<boolean>((resolve) => {
        setDialog({ kind: "confirm", spec, selected: spec.defaultYes === false ? 1 : 0, resolve });
      }),
    [setDialog],
  );

  const prompt = useCallback(
    (spec: PromptSpec) =>
      new Promise<string | null>((resolve) => {
        setDialog({ kind: "prompt", spec, field: editState(spec.initial), resolve });
      }),
    [setDialog],
  );

  const notify = useCallback((text: string, tone: NoticeTone = "info") => setNotice({ text, tone }), []);

  const runTask = useCallback(
    async (label: string, fn: (ui: FlowUi) => Promise<void>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusyState(label);
      setNotice(null);
      const ui: FlowUi = {
        progress: (text) => {
          if (aliveRef.current) setBusyState(text);
        },
        confirm,
      };
      try {
        await fn(ui);
      } catch (e) {
        const msg = e instanceof UserError ? e.message : `Error: ${(e as Error).message}`;
        if (!(e instanceof UserError)) log(msg);
        if (aliveRef.current) setNotice({ text: msg, tone: "danger" });
      } finally {
        busyRef.current = false;
        if (aliveRef.current) {
          setBusyState(null);
          refreshStatus();
        }
      }
    },
    [confirm, refreshStatus],
  );

  const quit = useCallback(() => {
    aliveRef.current = false;
    const d = dialogRef.current;
    if (d) {
      if (d.kind === "confirm") d.resolve(false);
      else d.resolve(null);
    }
    onQuit();
  }, [onQuit]);

  // ---- keys -----------------------------------------------------------------------------
  const closeDialog = (d: DialogState, value: boolean | string | null) => {
    setDialog(null);
    if (d.kind === "confirm") d.resolve(value as boolean);
    else d.resolve(value as string | null);
  };

  const dialogKey = (d: DialogState, key: KeyEvent) => {
    if (d.kind === "confirm") {
      const hasNo = d.spec.no !== null;
      if (!hasNo) {
        if (key.name === "return" || key.name === "escape" || key.name === "space" || key.name === "y") closeDialog(d, true);
        return;
      }
      if (key.name === "y" && !key.ctrl) return closeDialog(d, true);
      if (key.name === "n" && !key.ctrl) return closeDialog(d, false);
      if (key.name === "escape") return closeDialog(d, false);
      if (key.name === "return" || key.name === "space") return closeDialog(d, d.selected === 0);
      if (key.name === "left" || key.name === "right" || key.name === "tab") {
        setDialog({ ...d, selected: d.selected === 0 ? 1 : 0 });
      }
      return;
    }
    if (key.name === "return") return closeDialog(d, d.field.value);
    if (isPasteKey(key)) {
      api
        .readClipboard()
        .then((text) => {
          const cur = dialogRef.current;
          if (cur && cur.kind === "prompt" && cur.resolve === d.resolve) setDialog({ ...cur, field: insertText(cur.field, text) });
        })
        .catch(() => {});
      return;
    }
    if (key.name === "escape") return closeDialog(d, null);
    const r = applyKey(d.field, key);
    if (r.handled) setDialog({ ...d, field: r.state });
  };

  // ---- Ctrl+C: copy the mouse selection; with nothing selected, press twice to quit ---------
  const renderer = useRenderer();
  const lastCtrlC = useRef(0);
  const onCtrlC = () => {
    const selected = renderer.getSelection()?.getSelectedText() ?? "";
    if (selected.trim()) {
      renderer.clearSelection();
      api
        .writeClipboard(selected)
        .then(() => notify(`Copied ${Array.from(selected).length} characters.`, "good"))
        .catch(() => {
          // No PowerShell clipboard (rare): ask the terminal to copy it instead.
          const ok = renderer.copyToClipboardOSC52(selected);
          notify(ok ? "Copied (through the terminal)." : "Couldn't copy to the clipboard.", ok ? "good" : "danger");
        });
      return;
    }
    const now = Date.now();
    if (now - lastCtrlC.current < 2000) {
      quit();
      return;
    }
    lastCtrlC.current = now;
    notify("Press Ctrl+C again to quit (or drag with the mouse to select text to copy).", "info");
  };

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      onCtrlC();
      return;
    }
    const d = dialogRef.current;
    if (d) {
      dialogKey(d, key);
      return;
    }
    if (busyRef.current) return;
    if (handlers.current[screenRef.current]?.key(key)) return;
    if (!key.ctrl && !key.meta) {
      if (key.name === "1" || key.name === "2" || key.name === "3" || key.name === "4") {
        setScreen(Number(key.name) as ScreenId);
        setNotice(null);
        return;
      }
      if (key.name === "q" && !key.shift) quit();
    }
  });

  usePaste((event: PasteEvent) => {
    const text = decodePasteBytes(event.bytes);
    const d = dialogRef.current;
    if (d) {
      if (d.kind === "prompt") setDialog({ ...d, field: insertText(d.field, text) });
      return;
    }
    if (busyRef.current) return;
    handlers.current[screenRef.current]?.paste?.(text);
  });

  // ---- layout ---------------------------------------------------------------------------
  const innerWidth = Math.max(10, width - 4); // border + padding
  const bodyHeight = Math.max(3, height - 1 - 2 - 2); // footer, border, header + rule

  const ctx: AppCtx = useMemo(
    () => ({
      api,
      status,
      now,
      width: innerWidth,
      height: bodyHeight,
      busy: busy !== null,
      runTask,
      confirm,
      prompt,
      notify,
      setScreen,
      refreshStatus,
      setHints,
      quit,
      handlers,
    }),
    [api, status, now, innerWidth, bodyHeight, busy, runTask, confirm, prompt, notify, setScreen, refreshStatus, quit],
  );

  const right: FooterRight = busy
    ? { kind: "busy", text: busy, frame: SPINNER[frame] ?? "" }
    : notice
      ? { kind: "notice", text: notice.text, color: NOTICE_COLORS[notice.tone] }
      : null;

  const footerHints = dialog ? "" : `${hints}${hints ? "   " : ""}1-4 screens  q quit`;

  return (
    <AppContext.Provider value={ctx}>
      <box flexDirection="column" width={width} height={height}>
        <box
          border
          borderStyle="rounded"
          borderColor={theme.border}
          title=" VPN-TUI "
          titleAlignment="left"
          bottomTitle={` ${COMPANY} `}
          bottomTitleAlignment="right"
          flexDirection="column"
          paddingX={1}
          flexGrow={1}
        >
          <Header screen={screen} phase={status?.phase ?? null} width={innerWidth} />
          <box height={1}>
            <text fg={theme.faint} wrapMode="none">
              {"─".repeat(innerWidth)}
            </text>
          </box>
          <box flexDirection="column" flexGrow={1} overflow="hidden">
            {dialog ? <Dialog dialog={dialog} width={innerWidth} /> : null}
            <box flexDirection="column" flexGrow={1} visible={!dialog && screen === 1}>
              <Dashboard active={!dialog && screen === 1} />
            </box>
            <box flexDirection="column" flexGrow={1} visible={!dialog && screen === 2}>
              <Setup active={!dialog && screen === 2} />
            </box>
            <box flexDirection="column" flexGrow={1} visible={!dialog && screen === 3}>
              <Settings active={!dialog && screen === 3} />
            </box>
            <box flexDirection="column" flexGrow={1} visible={!dialog && screen === 4}>
              <Logs active={!dialog && screen === 4} />
            </box>
          </box>
        </box>
        <box paddingX={1} height={1}>
          <Footer hints={footerHints} right={right} width={Math.max(10, width - 2)} />
        </box>
      </box>
    </AppContext.Provider>
  );
}

/** Opens the TUI and resolves when the user quits (the terminal is restored by then). */
export async function startTui(opts: { api?: Api } = {}): Promise<void> {
  const api = opts.api ?? (await createApi());
  const renderer = await createCliRenderer({ exitOnCtrlC: false, targetFps: 30 });
  await new Promise<void>((resolve) => {
    let done = false;
    const onQuit = () => {
      if (done) return;
      done = true;
      renderer.destroy();
      resolve();
    };
    createRoot(renderer).render(<App api={api} onQuit={onQuit} />);
  });
  await renderer.closed;
}
