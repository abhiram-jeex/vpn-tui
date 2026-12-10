// Windows plumbing through PowerShell: the Scheduled Task, the system PATH, openconnect
// processes, and a one-call snapshot of all of it for the status display.
import { DATA_DIR, OC_EXE, TASK_NAME, samePath } from "./paths";
import { powershell, powershellJson, psq, sleep } from "./proc";

export interface TaskInfo {
  /** Ready, Running, Disabled, Queued or Unknown. */
  state: string;
  execute: string;
  arguments: string;
  lastRunTime: string;
  lastResult: number;
}

export interface OcProcess {
  pid: number;
  path: string;
}

export interface Snapshot {
  task: TaskInfo | null;
  /** Machine PATH entries, environment variables expanded. */
  path: string[];
  acl: { exists: boolean; protected: boolean; sids: string[] };
  /** All openconnect.exe processes. */
  oc: OcProcess[];
  /** Whether the PID asked about is a live vpn-tui.exe (or bun.exe in development). */
  runnerAlive: boolean;
}

function asArray<T>(v: T | T[] | null | undefined): T[] {
  if (Array.isArray(v)) return v;
  return v === null || v === undefined ? [] : [v];
}

const TASK_SELECT = `Get-ScheduledTask -TaskName ${psq(TASK_NAME)} -TaskPath '\\' -ErrorAction SilentlyContinue`;

/** One PowerShell call: task, PATH, data-folder ACL, openconnect processes, runner liveness. */
export async function getSnapshot(runnerPid = 0): Promise<Snapshot> {
  const script = `
$r = [ordered]@{}
$t = ${TASK_SELECT}
if ($t) {
  $i = Get-ScheduledTaskInfo -TaskName ${psq(TASK_NAME)} -TaskPath '\\' -ErrorAction SilentlyContinue
  $a = @($t.Actions)[0]
  $r.task = [ordered]@{
    state = [string]$t.State
    execute = [string]$a.Execute
    arguments = [string]$a.Arguments
    lastRunTime = $(if ($i -and $i.LastRunTime) { $i.LastRunTime.ToString('s') } else { '' })
    lastResult = $(if ($i) { [int64]$i.LastTaskResult } else { 0 })
  }
} else { $r.task = $null }
$k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')
$raw = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$k.Close()
$r.path = @($raw -split ';' | Where-Object { $_ } | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_) })
$dd = ${psq(DATA_DIR)}
$r.acl = [ordered]@{ exists = $false; protected = $false; sids = @() }
if (Test-Path -LiteralPath $dd) {
  $r.acl.exists = $true
  try {
    $acl = Get-Acl -LiteralPath $dd
    $sids = @()
    foreach ($rule in $acl.Access) {
      $id = $rule.IdentityReference
      try { $sids += $id.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $sids += [string]$id }
    }
    $r.acl.protected = [bool]$acl.AreAccessRulesProtected
    $r.acl.sids = $sids
  } catch { }
}
$oc = @()
foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='openconnect.exe'")) {
  $oc += [ordered]@{ pid = [int]$p.ProcessId; path = [string]$p.ExecutablePath }
}
$r.oc = $oc
$r.runnerAlive = $false
if (${runnerPid} -gt 0) {
  $rp = Get-Process -Id ${runnerPid} -ErrorAction SilentlyContinue
  $r.runnerAlive = [bool]($rp -and ($rp.ProcessName -match '^(vpn-tui|vpn|bun)$'))
}
ConvertTo-Json -InputObject $r -Depth 5 -Compress
`;
  const raw = await powershellJson<Record<string, unknown>>(script, { timeoutMs: 60_000 });
  const task = raw.task as TaskInfo | null;
  const acl = (raw.acl ?? {}) as Snapshot["acl"];
  return {
    task: task
      ? {
          state: String(task.state ?? ""),
          execute: String(task.execute ?? ""),
          arguments: String(task.arguments ?? ""),
          lastRunTime: String(task.lastRunTime ?? ""),
          lastResult: Number(task.lastResult ?? 0),
        }
      : null,
    path: asArray(raw.path as string | string[]).map(String),
    acl: { exists: Boolean(acl.exists), protected: Boolean(acl.protected), sids: asArray(acl.sids).map(String) },
    oc: asArray(raw.oc as OcProcess | OcProcess[]).map((p) => ({ pid: Number(p.pid), path: String(p.path ?? "") })),
    runnerAlive: Boolean(raw.runnerAlive),
  };
}

// ---------------------------------------------------------------------------------------------
// Interpreting the snapshot
// ---------------------------------------------------------------------------------------------

export function stripQuotes(s: string): string {
  return s.trim().replace(/^"(.*)"$/, "$1");
}

/** The task runs the installed vpn-tui.exe with "run". */
export function taskIsCurrent(task: TaskInfo | null, exe: string): boolean {
  return !!task && samePath(stripQuotes(task.execute), exe) && task.arguments.trim().toLowerCase() === "run";
}

/** The task still runs the PowerShell version. */
export function taskIsLegacy(task: TaskInfo | null): boolean {
  return !!task && (/powershell(\.exe)?$/i.test(stripQuotes(task.execute)) || /FortiVpn\.ps1/i.test(task.arguments));
}

export function pathHasDir(entries: string[], dir: string): boolean {
  return entries.some((e) => samePath(e, dir));
}

/** Only SYSTEM and Administrators, and no inherited entries. */
export function aclIsLocked(acl: Snapshot["acl"]): boolean {
  if (!acl.exists || !acl.protected || acl.sids.length === 0) return false;
  return acl.sids.every((s) => s === "S-1-5-18" || s === "S-1-5-32-544");
}

/** openconnect.exe paths that count as ours: the configured one and the default install. */
export function ourOcPaths(configured?: string): string[] {
  const list = [OC_EXE];
  if (configured && !samePath(configured, OC_EXE)) list.push(configured);
  return list;
}

export function ourOcProcesses(all: OcProcess[], configured?: string): OcProcess[] {
  const paths = ourOcPaths(configured);
  return all.filter((p) => p.path && paths.some((x) => samePath(x, p.path)));
}

// ---------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------

function taskSelect(name: string): string {
  return `Get-ScheduledTask -TaskName ${psq(name)} -TaskPath '\\' -ErrorAction SilentlyContinue`;
}

export async function taskExists(name = TASK_NAME): Promise<boolean> {
  const out = await powershell(`if (${taskSelect(name)}) { 'yes' } else { 'no' }`);
  return out.trim() === "yes";
}

/** Registers (or replaces) the startup task: SYSTEM, at startup + 30 s, restart on failure. */
export async function registerTask(exe: string): Promise<void> {
  const script = `
$exe = ${psq(exe)}
$action = New-ScheduledTaskAction -Execute ('"' + $exe + '"') -Argument 'run' -WorkingDirectory (Split-Path -Parent $exe)
$trigger = New-ScheduledTaskTrigger -AtStartup
$trigger.Delay = 'PT30S'
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName ${psq(TASK_NAME)} -TaskPath '\\' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Fortinet SSL VPN via OpenConnect (vpn-tui.exe)' -Force | Out-Null
`;
  await powershell(script);
}

export async function unregisterTask(name = TASK_NAME): Promise<boolean> {
  const out = await powershell(
    `$t = ${taskSelect(name)}\nif ($t) { Unregister-ScheduledTask -TaskName ${psq(name)} -TaskPath '\\' -Confirm:$false; 'removed' } else { 'none' }`,
  );
  return out.trim() === "removed";
}

export async function startTask(): Promise<void> {
  await powershell(`Start-ScheduledTask -TaskName ${psq(TASK_NAME)} -TaskPath '\\'`);
}

/** Stops the task if it exists and is running. Returns false if there is no task. */
export async function stopTask(name = TASK_NAME): Promise<boolean> {
  const out = await powershell(
    `$t = ${taskSelect(name)}\nif ($t) { Stop-ScheduledTask -TaskName ${psq(name)} -TaskPath '\\' -ErrorAction SilentlyContinue; 'stopped' } else { 'none' }`,
  );
  return out.trim() === "stopped";
}

/** Kills openconnect.exe processes started from one of `paths`. Returns the killed PIDs. */
export async function killOpenConnect(paths: string[]): Promise<number[]> {
  const script = `
$paths = @(${paths.map(psq).join(", ")})
$killed = @()
foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='openconnect.exe'")) {
  if ($p.ExecutablePath -and ($paths -contains $p.ExecutablePath)) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    $killed += [int]$p.ProcessId
  }
}
ConvertTo-Json -InputObject @($killed) -Compress
`;
  const raw = await powershellJson<number | number[]>(script);
  const killed = asArray(raw).map(Number);
  if (killed.length) await sleep(1000);
  return killed;
}

const BROADCAST = `
if (-not ('FortiVpnEnvBroadcast' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FortiVpnEnvBroadcast {
    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
    public static void Send() {
        UIntPtr r;
        SendMessageTimeout((IntPtr)0xffff, 0x001A, UIntPtr.Zero, "Environment", 0x0002, 5000, out r);
    }
}
'@
}
[FortiVpnEnvBroadcast]::Send()
`;

/**
 * Adds or removes a folder on the machine PATH. Edits the registry directly so PATH stays
 * REG_EXPAND_SZ and entries like %SystemRoot% survive, then tells Windows it changed.
 * Returns true if PATH was changed.
 */
export async function updateMachinePath(dir: string, remove: boolean): Promise<boolean> {
  const script = `
$key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', $true)
$changed = $false
try {
  $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $target = (${psq(dir)}).TrimEnd('\\')
  $parts = @($raw -split ';' | Where-Object { $_ -and ($_.TrimEnd('\\') -ine $target) })
  ${remove ? "" : "$parts += $target"}
  $new = $parts -join ';'
  if ($new -ne $raw) {
    $key.SetValue('Path', $new, [Microsoft.Win32.RegistryValueKind]::ExpandString)
    $changed = $true
  }
} finally { $key.Close() }
if ($changed) {
${BROADCAST}
  'changed'
} else { 'same' }
`;
  const out = await powershell(script);
  return out.trim().split(/\r?\n/).pop() === "changed";
}

/** Text on the Windows clipboard ("" if it holds no text). */
export async function readClipboard(): Promise<string> {
  return powershell("$t = Get-Clipboard -Format Text -Raw\nif ($t) { [Console]::Out.Write([string]$t) }", { timeoutMs: 15_000 });
}

/** Machine PATH entries, environment variables expanded. Readable without admin rights. */
export async function machinePath(): Promise<string[]> {
  const out = await powershell(
    "$k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')\n" +
      "$raw = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)\n" +
      "$k.Close()\n" +
      "$raw -split ';' | Where-Object { $_ } | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_) }",
  );
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** Puts text on the Windows clipboard. */
export async function writeClipboard(text: string): Promise<void> {
  await powershell(
    "$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim()))\n" +
      "Set-Clipboard -Value $t",
    { stdin: Buffer.from(text, "utf8").toString("base64") + "\n", timeoutMs: 15_000 },
  );
}
