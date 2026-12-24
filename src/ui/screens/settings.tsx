// Screen 3: host, port, username, password; Test & save; Revert.
import { useCallback, useEffect, useState } from "react";
import { splitHostPort, type PublicSettings } from "../../core/config";
import { ButtonRow, FieldRow, InfoRow, fit } from "../components";
import { isKey, isPasteKey, useApp, useLiveState, useScreenKeys } from "../context";
import { applyKey, editState, insertText, printableText, type EditState } from "../textedit";
import { theme } from "../theme";

type FieldId = "host" | "port" | "user" | "password";
const ROWS = ["host", "port", "user", "password", "dtls", "save", "revert", "cert", "trustnet", "trustlist", "othervpn"] as const;
type Row = (typeof ROWS)[number];
const isField = (r: Row): r is FieldId => r === "host" || r === "port" || r === "user" || r === "password";

interface Form {
  fields: Record<FieldId, EditState>;
  /** DTLS (the UDP channel) on. */
  dtls: boolean;
  sel: number;
  editing: boolean;
}

function emptyFields(): Record<FieldId, EditState> {
  return { host: editState(), port: editState(), user: editState(), password: editState() };
}

/** The port field takes digits only. */
function forField(id: FieldId, text: string): string {
  return id === "port" ? text.replace(/\D/g, "") : text;
}

export function Settings({ active }: { active: boolean }) {
  const { api, status, width, runTask, notify, setScreen, prompt, refreshStatus } = useApp();
  const [cfg, setCfg] = useState<PublicSettings | null>(null);
  const [formRef, setForm] = useLiveState<Form>({ fields: emptyFields(), dtls: true, sel: 0, editing: false });
  const { fields, dtls, sel, editing } = formRef.current;

  const load = useCallback(() => {
    const c = api.readSettings();
    const hp = splitHostPort(c?.Host ?? "");
    setCfg(c);
    setForm((f) => ({
      ...f,
      fields: { host: editState(hp.host), port: editState(hp.port), user: editState(c?.Username ?? ""), password: editState() },
      dtls: c?.Dtls !== "off",
      editing: false,
    }));
  }, [api, setForm]);

  useEffect(() => {
    load();
  }, [load]);

  const row: Row = ROWS[sel] ?? "host";
  const saved = splitHostPort(cfg?.Host ?? "");
  const dirty =
    fields.host.value !== saved.host ||
    fields.port.value !== saved.port ||
    fields.user.value !== (cfg?.Username ?? "") ||
    fields.password.value !== "" ||
    dtls !== (cfg?.Dtls !== "off");

  const save = () => {
    const f = formRef.current.fields;
    const useDtls = formRef.current.dtls;
    setForm((x) => ({ ...x, editing: false }));
    return runTask("Checking settings…", async (ui) => {
      const r = await api.testAndSave(
        { host: f.host.value, port: f.port.value, username: f.user.value, password: f.password.value, dtls: useDtls },
        ui,
      );
      if (r.saved) load();
      notify(r.message, r.saved ? "good" : "warn");
      if (r.connected) setScreen(1);
    });
  };

  const resetCert = () =>
    runTask("Checking the certificate…", async (ui) => {
      const r = await api.resetCertificate(ui);
      if (r.pinned) load();
      notify(r.message, r.pinned ? "good" : "info");
      if (r.connected) setScreen(1);
    });

  // ---- trusted networks (saved straight away; no Test & save needed) ----
  const currentNets = status?.networks ?? [];
  const trusted = cfg?.TrustedNetworks ?? [];
  const currentTrusted = currentNets.some((n) => trusted.includes(n));

  const saveTrusted = (list: string[], message: string) =>
    runTask("Saving trusted networks…", async () => {
      await api.setTrustedNetworks(list);
      load();
      refreshStatus();
      notify(message, "good");
    });

  const toggleCurrentNetwork = () => {
    if (!currentNets.length) {
      notify("The current network isn't known yet (the VPN service reports it).", "warn");
      return;
    }
    if (currentTrusted) {
      void saveTrusted(trusted.filter((n) => !currentNets.includes(n)), `No longer trusted: ${currentNets.join(", ")}`);
    } else {
      void saveTrusted([...trusted, currentNets[0]!], `Trusted: ${currentNets[0]}`);
    }
  };

  const editTrustedList = async () => {
    const text = await prompt({
      title: "Trusted networks",
      lines: [
        "Network names (Wi-Fi names as Windows shows them), separated by ;",
        "On these networks a changed gateway certificate is pinned automatically.",
        "Anyone can name a Wi-Fi network the same, so only trust networks you control.",
      ],
      label: "Networks",
      initial: trusted.join("; "),
    });
    if (text === null) return;
    const list = text
      .split(";")
      .map((n) => n.trim())
      .filter(Boolean);
    void saveTrusted(list, list.length ? `Trusted networks: ${list.join(", ")}` : "No networks are trusted now.");
  };

  // Also saved straight away. Only the saved settings are re-read, so unsaved edits stay.
  const pauseForOther = cfg?.OtherVpn !== "ignore";
  const togglePauseForOther = () =>
    runTask("Saving…", async () => {
      await api.setPauseForOtherVpn(!pauseForOther);
      setCfg(api.readSettings());
      refreshStatus();
      notify(pauseForOther ? "This VPN stays connected alongside other VPNs." : "This VPN pauses while another VPN is connected.", "good");
    });

  const revert = () => {
    load();
    notify("Reverted to the saved settings.", "info");
  };

  const move = (delta: number, keepEditing: boolean) =>
    setForm((f) => {
      const next = Math.max(0, Math.min(ROWS.length - 1, f.sel + delta));
      return { ...f, sel: next, editing: keepEditing && isField(ROWS[next]!) };
    });

  /** Inserts text into a field and leaves it in editing mode. */
  const insertInto = (id: FieldId, text: string) =>
    setForm((x) => ({
      ...x,
      sel: ROWS.indexOf(id),
      editing: true,
      fields: { ...x.fields, [id]: insertText(x.fields[id], forField(id, text)) },
    }));

  /** Ctrl+V / Shift+Insert: read the Windows clipboard (for terminals that pass the key through). */
  const pasteClipboard = (id: FieldId) => {
    api
      .readClipboard()
      .then((text) => {
        if (!forField(id, printableText(text))) notify(id === "port" ? "The clipboard has no port number." : "The clipboard has no text.", "warn");
        else insertInto(id, text);
      })
      .catch((e: Error) => notify(`Couldn't read the clipboard: ${e.message}`, "danger"));
  };

  const hints = editing
    ? "type  Ctrl+V paste  ←/→ Home End  Ctrl+U clear  Enter/Tab next  Esc done  Ctrl+S test & save"
    : "↑/↓ move  Enter edit or press  Ctrl+V paste  Ctrl+S test & save";

  useScreenKeys(
    3,
    active,
    hints,
    (key) => {
      const f = formRef.current;
      const cur: Row = ROWS[f.sel] ?? "host";
      if (key.ctrl && key.name === "s") {
        void save();
        return true;
      }
      if (isPasteKey(key)) {
        if (isField(cur)) pasteClipboard(cur);
        return true;
      }
      if (f.editing && isField(cur)) {
        if (key.name === "escape") {
          setForm((x) => ({ ...x, editing: false }));
          return true;
        }
        if (key.name === "return" || key.name === "linefeed" || (key.name === "tab" && !key.shift)) {
          move(1, true);
          return true;
        }
        if (key.name === "tab" && key.shift) {
          move(-1, true);
          return true;
        }
        if (key.name === "up" || key.name === "down") {
          move(key.name === "up" ? -1 : 1, false);
          return true;
        }
        const r = applyKey(f.fields[cur], key);
        if (r.handled && (cur !== "port" || /^\d*$/.test(r.state.value))) {
          setForm((x) => ({ ...x, fields: { ...x.fields, [cur]: r.state } }));
        }
        return true; // while editing, every key belongs to the field
      }
      if (key.name === "up" || (key.name === "tab" && key.shift)) {
        move(-1, false);
        return true;
      }
      if (key.name === "down" || key.name === "tab") {
        move(1, false);
        return true;
      }
      if (cur === "dtls" && isKey(key, "return", "linefeed", "space", "left", "right")) {
        setForm((x) => ({ ...x, dtls: !x.dtls }));
        return true;
      }
      if (isKey(key, "return", "linefeed", "space")) {
        if (isField(cur)) {
          const v = f.fields[cur].value;
          setForm((x) => ({ ...x, editing: true, fields: { ...x.fields, [cur]: { value: v, cursor: Array.from(v).length } } }));
        } else if (cur === "save") void save();
        else if (cur === "cert") void resetCert();
        else if (cur === "trustnet") toggleCurrentNetwork();
        else if (cur === "trustlist") void editTrustedList();
        else if (cur === "othervpn") void togglePauseForOther();
        else revert();
        return true;
      }
      return false;
    },
    (text) => {
      const cur: Row = ROWS[formRef.current.sel] ?? "host";
      if (isField(cur)) insertInto(cur, text);
    },
  );

  const rowWidth = Math.max(20, width - 4);
  return (
    <box flexDirection="column" flexGrow={1}>
      <box border borderStyle="rounded" borderColor={theme.border} title=" VPN settings " flexDirection="column" paddingX={1}>
        <FieldRow
          label="Host"
          state={fields.host}
          selected={row === "host"}
          editing={editing && row === "host"}
          placeholder="vpn.company.com or https://vpn.company.com/realm"
          width={rowWidth}
        />
        <FieldRow
          label="Port"
          state={fields.port}
          selected={row === "port"}
          editing={editing && row === "port"}
          placeholder="443 (default)"
          width={rowWidth}
        />
        <FieldRow
          label="Username"
          state={fields.user}
          selected={row === "user"}
          editing={editing && row === "user"}
          placeholder="your VPN username"
          width={rowWidth}
        />
        <FieldRow
          label="Password"
          state={fields.password}
          selected={row === "password"}
          editing={editing && row === "password"}
          mask="•"
          placeholder={cfg?.HasPassword ? "(saved; leave empty to keep it)" : "required"}
          width={rowWidth}
        />
        <text wrapMode="none">
          <span fg={row === "dtls" ? theme.accent : theme.dim}>{row === "dtls" ? "› " : "  "}</span>
          <span fg={row === "dtls" ? theme.text : theme.dim}>{"DTLS (UDP)".padEnd(12)}</span>
          <span fg={dtls ? theme.good : theme.warn}>{dtls ? "[x] on" : "[ ] off"}</span>
          <span fg={theme.dim}>{fit(dtls ? "  faster; Enter/Space turns it off" : "  TLS only; Enter/Space turns it on", Math.max(0, rowWidth - 21))}</span>
        </text>
        <text> </text>
        <ButtonRow label="Test & save" selected={row === "save"} />
        <ButtonRow label="Revert" selected={row === "revert"} />
        <ButtonRow label="Reset certificate" selected={row === "cert"} />
        <text> </text>
        <text wrapMode="none">
          <span fg={row === "trustnet" ? theme.accent : theme.dim}>{row === "trustnet" ? "› " : "  "}</span>
          <span fg={row === "trustnet" ? theme.text : theme.dim}>{"Network".padEnd(12)}</span>
          <span fg={currentTrusted ? theme.good : theme.text}>{currentTrusted ? "[x] trusted  " : "[ ] trust    "}</span>
          <span fg={theme.dim}>{fit(currentNets.length ? currentNets.join(", ") : "not known yet", Math.max(0, rowWidth - 27))}</span>
        </text>
        <text wrapMode="none">
          <span fg={row === "trustlist" ? theme.accent : theme.dim}>{row === "trustlist" ? "› " : "  "}</span>
          <span fg={row === "trustlist" ? theme.text : theme.dim}>{"Trusted".padEnd(12)}</span>
          <span fg={trusted.length ? theme.text : theme.dim}>{fit(trusted.length ? trusted.join(", ") : "none (Enter to edit)", Math.max(0, rowWidth - 14))}</span>
        </text>
        <text wrapMode="none">
          <span fg={row === "othervpn" ? theme.accent : theme.dim}>{row === "othervpn" ? "› " : "  "}</span>
          <span fg={row === "othervpn" ? theme.text : theme.dim}>{"Other VPNs".padEnd(12)}</span>
          <span fg={pauseForOther ? theme.good : theme.warn}>{pauseForOther ? "[x] pause" : "[ ] pause"}</span>
          <span fg={theme.dim}>{fit(pauseForOther ? "  while another VPN is connected" : "  stays connected alongside other VPNs", Math.max(0, rowWidth - 23))}</span>
        </text>
        <text fg={pauseForOther ? theme.dim : theme.warn} wrapMode="none">
          {" ".repeat(14) + fit("Some VPNs may not work at the same time as this one.", Math.max(0, rowWidth - 14))}
        </text>
      </box>
      <box flexDirection="column" paddingX={1}>
        <InfoRow label="Certificate pin">
          <span fg={cfg?.ServerCert ? theme.text : theme.dim}>{fit(cfg?.ServerCert || "none (system trust store)", width - 18)}</span>
        </InfoRow>
        <InfoRow label="OpenConnect">
          <span fg={cfg?.OpenConnectExe ? theme.text : theme.dim}>{fit((cfg && api.findOpenConnect(cfg)?.exe) || "not found (Setup, 2)", width - 18)}</span>
        </InfoRow>
        <InfoRow label="Saved password">
          <span fg={cfg?.HasPassword ? theme.text : theme.dim}>{cfg?.HasPassword ? "yes (encrypted with DPAPI, readable only by the service)" : "no"}</span>
        </InfoRow>
        <text fg={theme.warn} wrapMode="none">
          {dirty ? "Unsaved changes: Test & save (Ctrl+S) to apply them." : " "}
        </text>
        <text fg={theme.dim} wrapMode="word">
          Test & save reads the gateway certificate, asks whether to pin it, tests the login without making a tunnel, then saves. Turn DTLS off if the log keeps showing "DTLS handshake failed": the VPN then uses its TLS connection only. On a trusted network a changed gateway certificate is pinned automatically; elsewhere Reset certificate asks first.
        </text>
      </box>
    </box>
  );
}
