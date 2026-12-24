// Password encryption with Windows DPAPI (machine scope), done through PowerShell.
// Same scheme as the PowerShell version: UTF-8 password bytes, UTF-8 entropy, base64 output.
// Values travel to PowerShell as base64 on stdin, never on a command line.
import { DPAPI_ENTROPY } from "./paths";
import { powershell, PsError, psq } from "./proc";

const PREFIX =
  "Add-Type -AssemblyName System.Security\n" +
  `$entropy = [Text.Encoding]::UTF8.GetBytes(${psq(DPAPI_ENTROPY)})\n` +
  "$scope = [Security.Cryptography.DataProtectionScope]::LocalMachine\n" +
  "$in = [Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim())\n";

export async function encryptSecret(plain: string): Promise<string> {
  const out = await powershell(
    PREFIX + "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($in, $entropy, $scope))",
    { stdin: Buffer.from(plain, "utf8").toString("base64") + "\n", timeoutMs: 60_000 },
  );
  const b64 = out.trim();
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new Error("DPAPI encryption returned unexpected output");
  return b64;
}

export class DecryptError extends Error {
  constructor(
    message: string,
    /** PowerShell was too slow (e.g. right after sleep): the password may be fine, so try again. */
    readonly temporary: boolean,
  ) {
    super(message);
  }
}

export async function decryptSecret(cipherB64: string, timeoutMs = 60_000): Promise<string> {
  const clean = (cipherB64 ?? "").trim();
  if (!clean) throw new Error("No saved password");
  let out: string;
  try {
    out = await powershell(
      PREFIX + "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($in, $entropy, $scope))",
      { stdin: clean + "\n", timeoutMs },
    );
  } catch (e) {
    if (e instanceof PsError && e.result.timedOut) {
      throw new DecryptError("Couldn't read the saved password in time (Windows PowerShell is slow to respond)", true);
    }
    throw new DecryptError(`Cannot decrypt the saved password (${(e as Error).message}). Enter it again in Settings.`, false);
  }
  return Buffer.from(out.trim(), "base64").toString("utf8");
}
