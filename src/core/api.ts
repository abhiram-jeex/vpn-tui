// Everything the TUI uses, as one object so tests can swap in fakes.
import { runAdminJob, type SetupResult, type UninstallResult } from "./admin";
import {
  connect,
  disconnect,
  getStatus,
  readSettings,
  resetCertificate,
  setOpenConnectPath,
  setPauseForOtherVpn,
  setTrustedNetworks,
  setupChecklist,
  testAndSave,
  type ResetCertResult,
  type SaveResult,
  type SettingsInput,
  type SetupReport,
  type Status,
} from "./client";
import type { PublicSettings } from "./config";
import { currentUserSid, isAdmin } from "./elevate";
import { runElevated, type AdminJob } from "./elevated";
import type { FlowUi } from "./flow";
import { currentInstallDir, installPaths } from "./install";
import { tailLog } from "./log";
import { findOpenConnect, type OcInstall } from "./openconnect";
import { readClipboard, writeClipboard } from "./system";
import { msiInstall, startMsiUninstall } from "./msi";
import { startTray } from "./tray";

export interface Api {
  /** This process has admin rights (admin jobs then run here, without a UAC prompt). */
  isAdmin: boolean;
  /** The signed-in account's SID. */
  sid: string;
  getStatus(): Promise<Status>;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  setupChecklist(): Promise<SetupReport>;
  readSettings(): PublicSettings | null;
  findOpenConnect(s: PublicSettings): OcInstall | null;
  setOpenConnectPath(path: string): Promise<{ exe: string; wintun: boolean }>;
  testAndSave(input: SettingsInput, ui: FlowUi): Promise<SaveResult>;
  /** Review the gateway's current certificate and pin it (no admin rights needed). */
  resetCertificate(ui: FlowUi): Promise<ResetCertResult>;
  /** Saves the list of trusted networks (no admin rights needed). */
  setTrustedNetworks(networks: string[]): Promise<void>;
  /** Pause while another VPN is connected, or stay connected alongside it (no admin rights needed). */
  setPauseForOtherVpn(pause: boolean): Promise<void>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
  tailLog(n: number): string[];
  /**
   * Admin jobs. Without admin rights they show one UAC prompt and run in a hidden elevated
   * helper; progress and questions still come through `ui`, in this window.
   */
  /** `installDir`: install there (default: where it is now, else C:\Program Files\VPN-TUI). */
  adminSetup(ui: FlowUi, installDir?: string): Promise<SetupResult>;
  /** The install folder in use (or the default). */
  installDir(): string;
  adminInstallOpenConnect(ui: FlowUi): Promise<OcInstall | null>;
  adminUninstall(keepSettings: boolean, ui: FlowUi): Promise<UninstallResult>;
}

export async function createApi(): Promise<Api> {
  const [admin, sid] = await Promise.all([isAdmin(), currentUserSid()]);
  const job = <T>(j: AdminJob, ui: FlowUi): Promise<T> =>
    admin ? (runAdminJob(j, ui, sid) as Promise<T>) : runElevated<T>(j, sid, ui);
  return {
    isAdmin: admin,
    sid,
    getStatus,
    connect,
    disconnect,
    setupChecklist: () => setupChecklist(admin, sid),
    readSettings,
    findOpenConnect: (s) => findOpenConnect(s),
    setOpenConnectPath,
    testAndSave,
    resetCertificate,
    setTrustedNetworks,
    setPauseForOtherVpn,
    readClipboard,
    writeClipboard,
    tailLog: (n) => tailLog(n),
    adminSetup: async (ui, installDir) => {
      const r = await job<SetupResult>({ task: "setup", installDir }, ui);
      startTray(installPaths(currentInstallDir()).tray);
      return r;
    },
    installDir: () => currentInstallDir(),
    adminInstallOpenConnect: (ui) => job<OcInstall | null>({ task: "install-openconnect" }, ui),
    adminUninstall: async (keepSettings, ui) => {
      const msi = await msiInstall();
      return msi ? startMsiUninstall(msi, keepSettings) : job<UninstallResult>({ task: "uninstall", keepSettings }, ui);
    },
  };
}
