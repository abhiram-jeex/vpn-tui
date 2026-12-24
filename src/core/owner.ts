// A silent install by an administrator doesn't know whose VPN it is. Until config.json has an
// owner, the service gives it to the first person who is signed in (see runner.ts).
import { isValidSid } from "./config";
import { powershellJson } from "./proc";

export interface SignedIn {
  sid: string;
  user: string;
  /** When their desktop started, in milliseconds. */
  started: number;
}

/** The person signed in longest. Windows' own setup account (defaultuser0) doesn't count. */
export function pickOwner(people: SignedIn[]): string | null {
  const real = people.filter((p) => isValidSid(p.sid) && /^S-1-(5-21|12-1)-/.test(p.sid) && !/^defaultuser\d*$/i.test(p.user));
  real.sort((a, b) => a.started - b.started);
  return real[0]?.sid ?? null;
}

/** Everyone with a desktop (explorer.exe) open. Needs SYSTEM or admin rights to see other accounts. */
export async function signedInPeople(): Promise<SignedIn[]> {
  const raw = await powershellJson<SignedIn | SignedIn[]>(`
$people = @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | ForEach-Object {
  $sid = (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid).Sid
  $user = (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User
  if ($sid) { [ordered]@{ sid = [string]$sid; user = [string]$user; started = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }
})
ConvertTo-Json -InputObject $people -Compress
`, { timeoutMs: 60_000 });
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.map((p) => ({ sid: String(p.sid), user: String(p.user ?? ""), started: Number(p.started) }));
}
