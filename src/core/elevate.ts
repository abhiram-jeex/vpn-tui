// Admin check, command-line quoting for the UAC relaunch, and the current account.
import { run } from "./proc";
import { sys32 } from "./paths";

/** `net session` succeeds only for administrators; `fltmc` covers machines where the Server service is off. */
export async function isAdmin(): Promise<boolean> {
  try {
    if ((await run([sys32("net.exe"), "session"], { timeoutMs: 15_000 })).code === 0) return true;
    return (await run([sys32("fltmc.exe")], { timeoutMs: 15_000 })).code === 0;
  } catch {
    return false;
  }
}

/** Quotes one argument for a Windows command line (MSVCRT rules). */
export function quoteArg(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += "\\".repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  return out + "\\".repeat(backslashes * 2) + '"';
}

/** The SID of the account this process runs as (e.g. S-1-12-1-… for a Microsoft Entra account). */
export async function currentUserSid(): Promise<string> {
  const res = await run([sys32("whoami.exe"), "/user", "/fo", "csv", "/nh"], { timeoutMs: 15_000 });
  const m = /"(S-1-[0-9-]+)"\s*$/m.exec(res.stdout.trim());
  if (res.code !== 0 || !m) throw new Error("Could not read the current user's SID.");
  return m[1]!;
}
