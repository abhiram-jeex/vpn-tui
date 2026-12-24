// vpn-tui.exe entry point. Everyday commands run as the signed-in user. Setup and uninstall need
// admin rights: they show one UAC prompt and carry on in the same window, with the privileged
// work done by a hidden elevated helper (`--session`).
import { USAGE, runAdminCli, runCli } from "./cli";
import { runAdminJob } from "./core/admin";
import { isValidSid } from "./core/config";
import { isAdmin } from "./core/elevate";
import { openHelperChannel, type AdminJob } from "./core/elevated";
import { UserError } from "./core/flow";
import { log } from "./core/log";
import { runMsiStep } from "./core/msi";
import { runRunner } from "./core/runner";

const QUICK = new Set(["status", "on", "start", "connect", "restart", "off", "stop", "disconnect", "logs", "log"]);
const HELP = new Set(["help", "-h", "--help", "/?", "-?"]);

/** Value after `--name` in args, or null. */
function option(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i < 0 ? null : (args[i + 1] ?? "");
}

/** The hidden elevated helper: runs one job and reports to the window that started it. */
async function runHelper(job: AdminJob, args: string[]): Promise<number> {
  const session = option(args, "--session") ?? "";
  const parent = Number(option(args, "--parent"));
  const owner = option(args, "--owner") ?? "";
  if (!Number.isInteger(parent) || parent <= 0) return 2;
  const channel = openHelperChannel(session, parent);
  try {
    if (!(await isAdmin())) throw new UserError("The helper didn't get administrator rights.");
    if (!isValidSid(owner)) throw new UserError(`Not a valid account SID: ${owner}`);
    channel.done(await runAdminJob(job, channel.ui, owner));
    return 0;
  } catch (e) {
    log(`${job.task} failed: ${(e as Error).message}`);
    channel.fail(e);
    return 1;
  } finally {
    channel.close();
  }
}

async function adminCommand(job: AdminJob, args: string[]): Promise<number> {
  if (option(args, "--session") !== null) return runHelper(job, args);
  const askKeep = job.task === "uninstall" && !args.includes("--keep-settings") && !args.includes("--delete-settings");
  return runAdminCli(job, { askKeep });
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const cmd = (args[0] ?? "").toLowerCase();

  if (HELP.has(cmd)) {
    console.log(USAGE);
    return 0;
  }
  if (cmd === "run") return runRunner({ echo: Boolean(process.stdout.isTTY) });
  if (cmd === "setup") {
    const dir = option(args, "--dir");
    return adminCommand(args.includes("--openconnect") ? { task: "install-openconnect" } : { task: "setup", installDir: dir || undefined }, args);
  }
  if (cmd === "uninstall") {
    // The helper is told which; in the console it's asked unless a flag says (default: keep).
    const keep = !args.includes("--delete-settings");
    return adminCommand({ task: "uninstall", keepSettings: keep }, args);
  }
  if (cmd === "msi") return runMsiStep(args.slice(1)); // only VPN-TUI.msi runs this
  if (cmd === "") {
    const { startTui } = await import("./ui/app");
    await startTui();
    return 0;
  }
  if (QUICK.has(cmd)) return runCli(cmd, args.slice(1));
  console.error(`Unknown command: ${args[0]}\n`);
  console.log(USAGE);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  },
);
