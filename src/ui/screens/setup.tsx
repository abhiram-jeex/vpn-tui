// Screen 2: setup checklist and actions. Setup, installing OpenConnect and uninstall need admin
// rights: without them they show one UAC prompt, then run in a hidden elevated helper whose
// progress and questions appear right here.
import { useCallback, useEffect, useState } from "react";
import type { CheckStatus, SetupReport } from "../../core/client";
import { installDirProblem, normalizeInstallDir } from "../../core/install";
import { DATA_DIR, OC_EXE } from "../../core/paths";
import { fit } from "../components";
import { isKey, useApp, useScreenKeys } from "../context";
import { theme } from "../theme";

const MARK: Record<CheckStatus, { mark: string; color: string }> = {
  ok: { mark: "✔", color: theme.good },
  missing: { mark: "✖", color: theme.bad },
  warn: { mark: "!", color: theme.warn },
};

export function Setup({ active }: { active: boolean }) {
  const { api, status, width, runTask, confirm, prompt, notify, setScreen, refreshStatus, quit } = useApp();
  const [report, setReport] = useState<SetupReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setReport(await api.setupChecklist());
      setLoadError("");
    } catch (e) {
      setLoadError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  const runSetup = async () => {
    const answer = await prompt({
      title: "Install folder",
      lines: [
        "Where to install vpn-tui.exe (Enter keeps this one).",
        "Outside Program Files, setup restricts the folder to administrators: the startup task runs",
        "the program as SYSTEM, so only administrators may be able to change it.",
      ],
      label: "Folder",
      initial: api.installDir(),
    });
    if (answer === null) return;
    const dir = normalizeInstallDir(answer);
    const problem = installDirProblem(dir);
    if (problem) {
      notify(problem, "danger");
      return;
    }
    return runSetupIn(dir);
  };

  const runSetupIn = (dir: string) =>
    runTask("Running setup…", async (ui) => {
      const r = await api.adminSetup(ui, dir);
      await load();
      refreshStatus();
      if (r.cancelled) {
        notify("Setup stopped: OpenConnect isn't installed (o installs it).", "warn");
        return;
      }
      await confirm({
        title: "Setup complete",
        tone: "info",
        lines: [
          ...(r.done.length ? r.done.map((d) => `✔ ${d}`) : ["Everything was already set up."]),
          "",
          r.configured
            ? "The VPN is set up. Use vpn (or vpn on / vpn off) from any terminal, without admin rights."
            : "Next: enter your VPN settings (no admin rights needed).",
        ],
        yes: "OK",
        no: null,
      });
      if (!r.configured) setScreen(3);
      notify(r.configured ? "Setup complete." : "Now enter your VPN settings.", r.configured ? "good" : "info");
    });

  const installOc = async () => {
    if (report?.oc) {
      const again = await confirm({
        title: "Reinstall OpenConnect?",
        tone: "warn",
        lines: [`OpenConnect is already installed at ${report.oc.exe}.`, "", "Download and reinstall it?"],
        yes: "Reinstall",
        no: "Cancel",
        defaultYes: false,
      });
      if (!again) return;
    }
    await runTask("Installing OpenConnect…", async (ui) => {
      const oc = await api.adminInstallOpenConnect(ui);
      await load();
      if (oc) notify(`OpenConnect installed: ${oc.exe}`, "good");
      else notify("OpenConnect installation cancelled.", "warn");
    });
  };

  const setPath = async () => {
    const path = await prompt({
      title: "Use an existing openconnect.exe",
      lines: ["Enter the full path to openconnect.exe (or its folder). It must be under C:\\Program Files."],
      label: "Path",
      initial: report?.oc?.exe ?? OC_EXE,
    });
    if (path === null) return;
    await runTask("Checking OpenConnect…", async () => {
      const oc = await api.setOpenConnectPath(path);
      await load();
      notify(`Using ${oc.exe}${oc.wintun ? "" : " (warning: no wintun.dll next to it)"}`, oc.wintun ? "good" : "warn");
    });
  };

  const uninstall = async () => {
    const sure = await confirm({
      title: "Uninstall?",
      tone: "danger",
      lines: [
        "This disconnects the VPN and removes the startup task, the PATH entry",
        `and ${api.installDir()}. OpenConnect stays installed.`,
        ...(api.isAdmin ? [] : ["", "It asks for administrator rights (UAC)."]),
      ],
      yes: "Uninstall",
      no: "Cancel",
      defaultYes: false,
    });
    if (!sure) return;
    const deleteSettings = await confirm({
      title: "Delete your settings too?",
      tone: "warn",
      lines: [`Settings and logs are in ${DATA_DIR}.`, "Keep them to reinstall later without entering the password again."],
      yes: "Delete settings",
      no: "Keep settings",
      defaultYes: false,
    });
    await runTask("Uninstalling…", async (ui) => {
      const r = await api.adminUninstall(!deleteSettings, ui);
      await confirm({
        title: "Uninstalled",
        tone: "info",
        lines: [...r.lines.map((l) => `• ${l}`), "", "The app will close now."],
        yes: "OK",
        no: null,
      });
      quit();
    });
  };

  const adminHint = api.isAdmin ? "" : " (UAC)";
  useScreenKeys(2, active, `a run setup${adminHint}  o install OpenConnect${adminHint}  p openconnect.exe path  u uninstall${adminHint}  r refresh`, (key) => {
    if (isKey(key, "a")) {
      void runSetup();
      return true;
    }
    if (isKey(key, "o")) {
      void installOc();
      return true;
    }
    if (isKey(key, "p")) {
      void setPath();
      return true;
    }
    if (isKey(key, "u")) {
      void uninstall();
      return true;
    }
    if (isKey(key, "r")) {
      void load();
      return true;
    }
    return false;
  });

  const labelW = 22;
  const detailW = Math.max(10, width - labelW - 4);
  const missing = report?.items.filter((i) => i.status !== "ok").length ?? 0;

  return (
    <box flexDirection="column" flexGrow={1}>
      <box border borderStyle="rounded" borderColor={theme.border} title=" Setup checklist " flexDirection="column" paddingX={1}>
        {report ? (
          report.items.map((item, i) => (
            <text key={item.id} wrapMode="none">
              <span fg={MARK[item.status].color}>{`${MARK[item.status].mark} `}</span>
              <span fg={theme.text}>{`${i + 1}. ${item.label}`.padEnd(labelW)}</span>
              <span fg={item.status === "ok" ? theme.dim : MARK[item.status].color}>{fit(item.detail, detailW)}</span>
            </text>
          ))
        ) : (
          <text fg={theme.dim}>{loadError ? `Could not check: ${loadError}` : "Checking…"}</text>
        )}
      </box>
      <text fg={theme.dim} wrapMode="none">
        {loading && report ? "Refreshing…" : " "}
      </text>
      {report ? (
        <text fg={missing ? theme.setup : theme.good} wrapMode="word">
          {missing
            ? `Press a to run setup: it does only what's missing${api.isAdmin ? "" : " (one UAC prompt, then it carries on here)"}.`
            : status?.configured
              ? "Everything is set up. After building a new vpn-tui.exe, run it and press a to update the installed copy."
              : "Everything is set up. Enter your VPN settings in Settings (3)."}
        </text>
      ) : null}
      <text fg={theme.dim} wrapMode="word">
        {api.isAdmin
          ? "Running with admin rights."
          : "Day-to-day use (connect, disconnect, settings, logs) needs no admin rights. Only a, o and u ask for them."}
      </text>
    </box>
  );
}
