// Screen 4: the log, re-read every second, with follow mode and scrolling.
import { useEffect, useState } from "react";
import { logTone } from "../../core/format";
import { LOG_FILE } from "../../core/paths";
import { fit } from "../components";
import { isKey, useApp, useLiveState, useScreenKeys } from "../context";
import { logColor, theme } from "../theme";

const MAX_LINES = 2000;

/** First visible line for a view of `view` rows over `total` lines. */
export function clampTop(top: number, total: number, view: number): number {
  return Math.max(0, Math.min(top, Math.max(0, total - view)));
}

export function Logs({ active }: { active: boolean }) {
  const { api, width, height } = useApp();
  const [lines, setLines] = useState<string[]>([]);
  const [scrollRef, setScroll] = useLiveState({ follow: true, top: 0 });
  const { follow, top } = scrollRef.current;

  useEffect(() => {
    if (!active) return;
    const read = () => {
      try {
        setLines(api.tailLog(MAX_LINES));
      } catch {
        setLines([]);
      }
    };
    read();
    const t = setInterval(read, 1000);
    return () => clearInterval(t);
  }, [active, api]);

  const view = Math.max(1, height - 3); // border (2) + status line
  const total = lines.length;
  const bottomTop = Math.max(0, total - view);
  const first = follow ? bottomTop : clampTop(top, total, view);

  // Key handlers read the live position, so fast repeats aren't lost between renders.
  const position = () => (scrollRef.current.follow ? bottomTop : clampTop(scrollRef.current.top, total, view));
  const scrollTo = (t: number) => {
    const next = clampTop(t, total, view);
    setScroll({ top: next, follow: next >= bottomTop });
  };
  const toTop = () => setScroll({ top: 0, follow: total <= view });
  const toBottom = () => setScroll({ top: bottomTop, follow: true });

  useScreenKeys(4, active, "↑/↓ PgUp/PgDn scroll  Home/g top  End/G bottom  f follow", (key) => {
    if (key.ctrl || key.meta) return false;
    switch (key.name) {
      case "up":
      case "k":
        scrollTo(position() - 1);
        return true;
      case "down":
      case "j":
        scrollTo(position() + 1);
        return true;
      case "pageup":
        scrollTo(position() - view);
        return true;
      case "pagedown":
        scrollTo(position() + view);
        return true;
      case "home":
        toTop();
        return true;
      case "end":
        toBottom();
        return true;
      case "g":
        if (key.shift) toBottom();
        else toTop();
        return true;
    }
    if (isKey(key, "f")) {
      if (scrollRef.current.follow) setScroll({ top: bottomTop, follow: false });
      else toBottom();
      return true;
    }
    return false;
  });

  const shown = lines.slice(first, first + view);
  const range = total ? `${first + 1}-${Math.min(total, first + view)} of ${total}` : "empty";
  const statusLine = `${LOG_FILE}   follow: ${follow ? "on" : "off (End or G resumes)"}   lines ${range}`;

  return (
    <box flexDirection="column" flexGrow={1}>
      <text fg={theme.dim} wrapMode="none">
        {fit(statusLine, width)}
      </text>
      <box border borderStyle="rounded" borderColor={follow ? theme.border : theme.warn} flexDirection="column" paddingX={1} flexGrow={1}>
        {shown.length ? (
          shown.map((l, i) => (
            <text key={first + i} fg={logColor(logTone(l))} wrapMode="none">
              {fit(l, width - 4)}
            </text>
          ))
        ) : (
          <text fg={theme.dim}>No log yet.</text>
        )}
      </box>
    </box>
  );
}
