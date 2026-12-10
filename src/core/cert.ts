// Reads the certificate a gateway presents over TLS, without trusting or rejecting it.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import tls from "node:tls";

export interface CertInfo {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  /** SHA-256 of the whole certificate (DER), lowercase hex. */
  sha256: string;
  /** Chain trusted and name matches. Bun's trust store isn't Windows', so this is only a hint. */
  trusted: boolean;
  /** Why it isn't trusted, if it isn't. */
  problem: string;
}

function formatName(name: unknown): string {
  if (!name || typeof name !== "object") return String(name ?? "");
  return Object.entries(name as Record<string, unknown>)
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join("+") : String(v)}`)
    .join(", ");
}

export function getCertificate(host: string, port: number, timeoutMs = 15_000): Promise<CertInfo> {
  return new Promise<CertInfo>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, info?: CertInfo) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(info!);
    };
    const socket = tls.connect({
      host,
      port,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => finish(new Error(`Timed out connecting to ${host}:${port}`)), timeoutMs);
    socket.once("secureConnect", () => {
      try {
        const cert = socket.getPeerCertificate(false);
        if (!cert || !cert.raw || cert.raw.length === 0) {
          finish(new Error("The server did not present a certificate."));
          return;
        }
        const problems: string[] = [];
        if (!socket.authorized) problems.push(String(socket.authorizationError ?? "not trusted"));
        try {
          const idErr = tls.checkServerIdentity(host, cert);
          if (idErr) problems.push(idErr.message);
        } catch (e) {
          problems.push((e as Error).message);
        }
        finish(null, {
          subject: formatName(cert.subject),
          issuer: formatName(cert.issuer),
          validFrom: cert.valid_from ?? "",
          validTo: cert.valid_to ?? "",
          sha256: createHash("sha256").update(cert.raw).digest("hex"),
          trusted: problems.length === 0,
          problem: problems.join("; "),
        });
      } catch (e) {
        finish(e as Error);
      }
    });
    socket.once("error", (e) => finish(new Error(`Cannot reach ${host}:${port}: ${e.message}`)));
  });
}
