// Screen 1: connection status and recent activity.
import { useEffect, useState } from "react";
import { logTone, phaseLabel, since, until } from "../../core/format";
import { fit, InfoRow, StatusBadge, Logo, pickLogo, textWidth } from "../components";
import { isKey, useApp, useScreenKeys } from "../context";
import { logColor, theme } from "../theme";

export function Dashboard({ active }: { active: boolean }) {
  const ctx = useApp();
  const { status: s, now, width, height, api, runTask, notify, setScreen } = ctx;
  const [lines, setLines] = useState<string[]>([]);

  useEffect(() => {
    if (!active) return;
    const read = () => {
      try {
        setLines(api.tailLog(200));
      } catch {
        setLines([]);
      }
    };
    read();
    const t = setInterval(read, 2000);
    return () => clearInterval(t);
  }, [active, api]);

  useScreenKeys(1, active, "c connect  d disconnect  r reconnect  e settings", (key) => {
    if (isKey(key, "c") || isKey(key, "r")) {
      const label = isKey(key, "r") ? "Reconnecting…" : "Connecting…";
      void runTask(label, async () => {
        await api.connect();
        notify("VPN task started; watch the status above.", "good");
      });
      return true;
    }
    if (isKey(key, "d")) {
      void runTask("Disconnecting…", async () => {
        await api.disconnect();
        notify("VPN stopped.", "info");
      });
      return true;
    }
    if (isKey(key, "e")) {
      setScreen(3);
      return true;
    }
    return false;
  });

  const banners: { text: string; color: string }[] = [];
  if (s && s.setupNeeded) banners.push({ text: "Setup isn't finished: press 2 to open Setup.", color: theme.setup });
  if (s && !s.configured) banners.push({ text: "No VPN settings yet: press e (or 3) to enter them.", color: theme.setup });
  if (s?.phase === "cert-changed") {
    banners.push({ text: "Certificate changed or not trusted: press 3, then Reset certificate to review it.", color: theme.bad });
  }
  if (s && s.installed && !s.serviceRunning) banners.push({ text: "The VPN service isn't running: open Setup (2) and press a to repair it.", color: theme.warn });

  const rows: { label: string; value: string; color?: string }[] = [];
  if (s) {
    rows.push({
      label: "Network",
      value: s.networks.length ? `${s.networks.join(", ")}${s.networkTrusted ? "  (trusted)" : ""}` : "unknown",
      color: s.networks.length ? (s.networkTrusted ? theme.good : theme.text) : theme.faint,
    });
    rows.push({ label: "Gateway", value: s.gateway || "not set", color: s.gateway ? theme.text : theme.faint });
    rows.push({ label: "Username", value: s.user || "not set", color: s.user ? theme.text : theme.faint });
    if (s.ip) rows.push({ label: "Tunnel IP", value: s.ip, color: theme.good });
    if (s.phase === "connected" && s.since) rows.push({ label: "Connected for", value: since(s.since, now) });
    if (s.ocPid) rows.push({ label: "OpenConnect PID", value: String(s.ocPid) });
    rows.push({ label: "Service", value: s.serviceRunning ? "running" : "not running", color: s.serviceRunning ? theme.text : theme.bad });
    if (s.nextRetryAt) rows.push({ label: "Next retry", value: until(s.nextRetryAt, now), color: theme.busy });
    if (s.authFailures) rows.push({ label: "Login failures", value: `${s.authFailures} of 3`, color: theme.bad });
  }

  // The logo sits left of the Connection card when there's room: up to the card's height (at
  // least 10 rows), leaving room for the activity log below.
  const naturalCard = 2 + 1 + rows.length;
  const logo = width >= 70 ? pickLogo(Math.min(Math.max(naturalCard, 10), height - banners.length - 6), Math.floor(width / 4)) : null;
  const logoW = logo ? textWidth(logo[0] ?? "") + 2 : 0;
  const valueW = Math.max(10, width - 20 - logoW);
  const cardHeight = Math.max(naturalCard, logo ? logo.length : 0);
  const activityHeight = Math.max(3, height - cardHeight - banners.length - 1);
  const shown = lines.slice(-(activityHeight - 2));

  return (
    <box flexDirection="column" flexGrow={1}>
      <box flexDirection="row" height={cardHeight}>
      {logo ? (
        <box width={logoW} height={cardHeight} justifyContent="center">
          <Logo art={logo} />
        </box>
      ) : null}
      <box border borderStyle="rounded" borderColor={theme.border} title=" Connection " flexDirection="column" paddingX={1} height={cardHeight} flexGrow={1}>
        {s ? (
          <>
            <InfoRow label="Status">
              <StatusBadge phase={s.phase} />
              <span fg={theme.dim}>{s.message ? `  ${fit(s.message, Math.max(0, valueW - phaseLabel(s.phase).length - 4))}` : ""}</span>
            </InfoRow>
            {rows.map((r) => (
              <InfoRow key={r.label} label={r.label}>
                <span fg={r.color ?? theme.text}>{fit(r.value, valueW)}</span>
              </InfoRow>
            ))}
          </>
        ) : (
          <text fg={theme.dim}>Reading status…</text>
        )}
      </box>
      </box>
      {banners.map((b) => (
        <text key={b.text} fg={b.color} wrapMode="none">
          {fit(b.text, width)}
        </text>
      ))}
      <box border borderStyle="rounded" borderColor={theme.border} title=" Recent activity " flexDirection="column" paddingX={1} flexGrow={1}>
        {shown.length ? (
          shown.map((l, i) => (
            <text key={i} fg={logColor(logTone(l))} wrapMode="none">
              {fit(l, width - 4)}
            </text>
          ))
        ) : (
          <text fg={theme.dim}>No log lines yet.</text>
        )}
      </box>
    </box>
  );
}
